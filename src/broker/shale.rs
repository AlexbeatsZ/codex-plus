//! A stateless study client. Never infer a Codex thread or forward client-supplied headers.
mod model_tests;
use super::{
    ApiIntegrations, Body, BrokerState, HeaderMap, ModelRoute, Response, Router, State, StatusCode,
    get, json, post,
};
use crate::chat_bridge::{
    CHAT_CONTEXT_WINDOW, CHAT_MODEL_ID, CHAT_MODEL_LABEL, CHAT_PREFERRED_SLUG, ChatBridge,
    ChatEvent, format_prompt,
};
use crate::{http, native_gateway as gateway};
use axum::extract::{FromRequest, Json, Request};
use base64::Engine;
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::convert::Infallible;
use uuid::Uuid;

#[derive(Clone)]
struct Study {
    apis: ApiIntegrations,
    chat_bridge: ChatBridge,
    backoff: crate::subscription::StudyBackoff,
    secret: String,
}

pub(super) fn routes(
    service: crate::BridgeService,
    port: u16,
) -> anyhow::Result<Router<BrokerState>> {
    let apis = service.apis.clone();
    let chat_bridge = service.chat_bridge().clone();
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    crate::accounts::atomic_write(
        &apis.paths().state_dir.join("shale-endpoint.json"),
        &serde_json::to_vec(&json!({"version":1,"port":port,"secret":secret}))?,
    )?;
    Ok(Router::new()
        .route("/shale/v1/models", get(models))
        .route("/shale/v1/responses", post(responses))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(Study {
            apis,
            chat_bridge,
            backoff: Default::default(),
            secret: secret.clone(),
        })
        .merge(model_tests::routes(service, secret)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    id: String,
    label: String,
    subscription: bool,
    context_window: u64,
    efforts: Vec<String>,
    verbosity: bool,
}

fn catalog(apis: &ApiIntegrations) -> Vec<Model> {
    let templates = gateway::known_templates(apis.paths());
    let mut models: Vec<_> = apis
        .catalog()
        .into_iter()
        .filter_map(|r| {
            let subscription = r.provider_id == crate::integrations::SUBSCRIPTION_ID;
            if !gateway::missing_configuration(
                &templates,
                subscription,
                &r.model_id,
                r.protocol,
                r.context_window,
                r.tool_mode,
            )
            .is_empty()
            {
                return None;
            }
            let template = gateway::find_template(&templates, &r.model_id);
            let context_window = r.context_window.or_else(|| {
                let t = template?;
                Some(
                    t["context_window"].as_u64()?.saturating_mul(
                        t["effective_context_window_percent"].as_u64().unwrap_or(95),
                    ) / 100,
                )
            })?;
            if !(2048..=10000000).contains(&context_window) {
                return None;
            }
            let efforts = template
                .and_then(|m| m["supported_reasoning_levels"].as_array())
                .into_iter()
                .flatten()
                .filter_map(|x| x["effort"].as_str().map(String::from))
                .collect();
            let verbosity = subscription
                && template.is_some_and(|t| {
                    t["support_verbosity"] == true || t["supports_verbosity"] == true
                });
            Some(Model {
                id: r.route_id,
                label: r.display_name,
                subscription,
                context_window,
                efforts,
                verbosity,
            })
        })
        .collect();
    models.sort_by_key(|m| !m.subscription);
    // Append the desktop Chat mode bridge model after native pool routes so
    // existing pool ordering stays unchanged while Shale always displays it.
    models.push(Model {
        id: CHAT_MODEL_ID.to_string(),
        label: CHAT_MODEL_LABEL.to_string(),
        subscription: true,
        context_window: CHAT_CONTEXT_WINDOW,
        efforts: Vec::new(),
        verbosity: false,
    });
    models
}

fn reject(status: StatusCode, code: &str) -> Response<Body> {
    http::error(status, "shale_error", Some(code), "学习请求未发送")
}
fn mac(secret: &str, data: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::sign(&key, data.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

async fn models(State(s): State<Study>, headers: HeaderMap) -> Response<Body> {
    let nonce = headers
        .get("x-shale-nonce")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if Uuid::parse_str(nonce).is_err()
        || !http::bearer_matches(&headers, &mac(&s.secret, &format!("client:{nonce}")))
    {
        return reject(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let proof = mac(&s.secret, &format!("server:{nonce}"));
    let Ok((models, quotas)) = tokio::task::spawn_blocking(move || {
        (catalog(&s.apis), s.apis.subscription.display_quotas())
    })
    .await
    else {
        return reject(StatusCode::SERVICE_UNAVAILABLE, "catalog");
    };
    http::json(
        StatusCode::OK,
        &json!({"models":models,"quotas":quotas,"proof":proof,"imageInput":true,"functionTools":true,"assistantCommentary":true,"modelTest":true}),
    )
}

#[derive(Deserialize, Serialize)]
struct Message {
    role: String,
    content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    images: Vec<String>,
}

fn validate_image(url: &str) -> Result<usize, StatusCode> {
    let (prefix, data) = url.split_once(',').ok_or(StatusCode::BAD_REQUEST)?;
    if !matches!(
        prefix,
        "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/webp;base64"
    ) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let valid = match prefix {
        "data:image/png;base64" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "data:image/jpeg;base64" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        _ => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
    };
    if !valid {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(bytes.len())
}

fn study_message(message: Message) -> Value {
    if message.images.is_empty() {
        return json!({"role":message.role,"content":message.content});
    }
    let mut content = vec![json!({"type":"input_text","text":message.content})];
    content.extend(
        message
            .images
            .into_iter()
            .map(|url| json!({"type":"input_image","image_url":url})),
    );
    json!({"role":"user","content":content})
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Tool {
    Function {
        name: String,
        description: String,
        parameters: Value,
        #[serde(default)]
        strict: bool,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ToolItem {
    Message {
        role: String,
        phase: String,
        content: String,
    },
    FunctionCall {
        call_id: String,
        name: String,
        arguments: String,
    },
    FunctionCallOutput {
        call_id: String,
        output: String,
    },
    Reasoning {
        encrypted_content: String,
        #[serde(default)]
        summary: Vec<Summary>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Summary {
    SummaryText { text: String },
}

// Only Shale owns tool execution. Rebuild stateless Responses items rather
// than accepting arbitrary input, tool servers or references to stored state.
fn tool_payload(tools: &[Tool], items: &[ToolItem]) -> Result<String, StatusCode> {
    if tools.is_empty() && items.is_empty() {
        return Ok(String::new());
    }
    let invalid = StatusCode::BAD_REQUEST;
    let mut names = HashSet::new();
    for Tool::Function {
        name, parameters, ..
    } in tools
    {
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || parameters["type"] != "object"
            || !names.insert(name)
        {
            return Err(invalid);
        }
    }
    let mut seen = HashSet::new();
    let mut pending = HashSet::new();
    for (index, item) in items.iter().enumerate() {
        match item {
            ToolItem::Message {
                role,
                phase,
                content,
            } => {
                if role != "assistant" || phase != "commentary" || content.trim().is_empty() {
                    return Err(invalid);
                }
            }
            ToolItem::FunctionCall { call_id, name, .. } => {
                // Unknown calls may be reported back only as rejected calls, never as successful results.
                let rejected = matches!(items.get(index + 1),
                    Some(ToolItem::FunctionCallOutput { call_id: id, output })
                    if id == call_id && serde_json::from_str::<Value>(output).ok().is_some_and(|v|
                        v.as_object().is_some_and(|o| o.len() == 1 && v["error"].is_string())));
                if (!names.contains(name) && !rejected)
                    || call_id.trim().is_empty()
                    || !seen.insert(call_id)
                {
                    return Err(invalid);
                }
                pending.insert(call_id);
            }
            ToolItem::FunctionCallOutput { call_id, .. } => {
                if !pending.remove(call_id) {
                    return Err(invalid);
                }
            }
            ToolItem::Reasoning {
                encrypted_content, ..
            } => {
                if encrypted_content.trim().is_empty() {
                    return Err(invalid);
                }
            }
        }
    }
    if !pending.is_empty()
        || (!items.is_empty() && !matches!(items.last(), Some(ToolItem::FunctionCallOutput { .. })))
    {
        return Err(invalid);
    }
    serde_json::to_string(&(tools, items)).map_err(|_| invalid)
}

#[derive(Deserialize)]
struct Turn {
    #[serde(default)]
    tools: Vec<Tool>,
    #[serde(default, rename = "toolItems")]
    tool_items: Vec<ToolItem>,
    page: String,
    model: String,
    instructions: String,
    input: Vec<Message>,
    #[serde(default)]
    effort: String,
    #[serde(default)]
    verbosity: String,
}
fn prepare(apis: &ApiIntegrations, t: Turn) -> Result<(HeaderMap, Value), StatusCode> {
    let model = catalog(apis)
        .into_iter()
        .find(|m| m.id == t.model)
        .ok_or(StatusCode::NOT_FOUND)?;
    if t.page.len() != 64
        || !t.page.bytes().all(|b| b.is_ascii_hexdigit())
        || t.instructions.trim().is_empty()
        || t.instructions.len() > 128 * 1024
        || t.input.last().is_none_or(|m| m.role != "user")
        || t.input
            .iter()
            .any(|m| !matches!(m.role.as_str(), "user" | "assistant") || m.content.is_empty())
        || (!t.effort.is_empty() && !model.efforts.contains(&t.effort))
        || (!t.verbosity.is_empty()
            && (!model.verbosity || !matches!(t.verbosity.as_str(), "low" | "medium" | "high")))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let limit = model.context_window as usize * 9 / 10;
    let mut size = t.input.len() * 12;
    let mut bytes = 0;
    for m in &t.input {
        if m.role != "user" && !m.images.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        for url in &m.images {
            bytes += validate_image(url)?;
            size += 1024;
            if bytes > 20 * 1024 * 1024 || size >= limit {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
        }
    }
    let payload = tool_payload(&t.tools, &t.tool_items)?;
    let texts = std::iter::once(&t.instructions)
        .chain(std::iter::once(&payload))
        .chain(t.input.iter().map(|m| &m.content));
    if size + texts.clone().map(String::len).sum::<usize>() >= limit {
        for text in texts {
            if size >= limit || text.len() > model.context_window as usize * 32 {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            size += tiktoken_rs::o200k_base_singleton()
                .encode_ordinary(text)
                .len();
        }
        if size >= limit {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
    }
    let mut headers = HeaderMap::new();
    let mut input = t.input.into_iter().map(study_message).collect::<Vec<_>>();
    input.extend(t.tool_items.into_iter().map(|item| json!(item)));
    let mut body = json!({"model":model.id,"stream":true,"store":false,"instructions":t.instructions,"input":input});
    if !t.tools.is_empty() {
        body["tools"] = json!(t.tools);
        if model.subscription {
            body["include"] = json!(["reasoning.encrypted_content"]);
        }
    }
    if model.subscription {
        let key = format!("shale-{}", t.page);
        headers.insert(
            "session-id",
            key.parse().map_err(|_| StatusCode::BAD_REQUEST)?,
        );
        body["prompt_cache_key"] = json!(key);
    }
    if !t.effort.is_empty() {
        body["reasoning"] = json!({"effort":t.effort});
    }
    if !t.verbosity.is_empty() {
        body["text"] = json!({"verbosity":t.verbosity});
    }
    Ok((headers, body))
}

async fn responses(State(s): State<Study>, request: Request) -> Response<Body> {
    if !http::bearer_matches(request.headers(), &s.secret) {
        return reject(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Json(t) = match Json::<Turn>::from_request(request, &s).await {
        Ok(input) => input,
        Err(e) => return reject(e.status(), "invalid_study_request"),
    };
    if t.model == CHAT_MODEL_ID {
        return chat_responses(s, t).await;
    }
    let apis = s.apis.clone();
    let (headers, body) = match tokio::task::spawn_blocking(move || prepare(&apis, t)).await {
        Ok(Ok(v)) => v,
        Ok(Err(StatusCode::PAYLOAD_TOO_LARGE)) => {
            return reject(StatusCode::PAYLOAD_TOO_LARGE, "context_length_exceeded");
        }
        Ok(Err(code)) => return reject(code, "invalid_study_request"),
        Err(_) => return reject(StatusCode::SERVICE_UNAVAILABLE, "catalog"),
    };
    match s.apis.resolve(body["model"].as_str().unwrap_or_default()) {
        Ok(ModelRoute::Subscription) => {
            let mut response = s
                .apis
                .subscription
                .responses_with_backoff(headers, body, Some(&s.backoff))
                .await;
            // The scheduler binds the header to this exact response after failover.
            // The label is local UI metadata, never part of a model request.
            if let Some(record) = response.headers_mut().remove("x-codex-plus-account-record")
                && let Ok(id) = record.to_str()
            {
                let paths = s.apis.paths().clone();
                let key = mac(&s.secret, &format!("study:{id}"));
                let id = id.to_owned();
                if let Ok(Ok(Some(label))) = tokio::task::spawn_blocking(move || {
                    crate::accounts::AccountVault::new(paths).study_label(&id)
                })
                .await
                {
                    let value =
                        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(label.trim());
                    if let Ok(encoded) = format!("{key}.{value}").parse() {
                        response.headers_mut().insert("x-shale-account", encoded);
                    }
                }
            }
            response
        }
        Ok(ModelRoute::External(profile, model)) => {
            super::external(profile, model, body, None, "/v1/responses").await
        }
        Err(_) => reject(StatusCode::NOT_FOUND, "model_unavailable"),
    }
}

fn chat_error(
    status: StatusCode,
    code: &str,
    param: Option<&str>,
    message: &str,
) -> Response<Body> {
    let mut err = json!({"type": "invalid_request_error", "code": code, "message": message});
    if let Some(p) = param {
        err["param"] = json!(p);
    }
    let mut response = http::json(status, &json!({"error": err}));
    if status == StatusCode::SERVICE_UNAVAILABLE {
        response
            .headers_mut()
            .insert("retry-after", axum::http::HeaderValue::from_static("3"));
    }
    response
}

fn sse_frame(event: &str, data: &Value) -> String {
    format!("event: {event}\ndata: {}\n\n", data)
}

async fn chat_responses(s: Study, t: Turn) -> Response<Body> {
    if t.page.len() != 64
        || !t.page.bytes().all(|b| b.is_ascii_hexdigit())
        || t.instructions.trim().is_empty()
        || t.instructions.len() > 128 * 1024
        || t.input.last().is_none_or(|m| m.role != "user")
        || t.input
            .iter()
            .any(|m| !matches!(m.role.as_str(), "user" | "assistant") || m.content.is_empty())
    {
        return reject(StatusCode::BAD_REQUEST, "invalid_study_request");
    }
    if !t.tools.is_empty() || !t.tool_items.is_empty() {
        return chat_error(
            StatusCode::BAD_REQUEST,
            "tools_not_supported",
            Some("tools"),
            "Chat 模式暂不支持函数工具",
        );
    }
    if t.input.iter().any(|m| !m.images.is_empty()) {
        return chat_error(
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            Some("input"),
            "Chat 模式暂不支持图片附件",
        );
    }
    let messages: Vec<(String, String)> =
        t.input.into_iter().map(|m| (m.role, m.content)).collect();
    let prompt = format_prompt(&t.instructions, &messages);
    let limit = CHAT_CONTEXT_WINDOW as usize * 9 / 10;
    let prompt = if prompt.len() >= limit {
        let (prompt, too_large) = tokio::task::spawn_blocking(move || {
            let len = tiktoken_rs::o200k_base_singleton()
                .encode_ordinary(&prompt)
                .len();
            (prompt, len >= limit)
        })
        .await
        .map_err(|_| ())
        .unwrap_or((String::new(), true));
        if too_large {
            return reject(StatusCode::PAYLOAD_TOO_LARGE, "context_length_exceeded");
        }
        prompt
    } else {
        prompt
    };
    let mut handle = match s
        .chat_bridge
        .start_request(prompt, CHAT_PREFERRED_SLUG, true)
    {
        Ok(h) => h,
        Err(err) => {
            let status =
                StatusCode::from_u16(err.status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
            return chat_error(status, err.code, None, &err.message);
        }
    };

    let paths = s.apis.paths().clone();
    let secret = s.secret.clone();
    let seat_header = tokio::task::spawn_blocking(move || {
        let vault = crate::accounts::AccountVault::new(paths);
        let active = vault.list_accounts().ok()?.into_iter().find(|a| a.active)?;
        let label = vault.study_label(&active.record_id).ok()??;
        let key = mac(&secret, &format!("study:{}", active.record_id));
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(label.trim());
        format!("{key}.{encoded}").parse().ok()
    })
    .await
    .ok()
    .flatten();

    let response_id = format!("resp_{}", Uuid::new_v4().simple());
    let item_id = format!("msg_{}", Uuid::new_v4().simple());
    let stream = async_stream::stream! {
        let created = json!({
            "type": "response.created",
            "response": {
                "id": response_id,
                "object": "response",
                "status": "in_progress",
                "model": CHAT_MODEL_ID,
                "output": [],
            }
        });
        yield Ok::<_, Infallible>(sse_frame("response.created", &created));

        let added = json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {
                "id": item_id,
                "type": "message",
                "role": "assistant",
                "phase": "final_answer",
                "status": "in_progress",
                "content": [],
            }
        });
        yield Ok(sse_frame("response.output_item.added", &added));

        let mut full_text = String::new();
        while let Some(event) = handle.recv().await {
            match event {
                ChatEvent::Delta(text) => {
                    full_text.push_str(&text);
                    let delta = json!({
                        "type": "response.output_text.delta",
                        "item_id": item_id,
                        "output_index": 0,
                        "content_index": 0,
                        "delta": text,
                    });
                    yield Ok(sse_frame("response.output_text.delta", &delta));
                }
                ChatEvent::Done => {
                    handle.mark_completed();
                    if full_text.is_empty() {
                        let failed = json!({
                            "type": "response.failed",
                            "response": {
                                "id": response_id,
                                "status": "failed",
                                "error": {
                                    "code": "server_error",
                                    "message": "桌面端 Chat 未返回内容"
                                }
                            }
                        });
                        yield Ok(sse_frame("response.failed", &failed));
                        return;
                    }
                    let done_text = json!({
                        "type": "response.output_text.done",
                        "item_id": item_id,
                        "output_index": 0,
                        "content_index": 0,
                        "text": full_text,
                    });
                    yield Ok(sse_frame("response.output_text.done", &done_text));
                    let completed = json!({
                        "type": "response.completed",
                        "response": {
                            "id": response_id,
                            "object": "response",
                            "status": "completed",
                            "model": CHAT_MODEL_ID,
                            "output": [{
                                "id": item_id,
                                "type": "message",
                                "role": "assistant",
                                "phase": "final_answer",
                                "status": "completed",
                                "content": [{
                                    "type": "output_text",
                                    "text": full_text,
                                    "annotations": [],
                                }],
                            }],
                        }
                    });
                    yield Ok(sse_frame("response.completed", &completed));
                    return;
                }
                ChatEvent::Error { code, message, .. } => {
                    handle.mark_completed();
                    let failed = json!({
                        "type": "response.failed",
                        "response": {
                            "id": response_id,
                            "status": "failed",
                            "error": {
                                "code": code,
                                "message": message,
                            }
                        }
                    });
                    yield Ok(sse_frame("response.failed", &failed));
                    return;
                }
            }
        }
        let failed = json!({
            "type": "response.failed",
            "response": {
                "id": response_id,
                "status": "failed",
                "error": {
                    "code": "server_error",
                    "message": "桌面端 Chat 连接意外结束"
                }
            }
        });
        yield Ok(sse_frame("response.failed", &failed));
    };

    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "text/event-stream")
        .header(axum::http::header::CACHE_CONTROL, "no-cache")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| reject(StatusCode::INTERNAL_SERVER_ERROR, "stream"));
    if let Some(header) = seat_header {
        response.headers_mut().insert("x-shale-account", header);
    }
    response
}
