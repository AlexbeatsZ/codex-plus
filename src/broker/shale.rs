//! A stateless study client. Never infer a Codex thread or forward client-supplied headers.
use super::{
    ApiIntegrations, Body, BrokerState, HeaderMap, ModelRoute, Response, Router, State, StatusCode,
    get, json, post,
};
use crate::{http, native_gateway as gateway};
use axum::extract::{FromRequest, Json, Request};
use base64::Engine;
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Clone)]
struct Study {
    apis: ApiIntegrations,
    secret: String,
}

pub(super) fn routes(apis: ApiIntegrations, port: u16) -> anyhow::Result<Router<BrokerState>> {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    crate::accounts::atomic_write(
        &apis.paths().state_dir.join("shale-endpoint.json"),
        &serde_json::to_vec(&json!({"version":1,"port":port,"secret":secret}))?,
    )?;
    Ok(Router::new()
        .route("/shale/v1/models", get(models))
        .route("/shale/v1/responses", post(responses))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(Study { apis, secret }))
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
    let Ok(models) = tokio::task::spawn_blocking(move || catalog(&s.apis)).await else {
        return reject(StatusCode::SERVICE_UNAVAILABLE, "catalog");
    };
    http::json(
        StatusCode::OK,
        &json!({"models":models,"proof":proof,"imageInput":true}),
    )
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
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
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Turn {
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
        || t.instructions.len() > 32768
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
    let texts = std::iter::once(&t.instructions).chain(t.input.iter().map(|m| &m.content));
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
    let mut body = json!({"model":model.id,"stream":true,"store":false,"instructions":t.instructions,"input":t.input.into_iter().map(study_message).collect::<Vec<_>>()});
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
        Ok(ModelRoute::Subscription) => s.apis.subscription.responses(headers, body, false).await,
        Ok(ModelRoute::External(profile, model)) => {
            super::external(profile, model, body, None, "/v1/responses").await
        }
        Err(_) => reject(StatusCode::NOT_FOUND, "model_unavailable"),
    }
}
