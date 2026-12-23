use std::{collections::HashSet, time::Duration};

use anyhow::{Context as _, bail};
use futures_util::{SinkExt as _, StreamExt as _};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

use crate::service::BridgeService;

const BINDING_NAME: &str = "codexPlusAccountsBridgeV1";
const BINDING_PLACEHOLDER: &str = "\"__CODEX_PLUS_BINDING_NAME__\"";
const BRIDGE_SCRIPT: &str = include_str!("../assets/bridge.js");
const CORE_SCRIPT: &str = include_str!("../assets/core.js");
const RENDERER_SCRIPT: &str = include_str!("../assets/renderer.js");
const API_PROVIDERS_SCRIPT: &str = include_str!("../assets/api-providers.js");
const MODEL_ROUTING_SCRIPT: &str = include_str!("../assets/model-routing.js");
const QUOTA_ROUTING_SCRIPT: &str = include_str!("../assets/quota-routing.js");
const AUTO_CONTINUE_SCRIPT: &str = include_str!("../assets/auto-continue.js");
const CHAT_BRIDGE_SCRIPT: &str = include_str!("../assets/chat-bridge.js");
const CONTEXT_USAGE_SCRIPT: &str = include_str!("../assets/context-usage.js");
const ANSWER_META_SCRIPT: &str = include_str!("../assets/answer-meta.js");

/// 心跳保持 15 秒一次：健康检查只做一次极轻量 evaluate，不应变成固定频率的 DOM 扫描。
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
/// macOS 睡眠唤醒后，launcher 保留的旧 CDP socket 会长期保持 ESTABLISHED 却不再回包。
/// 心跳必须要求回包，超过该时限即判定连接假存活，丢弃 socket 并重新注入。
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(45);
const LIVENESS_INTERVAL: Duration = Duration::from_secs(5);
/// 对端完全停止读取时 socket 写缓冲最终会写满，写入本身也必须有时限。
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const HEARTBEAT_SCRIPT: &str = "(() => { const accounts = window.__codexPlusAccounts?.health?.(); if (!accounts?.ready || !accounts?.observerReady) window.__codexPlusAccounts?.install?.(); const routing = window.__codexPlusModelRouting; const models = routing?.health?.() || null; if (!models?.ready) routing?.install?.(); return {accounts,api:!!window.__codexPlusApi,models,resume:window.__codexPlusAutoContinue?.health?.()}; })()";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    title: String,
    url: String,
    web_socket_debugger_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BridgeRequest {
    id: String,
    path: String,
    #[serde(default)]
    payload: Value,
}

pub async fn endpoint_available(port: u16) -> bool {
    discover_targets(port)
        .await
        .is_ok_and(|targets| pick_main_target(targets).is_some())
}

pub async fn run_watchdog(port: u16, service: BridgeService) -> anyhow::Result<()> {
    tokio::select! {
        result = run_accounts_watchdog(port, service.clone()) => result,
        result = run_pdf_watchdog(port, service) => result,
    }
}

async fn run_accounts_watchdog(port: u16, service: BridgeService) -> anyhow::Result<()> {
    let mut waiting = WaitLog::default();
    loop {
        match discover_main_target(port).await {
            Ok(target) => {
                waiting.reset();
                crate::runtime::append_log(
                    service.paths(),
                    "injection.target.found",
                    json!({"targetId": target.id, "title": target.title}),
                );
                if let Err(error) = run_target_session(&target, service.clone()).await {
                    crate::runtime::append_log(
                        service.paths(),
                        "injection.session.failed",
                        json!({"message": error.to_string()}),
                    );
                }
            }
            Err(error) => {
                if let Some(attempts) = waiting.record(&error.to_string()) {
                    crate::runtime::append_log(
                        service.paths(),
                        "injection.target.waiting",
                        json!({"message": error.to_string(), "attempts": attempts}),
                    );
                }
            }
        }
        tokio::time::sleep(waiting.delay()).await;
    }
}

/// Discovery retries every second while Codex starts, then backs off. A message
/// is logged when it changes and then about every ten minutes, not per retry.
#[derive(Default)]
struct WaitLog {
    message: String,
    attempts: u64,
    logged_at: u64,
}

impl WaitLog {
    fn reset(&mut self) {
        *self = Self::default();
    }

    fn record(&mut self, message: &str) -> Option<u64> {
        self.attempts += 1;
        if message != self.message || self.attempts - self.logged_at >= 120 {
            self.message = message.to_string();
            self.logged_at = self.attempts;
            return Some(self.attempts);
        }
        None
    }

    fn delay(&self) -> Duration {
        if self.attempts < 30 {
            Duration::from_secs(1)
        } else {
            Duration::from_secs(5)
        }
    }
}

async fn discover_main_target(port: u16) -> anyhow::Result<Target> {
    pick_main_target(discover_targets(port).await?)
        .ok_or_else(|| anyhow::anyhow!("没有找到 Codex 主页面"))
}

async fn discover_targets(port: u16) -> anyhow::Result<Vec<Target>> {
    local_client()?
        .get(format!("http://127.0.0.1:{port}/json"))
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .context("CDP 尚未就绪")?
        .error_for_status()
        .context("CDP target 列表不可用")?
        .json::<Vec<Target>>()
        .await
        .context("CDP target 列表无效")
}

fn is_pdf_preview_target(target: &Target) -> bool {
    target.kind == "page"
        && target.web_socket_debugger_url.is_some()
        && !target.url.contains("avatar-overlay")
        && matches!(
            target.url.split('?').next(),
            Some("app://-/index.html" | "app://-/detached-window.html")
        )
}

async fn run_pdf_watchdog(port: u16, service: BridgeService) -> anyhow::Result<()> {
    let mut attached = HashSet::new();
    // Dropping the JoinSet cancels every window session when this Codex
    // lifecycle ends; no task remains attached to a previous debugging port.
    let mut sessions = JoinSet::new();
    let mut discover = tokio::time::interval(HEARTBEAT_INTERVAL);
    loop {
        tokio::select! {
            _ = discover.tick() => {
                if let Ok(targets) = discover_targets(port).await {
                    for target in targets.into_iter().filter(is_pdf_preview_target) {
                        if attached.insert(target.id.clone()) {
                            let service = service.clone();
                            sessions.spawn(async move {
                                let result = run_pdf_target_session(&target, &service).await;
                                (target.id, result)
                            });
                        }
                    }
                }
            }
            Some(result) = sessions.join_next(), if !sessions.is_empty() => {
                let (target_id, result) = result.context("PDF preview session task failed")?;
                attached.remove(&target_id);
                if let Err(error) = result {
                    crate::runtime::append_log(service.paths(), "pdf_preview.session.failed",
                        json!({"targetId": target_id, "message": error.to_string()}));
                }
            }
        }
    }
}

async fn run_pdf_target_session(target: &Target, service: &BridgeService) -> anyhow::Result<()> {
    let url = target
        .web_socket_debugger_url
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("PDF preview target has no WebSocket URL"))?;
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await?;
    let mut next_id = 1;
    command(&mut socket, &mut next_id, "Runtime.enable", json!({})).await?;
    let previous = evaluate(
        &mut socket,
        &mut next_id,
        "window.__codexPlusPdfPreview?.registrationId || null",
    )
    .await?;
    let registered = command(
        &mut socket,
        &mut next_id,
        "Page.addScriptToEvaluateOnNewDocument",
        json!({"source": crate::pdf_preview::browser_script()}),
    )
    .await?;
    let identifier = registered
        .pointer("/result/identifier")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("PDF preview preload registration failed"))?;
    if let Some(old) = previous
        .pointer("/result/result/value")
        .and_then(Value::as_str)
    {
        let _ = command(
            &mut socket,
            &mut next_id,
            "Page.removeScriptToEvaluateOnNewDocument",
            json!({"identifier": old}),
        )
        .await;
    }
    evaluate(
        &mut socket,
        &mut next_id,
        crate::pdf_preview::browser_script(),
    )
    .await?;
    evaluate(
        &mut socket,
        &mut next_id,
        &format!(
            "window.__codexPlusPdfPreview.registrationId={}",
            serde_json::to_string(identifier)?
        ),
    )
    .await?;
    crate::runtime::append_log(
        service.paths(),
        "pdf_preview.ready",
        json!({"targetId": target.id}),
    );
    let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
    loop {
        heartbeat.tick().await;
        let health = evaluate(
            &mut socket,
            &mut next_id,
            "window.__codexPlusPdfPreview?.health() || null",
        )
        .await?;
        if health
            .pointer("/result/result/value/ready")
            .and_then(Value::as_bool)
            != Some(true)
        {
            // A navigation or a later Worker replacement needs a fresh preload.
            bail!("PDF preview resource loader is no longer installed");
        }
    }
}

fn pick_main_target(targets: Vec<Target>) -> Option<Target> {
    targets.into_iter().find(|target| {
        target.kind == "page"
            && target.web_socket_debugger_url.is_some()
            && (target.url == "app://-/index.html"
                || (target.url.starts_with("app://-/index.html?")
                    && !target.url.contains("avatar-overlay")))
    })
}

/// 会话内部的时限参数。默认值是正式运行使用的常量，测试可以缩短以便快速验证失活检测。
#[derive(Debug, Clone, Copy)]
struct SessionTuning {
    heartbeat: Duration,
    heartbeat_timeout: Duration,
    liveness: Duration,
}

impl Default for SessionTuning {
    fn default() -> Self {
        Self {
            heartbeat: HEARTBEAT_INTERVAL,
            heartbeat_timeout: HEARTBEAT_TIMEOUT,
            liveness: LIVENESS_INTERVAL,
        }
    }
}

async fn run_target_session(target: &Target, service: BridgeService) -> anyhow::Result<()> {
    run_target_session_with_tuning(target, service, SessionTuning::default()).await
}

async fn run_target_session_with_tuning(
    target: &Target,
    service: BridgeService,
    tuning: SessionTuning,
) -> anyhow::Result<()> {
    let websocket_url = target
        .web_socket_debugger_url
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Codex target 缺少 WebSocket 地址"))?;
    let (mut socket, _) = tokio_tungstenite::connect_async(websocket_url)
        .await
        .context("无法连接 Codex CDP WebSocket")?;
    let mut next_id = 1_u64;

    command(&mut socket, &mut next_id, "Runtime.enable", json!({})).await?;
    let _ = command(
        &mut socket,
        &mut next_id,
        "Runtime.removeBinding",
        json!({"name": BINDING_NAME}),
    )
    .await;
    command(
        &mut socket,
        &mut next_id,
        "Runtime.addBinding",
        json!({"name": BINDING_NAME}),
    )
    .await?;

    let bridge_script = browser_bridge_script();
    // Order matters: every page script reads window.__codexPlusCore at load.
    for script in [
        &bridge_script,
        CORE_SCRIPT,
        RENDERER_SCRIPT,
        API_PROVIDERS_SCRIPT,
        MODEL_ROUTING_SCRIPT,
        QUOTA_ROUTING_SCRIPT,
        AUTO_CONTINUE_SCRIPT,
        CHAT_BRIDGE_SCRIPT,
        CONTEXT_USAGE_SCRIPT,
        ANSWER_META_SCRIPT,
    ] {
        command(
            &mut socket,
            &mut next_id,
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source": script}),
        )
        .await?;
    }
    evaluate(&mut socket, &mut next_id, &bridge_script).await?;
    evaluate(&mut socket, &mut next_id, CORE_SCRIPT).await?;
    evaluate(&mut socket, &mut next_id, RENDERER_SCRIPT).await?;
    evaluate(&mut socket, &mut next_id, API_PROVIDERS_SCRIPT).await?;
    evaluate(&mut socket, &mut next_id, CONTEXT_USAGE_SCRIPT).await?;
    evaluate(&mut socket, &mut next_id, ANSWER_META_SCRIPT).await?;
    let health = evaluate(
        &mut socket,
        &mut next_id,
        "({accounts:window.__codexPlusAccounts?.health?.()||null,api:!!window.__codexPlusApi})",
    )
    .await?;
    if !health
        .get("result")
        .and_then(|value| value.get("result"))
        .and_then(|value| value.get("value"))
        .and_then(Value::as_object)
        .is_some_and(|value| {
            value
                .get("accounts")
                .and_then(|accounts| accounts.get("ready"))
                .and_then(Value::as_bool)
                == Some(true)
                && value
                    .get("accounts")
                    .and_then(|accounts| accounts.get("observerReady"))
                    .and_then(Value::as_bool)
                    == Some(true)
                && value.get("api").and_then(Value::as_bool) == Some(true)
        })
    {
        bail!("renderer 注入健康检查失败：{health}");
    }
    crate::runtime::append_log(service.paths(), "injection.renderer.ready", json!({}));
    // Model installation starts bridge requests. Receive those in the session loop,
    // rather than discarding bindingCalled events while waiting for setup replies.
    send_evaluate_async(&mut socket, &mut next_id, MODEL_ROUTING_SCRIPT).await?;
    send_evaluate_async(&mut socket, &mut next_id, QUOTA_ROUTING_SCRIPT).await?;
    send_evaluate_async(&mut socket, &mut next_id, AUTO_CONTINUE_SCRIPT).await?;
    send_evaluate_async(&mut socket, &mut next_id, CHAT_BRIDGE_SCRIPT).await?;

    let (responses_tx, mut responses_rx) = mpsc::unbounded_channel::<(String, Value)>();
    let (mut chat_rx, _chat_guard) = service.chat_bridge().attach_cdp();
    let mut heartbeat = tokio::time::interval(tuning.heartbeat);
    let mut liveness = tokio::time::interval(tuning.liveness);
    let mut pending_heartbeat: Option<u64> = None;
    let mut heartbeat_deadline = Instant::now() + tuning.heartbeat_timeout;
    let mut routing_ready = false;
    let mut prev_resume = Value::Null;
    loop {
        tokio::select! {
            next = socket.next() => {
                let Some(next) = next else { bail!("CDP WebSocket 已关闭") };
                let message = next.context("读取 CDP 消息失败")?;
                let Message::Text(text) = message else { continue };
                let value: Value = serde_json::from_str(text.as_str()).context("CDP 消息不是 JSON")?;
                // Events carry no id; without the is_some check every event would
                // count as the heartbeat reply while none is in flight.
                if pending_heartbeat.is_some() && value.get("id").and_then(Value::as_u64) == pending_heartbeat {
                    pending_heartbeat = None;
                    if let Some(state) = value.pointer("/result/result/value/resume") {
                        let stage = state["lastCheck"].as_str().unwrap_or_default();
                        let safe = json!({
                            "client":state["clientBound"].as_bool(),
                            "manager":state["managerBound"].as_bool(),
                            "enabled":state["enabledCount"].as_u64(),
                            "waiting":state["waitingCount"].as_u64(),
                            "sent":state["sentCount"].as_u64(),
                            "version":state["version"].as_u64(),
                            "stage":if stage.len()<32 && stage.bytes().all(|c| c.is_ascii_lowercase() || c==b'-') {stage} else {"unknown"}
                        });
                        if safe != prev_resume {
                            crate::runtime::append_log(service.paths(), "continue.health", safe.clone());
                            prev_resume = safe;
                        }
                    }
                    let models = value.pointer("/result/result/value/models");
                    let ready = models.and_then(|model| model.get("ready")).and_then(Value::as_bool) == Some(true);
                    if ready != routing_ready {
                        crate::runtime::append_log(service.paths(), if ready { "injection.ready" } else { "injection.models.pending" }, json!({"models": models}));
                        routing_ready = ready;
                    }
                }
                if value.get("method").and_then(Value::as_str) == Some("Runtime.bindingCalled") {
                    let name = value.pointer("/params/name").and_then(Value::as_str);
                    if name != Some(BINDING_NAME) { continue; }
                    let raw = value.pointer("/params/payload").and_then(Value::as_str).unwrap_or_default();
                    let request = match serde_json::from_str::<BridgeRequest>(raw) {
                        Ok(request) => request,
                        Err(_) => continue,
                    };
                    let tx = responses_tx.clone();
                    let service = service.clone();
                    tokio::spawn(async move {
                        let result = service.handle(&request.path, request.payload).await;
                        let _ = tx.send((request.id, result));
                    });
                } else if value.get("id").is_some()
                    && (value.get("error").is_some() || value.pointer("/result/exceptionDetails").is_some())
                {
                    crate::runtime::append_log(service.paths(), "cdp.command.failed", json!({"response": value}));
                }
            }
            Some((request_id, value)) = responses_rx.recv() => {
                let expression = format!(
                    "window.__codexPlusBridgeResolve?.({},{})",
                    serde_json::to_string(&request_id)?,
                    serde_json::to_string(&value)?
                );
                send_evaluate_async(&mut socket, &mut next_id, &expression).await?;
            }
            Some(cmd) = chat_rx.recv() => {
                let expression = format!(
                    "window.__codexPlusChatBridge?.command?.({})",
                    serde_json::to_string(&cmd)?
                );
                send_evaluate_async(&mut socket, &mut next_id, &expression).await?;
            }
            _ = liveness.tick() => {
                // 心跳已发出但没有回包：socket 可能仍然 ESTABLISHED，渲染器却不再处理消息。
                if pending_heartbeat.is_some() && Instant::now() >= heartbeat_deadline {
                    crate::runtime::append_log(
                        service.paths(),
                        "injection.heartbeat.stalled",
                        json!({"timeoutSeconds": tuning.heartbeat_timeout.as_secs()}),
                    );
                    bail!(
                        "CDP 心跳超过 {} 秒未回包，连接进入假存活状态",
                        tuning.heartbeat_timeout.as_secs()
                    );
                }
            }
            _ = heartbeat.tick() => {
                if pending_heartbeat.is_none() {
                    let id = send_evaluate_async(&mut socket, &mut next_id, HEARTBEAT_SCRIPT).await?;
                    pending_heartbeat = Some(id);
                    heartbeat_deadline = Instant::now() + tuning.heartbeat_timeout;
                }
            }
        }
    }
}

fn browser_bridge_script() -> String {
    BRIDGE_SCRIPT.replace(
        BINDING_PLACEHOLDER,
        &serde_json::to_string(BINDING_NAME).expect("binding name is serializable"),
    )
}

async fn evaluate<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    next_id: &mut u64,
    expression: &str,
) -> anyhow::Result<Value>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    command(
        socket,
        next_id,
        "Runtime.evaluate",
        json!({"expression": expression, "returnByValue": true, "awaitPromise": true}),
    )
    .await
}

async fn command<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    next_id: &mut u64,
    method: &str,
    params: Value,
) -> anyhow::Result<Value>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let id = *next_id;
    *next_id += 1;
    write_message(
        socket,
        Message::Text(
            serde_json::to_string(&json!({"id": id, "method": method, "params": params}))?.into(),
        ),
    )
    .await?;
    loop {
        let message = tokio::time::timeout(Duration::from_secs(8), socket.next())
            .await
            .context("CDP 命令超时")?
            .ok_or_else(|| anyhow::anyhow!("CDP WebSocket 已关闭"))??;
        let Message::Text(text) = message else {
            continue;
        };
        let response: Value = serde_json::from_str(text.as_str())?;
        if response.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(error) = response.get("error") {
            bail!("CDP {method} 失败：{error}");
        }
        if let Some(exception) = response.pointer("/result/exceptionDetails") {
            bail!("CDP {method} 执行异常：{exception}");
        }
        return Ok(response);
    }
}

/// 发送但不等待回包的 `Runtime.evaluate`，返回本次命令的 id，
/// 便于调用方（例如心跳）在后续消息里确认它确实被执行过。
async fn send_evaluate_async<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    next_id: &mut u64,
    expression: &str,
) -> anyhow::Result<u64>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let id = *next_id;
    *next_id += 1;
    write_message(
        socket,
        Message::Text(
            serde_json::to_string(&json!({
                "id": id,
                "method": "Runtime.evaluate",
                "params": {"expression": expression, "returnByValue": true}
            }))?
            .into(),
        ),
    )
    .await?;
    Ok(id)
}

async fn write_message<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    message: Message,
) -> anyhow::Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    tokio::time::timeout(WRITE_TIMEOUT, socket.send(message))
        .await
        .context("CDP 写入超时，连接已失效")?
        .context("写入 CDP 消息失败")
}

fn local_client() -> anyhow::Result<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .context("无法创建本地 CDP client")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::AccountPaths;

    #[test]
    fn waiting_log_reports_changes_and_backs_off() {
        let mut log = WaitLog::default();
        assert_eq!(log.record("CDP 尚未就绪"), Some(1));
        assert_eq!(log.record("CDP 尚未就绪"), None);
        assert_eq!(log.record("没有找到 Codex 主页面"), Some(3));
        let logged = (0..300)
            .filter(|_| log.record("没有找到 Codex 主页面").is_some())
            .count();
        assert_eq!(logged, 2);
        assert_eq!(log.delay(), Duration::from_secs(5));
        log.reset();
        assert_eq!(log.delay(), Duration::from_secs(1));
    }

    #[tokio::test]
    async fn endpoint_liveness_requires_a_real_codex_page() {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::path};

        let server = MockServer::start().await;
        let port = server.address().port();
        for (status, payload, expected) in [
            (500, json!({}), false),
            (200, json!({"status": "ok"}), false),
            (200, json!([]), false),
            (
                200,
                json!([{
                    "id": "restarted-codex",
                    "type": "page",
                    "title": "Codex",
                    "url": "app://-/index.html",
                    "webSocketDebuggerUrl": "ws://127.0.0.1/devtools/page/restarted-codex"
                }]),
                true,
            ),
        ] {
            server.reset().await;
            Mock::given(path("/json"))
                .respond_with(ResponseTemplate::new(status).set_body_json(payload))
                .mount(&server)
                .await;
            assert_eq!(endpoint_available(port).await, expected);
        }
    }

    fn target(url: &str, kind: &str) -> Target {
        Target {
            id: url.to_string(),
            kind: kind.to_string(),
            title: "Codex".to_string(),
            url: url.to_string(),
            web_socket_debugger_url: Some("ws://localhost/devtools/page/1".to_string()),
        }
    }

    #[test]
    fn main_target_excludes_webviews_and_avatar_overlay() {
        let picked = pick_main_target(vec![
            target("https://chatgpt.com", "webview"),
            target("app://-/index.html?initialRoute=%2Favatar-overlay", "page"),
            target("app://-/index.html", "page"),
        ])
        .unwrap();
        assert_eq!(picked.url, "app://-/index.html");
    }

    #[test]
    fn pdf_preview_targets_include_native_detached_windows_only() {
        assert!(is_pdf_preview_target(&target("app://-/index.html", "page")));
        assert!(is_pdf_preview_target(&target(
            "app://-/detached-window.html?initialRoute=%2Fdetached-window",
            "page"
        )));
        for url in [
            "app://-/index.html?initialRoute=%2Favatar-overlay",
            "app://-/other.html",
            "https://chatgpt.com/",
        ] {
            assert!(!is_pdf_preview_target(&target(url, "page")));
        }
        assert!(!is_pdf_preview_target(&target(
            "app://-/index.html",
            "webview"
        )));
    }

    #[test]
    fn bridge_script_does_not_embed_credentials() {
        let script = browser_bridge_script();
        assert!(script.contains(BINDING_NAME));
        assert!(!script.contains(BINDING_PLACEHOLDER));
        assert!(!script.contains("access_token"));
        assert!(!script.contains("refresh_token"));
    }

    #[test]
    fn bridge_script_fails_stalled_requests() {
        let script = browser_bridge_script();
        assert!(script.contains("__codexPlusPending"));
        assert!(script.contains("请求超时"));
        assert!(script.contains("桥已重新连接"));
    }

    #[test]
    fn injected_scripts_do_not_embed_provider_keys() {
        assert!(!API_PROVIDERS_SCRIPT.contains("secret-value"));
        assert!(!MODEL_ROUTING_SCRIPT.contains("apiKey"));
    }

    fn test_service(state_dir: &std::path::Path) -> BridgeService {
        BridgeService::new(AccountPaths {
            codex_home: state_dir.join("codex-home"),
            state_dir: state_dir.to_path_buf(),
            usage_endpoint: "http://127.0.0.1:1/usage".to_string(),
        })
    }

    fn healthy_health_payload(id: Value) -> Value {
        json!({
            "id": id,
            "result": {
                "result": {
                    "type": "object",
                    "value": {
                        "accounts": {"ready": true, "observerReady": true},
                        "api": true,
                        "models": {"ready": true, "modelProbe": true, "requestClients": 1},
                    }
                }
            }
        })
    }

    #[tokio::test]
    async fn model_setup_bridge_request_is_serviced_before_full_readiness() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut answered = false;
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(text.as_str()).unwrap();
                let expression = request
                    .pointer("/params/expression")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if expression == MODEL_ROUTING_SCRIPT {
                    let binding = json!({"method":"Runtime.bindingCalled", "params": {
                        "name": BINDING_NAME,
                        "payload": json!({"id":"initial-catalog", "path":"/api-providers/catalog", "payload":{}}).to_string()
                    }});
                    socket
                        .send(Message::Text(binding.to_string().into()))
                        .await
                        .unwrap();
                }
                if expression.starts_with("window.__codexPlusBridgeResolve") {
                    assert!(expression.contains("initial-catalog"));
                    assert!(expression.contains("\"status\":\"ok\""));
                    answered = true;
                }
                let complete = answered && expression == HEARTBEAT_SCRIPT;
                let mut response = healthy_health_payload(request["id"].clone());
                if !complete {
                    // A script object alone must never imply functional readiness.
                    response["result"]["result"]["value"]["models"] = json!(true);
                }
                socket
                    .send(Message::Text(response.to_string().into()))
                    .await
                    .unwrap();
                if complete {
                    socket.close(None).await.unwrap();
                    return;
                }
            }
            panic!("model catalog bridge request was never answered");
        });
        let state_dir = tempfile::tempdir().unwrap();
        let mut injected_target = target("app://-/index.html", "page");
        injected_target.web_socket_debugger_url =
            Some(format!("ws://127.0.0.1:{port}/devtools/page/1"));
        let tuning = SessionTuning {
            heartbeat: Duration::from_millis(50),
            heartbeat_timeout: Duration::from_secs(1),
            liveness: Duration::from_millis(50),
        };
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            run_target_session_with_tuning(
                &injected_target,
                test_service(state_dir.path()),
                tuning,
            ),
        )
        .await
        .expect("setup request must be answered without a retry timeout");
        server.await.unwrap();
        let log = std::fs::read_to_string(state_dir.path().join("codex-plus.log")).unwrap();
        assert!(log.contains("injection.renderer.ready"));
        assert_eq!(log.matches("\"event\":\"injection.ready\"").count(), 1);
        assert!(log.contains("modelProbe"));
    }

    /// CDP 事件没有 id。没有心跳在途时，事件不得被当成心跳回包，
    /// 否则 models 为空会把已就绪状态误记为 pending（实机日志 614 次误翻转）。
    #[tokio::test]
    async fn events_between_heartbeats_do_not_flip_model_readiness() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut heartbeats = 0;
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(text.as_str()).unwrap();
                let heartbeat = request
                    .pointer("/params/expression")
                    .and_then(Value::as_str)
                    == Some(HEARTBEAT_SCRIPT);
                let response = healthy_health_payload(request["id"].clone());
                socket
                    .send(Message::Text(response.to_string().into()))
                    .await
                    .unwrap();
                if heartbeat {
                    heartbeats += 1;
                    for _ in 0..5 {
                        let event = json!({"method":"Runtime.consoleAPICalled","params":{}});
                        socket
                            .send(Message::Text(event.to_string().into()))
                            .await
                            .unwrap();
                    }
                    if heartbeats == 3 {
                        socket.close(None).await.unwrap();
                        return;
                    }
                }
            }
        });
        let state_dir = tempfile::tempdir().unwrap();
        let mut injected_target = target("app://-/index.html", "page");
        injected_target.web_socket_debugger_url =
            Some(format!("ws://127.0.0.1:{port}/devtools/page/1"));
        let tuning = SessionTuning {
            heartbeat: Duration::from_millis(50),
            heartbeat_timeout: Duration::from_secs(1),
            liveness: Duration::from_millis(50),
        };
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            run_target_session_with_tuning(
                &injected_target,
                test_service(state_dir.path()),
                tuning,
            ),
        )
        .await;
        server.await.unwrap();
        let log = std::fs::read_to_string(state_dir.path().join("codex-plus.log")).unwrap();
        assert_eq!(log.matches("\"event\":\"injection.ready\"").count(), 1);
        assert!(!log.contains("injection.models.pending"), "{log}");
    }

    /// 模拟 macOS 睡眠唤醒后的真实故障：CDP socket 仍然 ESTABLISHED、握手命令也成功，
    /// 但渲染器不再处理消息（心跳没有回包）。会话必须在心跳超时后主动报错退出，
    /// 这样 watchdog 才能丢弃旧 socket 并重新注入。
    #[tokio::test]
    async fn session_fails_when_heartbeat_stops_being_answered() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut evaluates = 0_u32;
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                let id = value.get("id").cloned().unwrap_or(Value::Null);
                let is_evaluate =
                    value.get("method").and_then(Value::as_str) == Some("Runtime.evaluate");
                if is_evaluate {
                    evaluates += 1;
                    // 前 7 次 evaluate 是注入脚本与注入健康检查，之后模拟渲染器停止回包。
                    if evaluates > 7 {
                        continue;
                    }
                }
                let response = healthy_health_payload(id);
                if socket
                    .send(Message::Text(response.to_string().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });

        let state_dir = tempfile::tempdir().unwrap();
        let service = test_service(state_dir.path());
        let mut injected_target = target("app://-/index.html", "page");
        injected_target.web_socket_debugger_url =
            Some(format!("ws://127.0.0.1:{port}/devtools/page/1"));
        let tuning = SessionTuning {
            heartbeat: Duration::from_millis(50),
            heartbeat_timeout: Duration::from_millis(200),
            liveness: Duration::from_millis(50),
        };

        let result = tokio::time::timeout(
            Duration::from_secs(5),
            run_target_session_with_tuning(&injected_target, service, tuning),
        )
        .await
        .expect("心跳失活后会话必须自行结束，而不是永久挂起")
        .expect_err("心跳没有回包时会话必须报错");
        assert!(result.to_string().contains("心跳"), "{result}");
        server.abort();
    }
}
