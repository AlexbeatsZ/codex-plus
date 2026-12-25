// Shale gets only selectable handles and compact results, never the bridge,
// vault identifiers, raw history labels, raw probe text or upstream errors.
use super::*;
use crate::BridgeService;

#[derive(Clone)]
struct Tests {
    service: BridgeService,
    secret: String,
}

pub(super) fn routes(service: BridgeService, secret: String) -> Router<BrokerState> {
    Router::new()
        .route("/shale/v1/model-test", post(request))
        .layer(axum::extract::DefaultBodyLimit::max(16 * 1024))
        .with_state(Tests { service, secret })
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Overview,
    Start {
        sources: Vec<String>,
        model: String,
        rounds: u8,
        effort: String,
    },
    Status {
        job_id: String,
    },
    Rescore {
        job_id: String,
    },
    AstraCheck {
        account: String,
        #[serde(default)]
        batch: bool,
    },
}

struct Source {
    id: String,
    kind: &'static str,
    label: String,
    handle: String,
    models: Vec<String>,
}

impl Source {
    fn key(&self, model: &str) -> String {
        format!("{}:{}:{model}", self.kind, self.id)
    }
    fn target(&self, model: &str) -> Value {
        let field = if self.kind == "account" {
            "recordId"
        } else {
            "providerId"
        };
        json!({"kind":self.kind,(field):self.id,"key":self.key(model),"modelId":model,
            "label":format!("{} · {model}",self.label)})
    }
}

fn sources(s: &Tests) -> Vec<Source> {
    let mut out: Vec<Source> = Vec::new();
    let mut subscriptions = Vec::new();
    for m in s.service.apis.catalog() {
        if m.provider_id == crate::integrations::SUBSCRIPTION_ID {
            subscriptions.push(m.model_id);
        } else if let Some(existing) = out.iter_mut().find(|src| src.id == m.provider_id) {
            existing.models.push(m.model_id);
        } else {
            out.push(Source {
                handle: String::new(),
                kind: "api",
                label: m.provider_name,
                id: m.provider_id,
                models: vec![m.model_id],
            });
        }
    }
    let config = crate::subscription::SubscriptionConfig::load(s.service.apis.paths()).ok();
    let seats = s.service.apis.subscription.display_accounts();
    let mut accounts: Vec<_> = seats
        .into_iter()
        .map(|(id, label)| Source {
            models: subscriptions
                .iter()
                .filter(|model| config.as_ref().is_some_and(|c| c.allows_model(&id, model)))
                .cloned()
                .collect(),
            id,
            kind: "account",
            label,
            handle: String::new(),
        })
        .collect();
    accounts.extend(out);
    for src in &mut accounts {
        // Reordering, renaming or restarting invalidates the displayed selection.
        src.handle = mac(
            &s.secret,
            &format!("test:{}:{}:{}", src.kind, src.id, src.label),
        );
    }
    accounts
}

fn summary(job: &Value, sources: &[Source]) -> Value {
    let result = &job["result"];
    let rows: Vec<_> = result["results"].as_array().into_iter().flatten().map(|r| {
        let model = r["modelId"].as_str().unwrap_or_default();
        let label = sources.iter().find(|s| r["key"] == s.key(model))
            .map(|s|s.label.as_str()).unwrap_or("历史来源");
        let fp = &r["dubiasFingerprint"];
        let mut reported = Vec::new();
        for p in r["probes"].as_array().into_iter().flatten() {
            if let Some(name) = p["reportedModel"].as_str().filter(|v| !v.is_empty() && v.len()<=256)
                && !reported.contains(&name) { reported.push(name); }
        }
        let rounds: Vec<_> = fp["rounds"].as_array().into_iter().flatten().map(|round| {
            let candidates: Vec<_> = round["candidates"].as_array().into_iter().flatten().take(5)
                .map(|v| json!({"model":v["model"],"probability":v["probability"],"score":v["score"]})).collect();
            json!({"candidates":candidates,"stable":round["stable"]==true,"partial":round["partial"]==true,"usedProbes":round["usedProbes"]})
        }).collect();
        let reason = match r["message"].as_str().unwrap_or_default() {
            m if m.contains("官方模型目录") => "缺少官方模型目录",
            m if m.contains("配套") => "缺少配套桌面 CLI",
            m if m.contains("额度") || r["status"]=="skipped" => "额度不足、受保留限制或无法确认",
            m if m.contains("240 秒") => "探针请求超时",
            "" => "",
            _ => "探针请求失败，请在 codex-plus 查看详情",
        };
        json!({"label":label,"requested":model,"reported":reported,"state":r["status"],"reason":reason,
            "valid":r["successfulProbes"],"decision":fp["status"],"candidate":fp["model"],
            "stable":fp["stable"]==true,"hits":fp["hits"],"scoredRounds":fp["scoredRounds"],"rounds":rounds})
    }).collect();
    json!({"jobId":job["jobId"],"state":job["state"],"done":job["done"],"total":job["total"],
        "rounds":result["rounds"],"effort":result["effort"],"rows":rows,
        "scoreFailed":result["scoreError"].is_string(),"unsaved":job["warning"].is_string()})
}

fn sanitize_astra_error(message: &str) -> String {
    let trimmed = message.trim();
    if matches!(
        trimmed,
        "快测请求超时" | "快测响应超时" | "未返回 top_p" | "快测响应过大"
    ) {
        return trimmed.to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("文本快测被拒绝（HTTP ") {
        let code: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if code.len() == 3 {
            return format!("文本快测被拒绝（HTTP {code}），未发送音频");
        }
    }
    if let Some(rest) = trimmed.strip_prefix("HTTP ") {
        let code: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if code.len() == 3 {
            let suffix = &rest[3..];
            if suffix.is_empty()
                || matches!(
                    suffix,
                    "，无法读取错误信息" | "，响应中断" | "，未收到完整响应"
                )
            {
                return format!("HTTP {code}{suffix}");
            }
            if let Some(kind) = suffix.strip_prefix("，流内错误 ")
                && matches!(kind, "error" | "response.failed" | "response.incomplete")
            {
                return format!("HTTP {code}，流内错误 {kind}");
            }
            return format!("HTTP {code}");
        }
    }
    if trimmed.contains("代理") {
        return "代理配置无效或连接失败".to_string();
    }
    if trimmed.contains("凭据") || trimmed.contains("登录") || trimmed.contains("401") {
        return "账户凭据失效，请在 codex-plus 检查".to_string();
    }
    "快测请求失败，请在 codex-plus 查看详情".to_string()
}

fn sanitize_astra_result(result: Value) -> Value {
    let model = result["model"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .unwrap_or("gpt-6.3-astra");
    let top_p = if result["topP"]["status"] == "ok"
        && let Some(value) = result["topP"]["value"]
            .as_f64()
            .filter(|v| (0.0..=1.0).contains(v))
    {
        json!({"status":"ok","value":value})
    } else {
        let msg = result["topP"]["message"].as_str().unwrap_or_default();
        json!({"status":"error","message":sanitize_astra_error(msg)})
    };
    let audio = match result["audio"]["status"].as_str() {
        Some("ok") if result["audio"]["http"].as_u64().is_some() => {
            json!({"status":"ok","http":result["audio"]["http"]})
        }
        Some("rejected") if result["audio"]["http"].as_u64().is_some() => {
            json!({"status":"rejected","http":result["audio"]["http"],"stream":result["audio"]["stream"]==true})
        }
        _ => {
            let msg = result["audio"]["message"].as_str().unwrap_or_default();
            json!({"status":"error","message":sanitize_astra_error(msg)})
        }
    };
    json!({"status":"ok","model":model,"topP":top_p,"audio":audio})
}

async fn request(State(s): State<Tests>, req: Request) -> Response<Body> {
    if !http::bearer_matches(req.headers(), &s.secret) {
        return reject(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Ok(Json(action)) = Json::<Action>::from_request(req, &s).await else {
        return reject(StatusCode::BAD_REQUEST, "invalid_test");
    };
    let service = s.service.clone();
    let handle = |path, body| service.handle(path, body);
    let ok = |v: Value| http::json(StatusCode::OK, &v);
    let catalog = || async move { tokio::task::spawn_blocking(move || sources(&s)).await };
    let job = match action {
        Action::Status { ref job_id } => {
            handle("/model-test/status", json!({"jobId":job_id})).await
        }
        Action::Rescore { ref job_id } => {
            handle("/model-test/rescore", json!({"jobId":job_id})).await
        }
        _ => Value::Null,
    };
    if job["state"] == "running" {
        return ok(summary(&job, &[]));
    }
    let Ok(list) = catalog().await else {
        return reject(StatusCode::SERVICE_UNAVAILABLE, "catalog");
    };
    match action {
        Action::Overview => {
            let state = handle("/model-test/history", json!({})).await;
            let choices: Vec<_> = list.iter().filter(|src|!src.models.is_empty()).map(|src|
                json!({"id":src.handle,"label":src.label,"kind":src.kind,"models":src.models})).collect();
            let astra_accounts: Vec<_> = list
                .iter()
                .filter(|src| src.kind == "account")
                .map(|src| json!({"id":src.handle,"label":src.label}))
                .collect();
            ok(
                json!({"sources":choices,"astraAccounts":astra_accounts,"history":state["history"],"running":state["running"][0]["jobId"]}),
            )
        }
        Action::AstraCheck { account, batch } => {
            let Some(src) = list
                .iter()
                .find(|src| src.kind == "account" && src.handle == account)
            else {
                return reject(StatusCode::CONFLICT, "source_changed");
            };
            match service.apis.subscription.astra_check(&src.id, batch).await {
                Ok(result) => ok(sanitize_astra_result(result)),
                Err(err) => ok(json!({
                    "status": "error",
                    "model": "gpt-6.3-astra",
                    "message": sanitize_astra_error(&err.to_string()),
                })),
            }
        }
        Action::Start {
            sources,
            model,
            rounds,
            effort,
        } => {
            let targets: Option<Vec<_>> = sources
                .iter()
                .map(|id| {
                    list.iter()
                        .find(|src| &src.handle == id && src.models.contains(&model))
                        .map(|src| src.target(&model))
                })
                .collect();
            let Some(targets) = targets else {
                return reject(StatusCode::CONFLICT, "source_changed");
            };
            let reply = handle(
                "/model-test/start",
                json!({"targets":targets,"rounds":rounds,"effort":effort}),
            )
            .await;
            if reply["status"] != "accepted" {
                return reject(StatusCode::CONFLICT, "test_rejected");
            }
            ok(json!({"jobId":reply["jobId"]}))
        }
        Action::Rescore { .. } | Action::Status { .. } => {
            if !job["jobId"].is_string() {
                return reject(StatusCode::UNPROCESSABLE_ENTITY, "test_unavailable");
            }
            ok(summary(&job, &list))
        }
    }
}
