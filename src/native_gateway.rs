//! Native OpenAI identity with explicit broker-owned model routes. The URL
//! capability authenticates local clients without replacing their ChatGPT auth.
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};
use std::{fs, io::Read, path::PathBuf};

use anyhow::{Context as _, bail};
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Method, Response, StatusCode, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use toml_edit::{DocumentMut, value};

use crate::accounts::{AccountPaths, AccountVault, atomic_write};
use crate::http::BODY_LIMIT as LIMIT;
use crate::integrations::ApiIntegrations;
use crate::providers::{ProviderProtocol, ToolMode, is_managed_route};

const SETTINGS: &str = "native-gateway.json";
const TEMPLATE_ARCHIVE: &str = "native-model-templates.json";
const THREAD_ROUTES: &str = "native-thread-routes.json";
/// Thread routes only matter while a task can still compact or be reviewed.
const THREAD_ROUTE_TTL_SECS: u64 = 90 * 24 * 60 * 60;
const THREAD_ROUTE_LIMIT: usize = 5000;

pub(crate) mod client_metadata;

#[cfg(test)]
mod tests;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Settings {
    pub capability: String,
    pub original_base: Option<String>,
    pub original_catalog: Option<PathBuf>,
}

impl Settings {
    pub fn load(paths: &AccountPaths) -> anyhow::Result<Option<Self>> {
        match fs::read(paths.state_dir.join(SETTINGS)) {
            Ok(bytes) => Ok(Some(
                serde_json::from_slice(&bytes).context("原生路由配置无效")?,
            )),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn reconcile(
        paths: &AccountPaths,
        config: &mut DocumentMut,
        port: u16,
    ) -> anyhow::Result<()> {
        let provider = config
            .get("model_provider")
            .and_then(|v| v.as_str())
            .unwrap_or("openai")
            .to_string();
        if ![
            "openai",
            crate::config::BROKER_PROVIDER_ID,
            crate::config::POOL_PROVIDER_ID,
        ]
        .contains(&provider.as_str())
        {
            bail!("手机兼容路由不能接管其他默认 provider：{provider}");
        }
        let settings = match Self::load(paths)? {
            Some(settings) => settings,
            None => Self {
                capability: uuid::Uuid::new_v4().simple().to_string(),
                original_base: config
                    .get("openai_base_url")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                original_catalog: config
                    .get("model_catalog_json")
                    .and_then(|v| v.as_str())
                    .map(PathBuf::from),
            },
        };
        // Do not silently replace a user's subsequent endpoint edit.
        if let Some(current) = config.get("openai_base_url").and_then(|v| v.as_str()) {
            if Some(current) != settings.original_base.as_deref() && !settings.owns_url(current) {
                bail!("openai_base_url 已被外部修改，请先恢复或移除旧原生路由配置");
            }
        }
        atomic_write(
            &paths.state_dir.join(SETTINGS),
            &serde_json::to_vec_pretty(&settings)?,
        )?;
        config["openai_base_url"] = value(format!(
            "http://127.0.0.1:{port}/native/{}/backend-api/codex",
            settings.capability
        ));
        // Existing legacy tables remain available for old tasks and native forks.
        if provider != "openai" {
            config["model_provider"] = value("openai");
        }
        // A user-owned static catalog is retained as the authoritative template.
        // Point to our merged copy only in that explicit static-catalog mode.
        if settings.original_catalog.is_some() {
            let merged = catalog(paths, &ApiIntegrations::new(paths.clone()), &settings)?;
            let destination = paths.state_dir.join("native-models.json");
            atomic_write(&destination, &serde_json::to_vec(&merged)?)?;
            config["model_catalog_json"] = value(destination.to_string_lossy().as_ref());
        }
        Ok(())
    }

    fn owns_url(&self, url: &str) -> bool {
        let Ok(url) = reqwest::Url::parse(url) else {
            return false;
        };
        url.host_str() == Some("127.0.0.1")
            && url.path() == format!("/native/{}/backend-api/codex", self.capability)
    }

    fn upstream(&self, headers: &HeaderMap) -> &str {
        self.original_base.as_deref().unwrap_or_else(|| {
            if headers.contains_key("chatgpt-account-id") {
                "https://chatgpt.com/backend-api/codex"
            } else {
                "https://api.openai.com/v1"
            }
        })
    }

    fn may_use_live_login(&self) -> bool {
        self.original_base.as_ref().is_none_or(|base| {
            let Ok(url) = reqwest::Url::parse(base) else {
                return false;
            };
            (url.scheme() == "https"
                && matches!(
                    url.host_str(),
                    Some("chatgpt.com" | "us.chatgpt.com" | "gov.chatgpt.com")
                ))
                || (cfg!(test) && url.host_str() == Some("127.0.0.1"))
        })
    }
}

fn official_entries(doc: &Value) -> Vec<Value> {
    doc["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| m["slug"].as_str().is_some_and(|id| !is_managed_route(id)))
        .cloned()
        .collect()
}

type CachedEntries = (Option<SystemTime>, u64, Arc<Vec<Value>>);
static ENTRY_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedEntries>>> = OnceLock::new();

/// Template files are several hundred KB and are read for every routed
/// request; reparse only when the file's modification time or size changes.
fn read_entries(path: &std::path::Path) -> Arc<Vec<Value>> {
    let Ok(metadata) = fs::metadata(path) else {
        return Arc::default();
    };
    let stamp = (metadata.modified().ok(), metadata.len());
    let cache = ENTRY_CACHE.get_or_init(Mutex::default);
    if let Some((modified, len, entries)) = cache.lock().unwrap().get(path)
        && (*modified, *len) == stamp
        && stamp.0.is_some()
    {
        return entries.clone();
    }
    let entries = Arc::new(
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .map(|doc| official_entries(&doc))
            .unwrap_or_default(),
    );
    cache
        .lock()
        .unwrap()
        .insert(path.to_path_buf(), (stamp.0, stamp.1, entries.clone()));
    entries
}

fn merge_templates(paths: &AccountPaths, settings: &Settings, into: &mut Vec<Value>) {
    for path in template_sources(paths, settings).into_iter().flatten() {
        for model in read_entries(&path).iter() {
            if !into.iter().any(|m| m["slug"] == model["slug"]) {
                into.push(model.clone());
            }
        }
    }
}

fn template_sources(paths: &AccountPaths, settings: &Settings) -> [Option<PathBuf>; 4] {
    [
        settings.original_catalog.clone(),
        Some(paths.state_dir.join("official-models.json")),
        Some(paths.state_dir.join(TEMPLATE_ARCHIVE)),
        Some(paths.codex_home.join("models_cache.json")),
    ]
}

pub fn native_models(paths: &AccountPaths, settings: &Settings) -> anyhow::Result<Vec<Value>> {
    for path in template_sources(paths, settings).into_iter().flatten() {
        let models = read_entries(&path);
        if !models.is_empty() {
            return Ok(models.as_ref().clone());
        }
    }
    bail!("原生模型模板尚未就绪，请先让官方客户端完成一次模型目录读取")
}

// The official list can differ between refreshes. Route capabilities must not
// shrink because one refresh omitted a model, so every seen entry is archived.
fn archive_templates(paths: &AccountPaths, fresh: &[Value]) -> anyhow::Result<()> {
    let _guard = crate::store::lock(&paths.state_dir.join(".native-templates.lock"))?;
    let path = paths.state_dir.join(TEMPLATE_ARCHIVE);
    let before = read_entries(&path);
    let mut archived = before.as_ref().clone();
    for model in fresh {
        archived.retain(|old| old["slug"] != model["slug"]);
        archived.insert(0, model.clone());
    }
    archived.truncate(200);
    // Most refreshes repeat the same list; skip rewriting an identical archive.
    if archived.len() == before.len()
        && archived
            .iter()
            .all(|model| before.iter().any(|old| old == model))
    {
        return Ok(());
    }
    atomic_write(&path, &serde_json::to_vec(&json!({"models": archived}))?)?;
    Ok(())
}

pub fn find_template<'a>(templates: &'a [Value], model_id: &str) -> Option<&'a Value> {
    // A relay may namespace a native model ("vendor/gpt-x"); the last segment
    // names the model whose real capabilities apply.
    let bare = model_id.rsplit('/').next().unwrap_or(model_id);
    templates
        .iter()
        .find(|m| m["slug"] == model_id)
        .or_else(|| templates.iter().find(|m| m["slug"] == bare))
}

// A name alone cannot establish a subscription model's capabilities.
// A relay may have a vendor prefix, but a subscription needs the exact slug.
fn native_metadata_ready(model: &Value) -> bool {
    let Some(window) = model["context_window"].as_u64().filter(|w| *w > 0) else {
        return false;
    };
    let percent = model["effective_context_window_percent"]
        .as_u64()
        .unwrap_or(95);
    let effective = window.saturating_mul(percent) / 100;
    (1..=100).contains(&percent)
        && matches!(
            model["tool_mode"].as_str(),
            Some("code_mode_only" | "direct")
        )
        && (effective != 258400
            || model["comp_hash"]
                .as_str()
                .is_some_and(|v| !v.trim().is_empty()))
}

pub(crate) fn subscription_template_ready(templates: &[Value], id: &str) -> bool {
    templates
        .iter()
        .find(|m| m["slug"] == id)
        .is_some_and(native_metadata_ready)
}

/// What the user must still declare before a route can be offered. Nothing is
/// guessed: a matched official template supplies a model's window, the
/// subscription backend is the official one, and Chat conversion can only
/// inline tools. A relay's tool support is unknowable from its model name.
pub fn missing_configuration(
    templates: &[Value],
    subscription: bool,
    model_id: &str,
    protocol: Option<ProviderProtocol>,
    window: Option<u64>,
    tool_mode: Option<ToolMode>,
) -> Vec<&'static str> {
    if subscription {
        return if subscription_template_ready(templates, model_id) {
            Vec::new()
        } else {
            vec!["官方能力信息"]
        };
    }
    let mut missing = Vec::new();
    if window.is_none() && find_template(templates, model_id).is_none() {
        missing.push("上下文窗口");
    }
    if tool_mode.is_none() && protocol != Some(ProviderProtocol::ChatCompletions) {
        missing.push("工具策略");
    }
    missing
}

/// Every official template this host has seen, for checks outside a catalog build.
pub fn known_templates(paths: &AccountPaths) -> Vec<Value> {
    let settings = Settings::load(paths).ok().flatten().unwrap_or_default();
    let mut templates: Vec<Value> = Vec::new();
    merge_templates(paths, &settings, &mut templates);
    templates
}

/// A subscription account's own `/models` reply is authoritative for its models.
pub fn archive_official(paths: &AccountPaths, doc: &Value) -> anyhow::Result<()> {
    archive_templates(paths, &official_entries(doc))
}

pub fn catalog(
    paths: &AccountPaths,
    apis: &ApiIntegrations,
    settings: &Settings,
) -> anyhow::Result<Value> {
    catalog_with(paths, apis, settings, native_models(paths, settings)?)
}

fn catalog_with(
    paths: &AccountPaths,
    apis: &ApiIntegrations,
    settings: &Settings,
    official: Vec<Value>,
) -> anyhow::Result<Value> {
    anyhow::ensure!(!official.is_empty(), "原生模型模板尚未就绪");
    let mut templates = official.clone();
    merge_templates(paths, settings, &mut templates);
    let mut models = official;
    for model in &mut models {
        if let Some(name) = model["display_name"].as_str() {
            model["display_name"] = json!(crate::providers::model_label(name));
        }
    }
    for route in apis.catalog() {
        let subscription = route.provider_id == crate::integrations::SUBSCRIPTION_ID;
        if !missing_configuration(
            &templates,
            subscription,
            &route.model_id,
            route.protocol,
            route.context_window,
            route.tool_mode,
        )
        .is_empty()
        {
            continue;
        }
        let exact = find_template(&templates, &route.model_id);
        // An unmatched route only borrows the template's field layout; every
        // capability below comes from the user or is switched off.
        let mut model = exact.unwrap_or(&templates[0]).clone();
        model["slug"] = json!(route.route_id);
        model["display_name"] = json!(route.display_name);
        model["description"] = json!(format!("{} · {}", route.provider_name, route.model_id));
        model["visibility"] = json!("list");
        model["supported_in_api"] = json!(true);
        model["upgrade"] = Value::Null;
        model["availability_nux"] = Value::Null;
        // Lite adds web.run, whose alpha/search endpoint belongs to the official account.
        model["use_responses_lite"] = json!(false);
        if exact.is_none() {
            model["input_modalities"] = json!(["text"]);
            model["supported_reasoning_levels"] = json!([]);
            model["supports_reasoning_effort_updates"] = json!(false);
        }
        // Subscription routes (None) reach the official backend and keep its
        // deferred loading. A relay's tool support is the user's declaration.
        let tool_mode = if route.protocol == Some(ProviderProtocol::ChatCompletions) {
            Some(ToolMode::Direct)
        } else {
            route.tool_mode
        };
        match tool_mode {
            Some(ToolMode::Direct) => {
                model["tool_mode"] = json!("direct");
                model["supports_search_tool"] = json!(false);
                model["experimental_supported_tools"] = json!([]);
            }
            Some(ToolMode::Deferred) => {
                model["tool_mode"] = json!("code_mode_only");
                model["supports_search_tool"] = json!(true);
                model["experimental_supported_tools"] = json!([]);
            }
            None => {}
        }
        if let Some(window) = route.context_window {
            model["context_window"] = json!(window);
            model["max_context_window"] = json!(window);
            model["auto_compact_token_limit"] = json!(window * 9 / 10);
        }
        models.push(model);
    }
    Ok(json!({"models": models}))
}

// The renderer can select a newly enabled route before app-server refreshes.
// Only augment the wire catalog, never the gateway's set of allowed routes.
fn preload_subscription_metadata(client: &mut Value) {
    preload_subscription_metadata_impl(client, |_| None);
}

fn preload_subscription_metadata_for_paths(paths: &AccountPaths, client: &mut Value) {
    let config = crate::subscription::SubscriptionConfig::load(paths).ok();
    preload_subscription_metadata_impl(client, |id| {
        config.as_ref().and_then(|config| {
            config
                .models
                .iter()
                .find(|model| model.model_id == id)
                .filter(|model| !model.display_name.trim().is_empty())
                .map(|model| model.display_name.clone())
        })
    });
}

fn preload_subscription_metadata_impl(
    client: &mut Value,
    configured_name: impl Fn(&str) -> Option<String>,
) {
    let Some(models) = client["models"].as_array_mut() else {
        return;
    };
    for index in 0..models.len() {
        let source = &models[index];
        let Some(id) = source["slug"].as_str() else {
            continue;
        };
        if is_managed_route(id)
            || source["visibility"] != "list"
            || source["tool_mode"] != "code_mode_only"
            || !native_metadata_ready(source)
        {
            continue;
        }
        let alias = crate::subscription::route_id(id);
        if models.iter().any(|model| model["slug"] == alias) {
            continue;
        }
        let mut hidden = source.clone();
        hidden["slug"] = json!(alias);
        let name = configured_name(id).unwrap_or_else(|| crate::providers::model_label(id));
        hidden["display_name"] = json!(format!("Codex/{name}"));
        hidden["visibility"] = json!("hide");
        hidden["upgrade"] = Value::Null;
        hidden["availability_nux"] = Value::Null;
        hidden["use_responses_lite"] = json!(false);
        hidden["supported_in_api"] = json!(true);
        models.push(hidden);
    }
}

// Only the fixed prompt is checked: conversation history can be compacted,
// tools and instructions cannot. o200k is a local estimate, not quota billing
// and not a promise about a third-party tokenizer. Never truncate user data.
#[cfg(test)]
fn check_fixed_prompt(body: &Value, window: u64) -> anyhow::Result<()> {
    check_fixed_prompt_at_limit(body, window, window.saturating_mul(9) / 10)
}

fn check_fixed_prompt_at_limit(body: &Value, window: u64, limit: u64) -> anyhow::Result<()> {
    let mut fixed = String::new();
    if let Some(instructions) = body["instructions"].as_str() {
        fixed.push_str(instructions);
    }
    if let Some(tools) = body["tools"].as_array() {
        for tool in tools {
            fixed.push_str(&serde_json::to_string(tool)?);
        }
    }
    if let Some(input) = body["input"].as_array() {
        for item in input {
            if matches!(item["role"].as_str(), Some("system" | "developer")) {
                fixed.push_str(&serde_json::to_string(item)?);
            }
        }
    }
    // UTF-8 byte count is an upper bound for this BPE. Ordinary small prompts
    // avoid tokenizer initialization and work altogether.
    if fixed.len() as u64 >= limit {
        let tokens = tiktoken_rs::o200k_base_singleton()
            .encode_ordinary(&fixed)
            .len() as u64;
        anyhow::ensure!(
            tokens < limit,
            "固定指令和工具定义约 {tokens} token，已达到模型 {window} token 窗口的压缩阈值。请求未发送；压缩历史不能解决此问题。请减少启用的工具，或在 API 接入中填写上游实际支持的上下文窗口；旧任务请重新选择模型或新建任务。"
        );
    }
    Ok(())
}

/// Code mode's single top-level tool (`codex_code_mode::PUBLIC_TOOL_NAME`).
const CODE_MODE_TOOL: &str = "exec";

// A task created before the client's catalog held this route runs on Codex's
// unknown-model fallback (`model_info_from_slug`: 272000 window, tool_mode
// unset, so Direct) for its whole life. Its window is invisible here, but the
// tools are not: a code_mode_only entry always sends the `exec` tool, the
// fallback instead inlines every MCP/plugin tool (~150-200k tokens a request).
// Requests without tools (compaction, titles) carry no such cost and pass.
fn check_client_metadata(
    entry: &crate::providers::CatalogModel,
    model: &Value,
    body: &Value,
) -> anyhow::Result<()> {
    if model["tool_mode"].as_str() != Some("code_mode_only") {
        return Ok(());
    }
    let Some(tools) = body["tools"].as_array().filter(|tools| !tools.is_empty()) else {
        return Ok(());
    };
    if tools.iter().any(|tool| tool["name"] == CODE_MODE_TOOL) {
        return Ok(());
    }
    bail!(
        "模型 {} 本轮请求缺少代码模式工具 exec，可能导致大量工具定义内联，请求未发送。若刚切换模型，请等目录刷新后在原任务重试。",
        entry.display_name
    )
}

pub fn request_preflight(
    apis: &ApiIntegrations,
    route: &str,
    headers: &HeaderMap,
    body: &Value,
    client_model: Option<&str>,
) -> anyhow::Result<()> {
    let paths = apis.paths();
    let settings = Settings::load(paths)?.unwrap_or_default();
    let entries = apis.catalog();
    let entry = entries.iter().find(|m| {
        m.route_id == route
            || (m.provider_id == crate::integrations::SUBSCRIPTION_ID && m.model_id == route)
    });
    let Some(entry) = entry else {
        return Ok(());
    }; // routing owns unknown/disabled errors
    // Budget against the exact entry the client was given, so the guard can
    // never disagree with the window and compaction point it is enforcing.
    let catalog = catalog(paths, apis, &settings).map_err(|_| {
        anyhow::anyhow!(
            "模型能力目录尚未就绪，无法确认上下文窗口和工具策略，请求未发送。请刷新模型目录后重试。"
        )
    })?;
    let Some(model) = catalog["models"]
        .as_array()
        .and_then(|models| models.iter().find(|m| m["slug"] == entry.route_id.as_str()))
    else {
        // Withheld from the catalog for missing configuration; an old task may
        // still name it, and sending would mean guessing its window or tools.
        if entry.provider_id == crate::integrations::SUBSCRIPTION_ID {
            bail!(
                "订阅模型 {} 缺少官方能力信息，请求未发送。请在“API 接入 → ChatGPT 订阅”中重新读取模型后保存。",
                entry.model_id
            );
        }
        bail!(
            "模型 {} 尚未配置上下文窗口或工具策略，codex-plus 不会替它假设，请求未发送。请在“API 接入”中填写后保存，并重新选择模型。",
            entry.model_id
        );
    };
    check_client_metadata(entry, model, body)?;
    let allowed = match client_model {
        Some(model) if model != entry.route_id && model != entry.model_id => vec![model],
        _ => vec![entry.route_id.as_str(), entry.model_id.as_str()],
    };
    verify_client_capabilities(paths, &catalog, headers, body, &allowed)?;
    let Some(window) = model["context_window"].as_u64() else {
        bail!("模型能力目录缺少上下文窗口，请求未发送");
    };
    let default_limit = window.saturating_mul(9) / 10;
    let limit = model["auto_compact_token_limit"]
        .as_u64()
        .filter(|limit| *limit > 0)
        .unwrap_or(default_limit)
        .min(default_limit);
    check_fixed_prompt_at_limit(body, window, limit)
}

fn verify_client_capabilities(
    paths: &AccountPaths,
    catalog: &Value,
    headers: &HeaderMap,
    body: &Value,
    allowed: &[&str],
) -> anyhow::Result<()> {
    let models = catalog["models"]
        .as_array()
        .context("模型目录无效，请求未发送")?;
    client_metadata::verify(paths, models, headers, body, allowed).map_err(|error| anyhow::anyhow!(
        "无法确认客户端实际加载的模型能力：{error}。请求未发送。请在原会话重试，若反复出现请检查本轮会话记录和模型目录。"
    ))
}

/// Bare official inference used to bypass every metadata guard. Keep account
/// ownership, but require the same evidence before forwarding a normal turn.
pub fn official_preflight(
    apis: &ApiIntegrations,
    headers: &HeaderMap,
    body: &Value,
) -> anyhow::Result<()> {
    // The native private reviewer has its own fixed policy and ephemeral runtime.
    // It is not a generation route and must not inherit its parent's model info.
    if body["model"] == crate::subscription::AUTO_REVIEW_MODEL {
        return Ok(());
    }
    let paths = apis.paths();
    let settings = Settings::load(paths)?.unwrap_or_default();
    let catalog = catalog(paths, apis, &settings)
        .map_err(|_| anyhow::anyhow!("模型能力目录尚未就绪，请求未发送"))?;
    let model = catalog["models"]
        .as_array()
        .and_then(|models| models.iter().find(|m| m["slug"] == body["model"]))
        .context("模型不在已确认的能力目录中，请求未发送")?;
    anyhow::ensure!(
        native_metadata_ready(model),
        "官方模型缺少可确认的窗口、工具策略或能力版本，请求未发送。"
    );
    if model["tool_mode"] == "code_mode_only"
        && body["tools"].as_array().is_some_and(|tools| {
            !tools.is_empty() && !tools.iter().any(|t| t["name"] == CODE_MODE_TOOL)
        })
    {
        bail!(
            "客户端工具形态与已确认的模型能力不一致，请求未发送。请等待客户端同步模型目录后重试。"
        )
    }
    verify_client_capabilities(
        paths,
        &catalog,
        headers,
        body,
        &[body["model"].as_str().unwrap_or("")],
    )
}

pub async fn models(
    client: &reqwest::Client,
    paths: &AccountPaths,
    apis: &ApiIntegrations,
    settings: &Settings,
    headers: &HeaderMap,
    query: Option<&str>,
) -> anyhow::Result<Response<Body>> {
    // Native refresh is bounded; a network failure keeps the last official template.
    remember_client_version(query);
    let version = query
        .and_then(client_version_from_query)
        .map(str::to_string);
    let fresh = if settings.original_catalog.is_none() {
        fetch_official(client, paths, settings, headers, query).await
    } else {
        Err(anyhow::anyhow!("original catalog is pinned"))
    };
    let query = query.unwrap_or("").to_string();
    let (paths, apis, settings) = (paths.clone(), apis.clone(), settings.clone());
    let body = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u8>> {
        let official = match fresh {
            Ok((models, bytes)) => {
                log_refresh_if_changed(&paths, &query, &models);
                archive_templates(&paths, &models)?;
                atomic_write(&paths.state_dir.join("official-models.json"), &bytes)?;
                if let Some(version) = &version {
                    atomic_write(&version_snapshot(&paths, version), &bytes)?;
                }
                models
            }
            Err(error) => {
                // Several official clients of different versions share this
                // gateway and the server filters the list by version. A fallback
                // must answer with the list this same version last received;
                // another version's list silently drops models and the client
                // then sizes them with fallback metadata (small window, inlined tools).
                let snapshot = version
                    .as_deref()
                    .filter(|_| settings.original_catalog.is_none())
                    .map(|version| read_entries(&version_snapshot(&paths, version)))
                    .filter(|models| !models.is_empty());
                let served = if snapshot.is_some() {
                    "version_snapshot"
                } else {
                    "shared"
                };
                if settings.original_catalog.is_none() {
                    log_refresh_failure(&paths, &query, &error.to_string(), served);
                }
                match snapshot {
                    Some(models) => models.as_ref().clone(),
                    None => native_models(&paths, &settings)?,
                }
            }
        };
        let mut client = catalog_with(&paths, &apis, &settings, official)?;
        preload_subscription_metadata_for_paths(&paths, &mut client);
        Ok(serde_json::to_vec(&client)?)
    })
    .await??;
    let etag = format!("\"{:x}\"", Sha256::digest(&body));
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))?)
}

/// Official traffic honours the proxy configured in the subscription panel,
/// the same policy as usage reads and the account pool.
pub fn http_client(paths: &AccountPaths) -> anyhow::Result<reqwest::Client> {
    let proxy = crate::subscription::SubscriptionConfig::load(paths)
        .map(|config| config.proxy_url)
        .unwrap_or_default();
    crate::net::official_client(&proxy)
}

async fn fetch_official(
    client: &reqwest::Client,
    paths: &AccountPaths,
    settings: &Settings,
    headers: &HeaderMap,
    query: Option<&str>,
) -> anyhow::Result<(Vec<Value>, Bytes)> {
    let mut upstream_headers =
        official_headers(paths, settings, headers).unwrap_or_else(|_| forward_headers(headers));
    // The official list is ~850 KB as identity: through a desktop proxy that
    // takes 5-8 s and never fits the deadline. Ask for the encodings decoded
    // here, replacing the client's own Accept-Encoding: `header()` appends, and
    // the client's zstd/br then arrived undecoded as "invalid JSON".
    upstream_headers.insert(
        header::ACCEPT_ENCODING,
        header::HeaderValue::from_static(MODELS_ACCEPT_ENCODING),
    );
    let mut url = format!(
        "{}/models",
        settings.upstream(&upstream_headers).trim_end_matches('/')
    );
    if let Some(query) = query {
        url.push('?');
        url.push_str(query);
    }
    let response = client
        .get(url)
        .headers(upstream_headers)
        .timeout(MODELS_UPSTREAM_TIMEOUT)
        .send()
        .await
        .map_err(|error| anyhow::anyhow!("request failed: {}", error.without_url()))?;
    let status = response.status();
    anyhow::ensure!(status.is_success(), "HTTP {}", status.as_u16());
    let encoding = response
        .headers()
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let raw = response
        .bytes()
        .await
        .map_err(|error| anyhow::anyhow!("body failed: {}", error.without_url()))?;
    let bytes = decode_models_body(&encoding, raw)?;
    let doc = serde_json::from_slice::<Value>(&bytes).context("invalid JSON")?;
    let models = official_entries(&doc);
    anyhow::ensure!(!models.is_empty(), "empty model list");
    Ok((models, bytes))
}

/// Encodings the official endpoint actually serves (it ignores zstd), smallest first.
const MODELS_ACCEPT_ENCODING: &str = "br, gzip";
/// The client waits on this response; a slow upstream falls back to the stored list.
/// Compressed fetches measured 1.2-2.7 s through a desktop proxy (2026-11-22).
const MODELS_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(4);

/// Decodes the catalog body; the stored snapshots and served catalog stay plain JSON.
fn decode_models_body(encoding: &str, raw: Bytes) -> anyhow::Result<Bytes> {
    let mut out = Vec::new();
    match encoding {
        "" | "identity" => return Ok(raw),
        "br" => brotli_decompressor::Decompressor::new(raw.as_ref(), 8192)
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut out)
            .context("brotli decode failed")?,
        "gzip" | "x-gzip" => flate2::read::GzDecoder::new(raw.as_ref())
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut out)
            .context("gzip decode failed")?,
        other => bail!("unsupported content-encoding {other}"),
    };
    anyhow::ensure!(out.len() <= LIMIT, "model list too large");
    Ok(Bytes::from(out))
}

/// The last successful official list per client version; the version string
/// is validated to a filename-safe charset by `client_version_from_query`.
fn version_snapshot(paths: &AccountPaths, version: &str) -> PathBuf {
    paths
        .state_dir
        .join("official-models")
        .join(format!("{version}.json"))
}

static LAST_REFRESH: OnceLock<Mutex<Option<(String, Vec<String>)>>> = OnceLock::new();
static LAST_FAILURE: Mutex<Option<(String, String)>> = Mutex::new(None);
static CLIENT_VERSION: Mutex<Option<String>> = Mutex::new(None);
/// Used until the official client has refreshed its catalog through us once.
const FALLBACK_CLIENT_VERSION: &str = "0.169.0";

/// The newest `client_version` seen. The model list is filtered by version and
/// other official clients (an older CLI, an MCP bridge's app-server) share
/// this gateway; the last caller must not decide what subscription discovery
/// asks for, or newer models vanish from the desktop's routes.
pub fn native_client_version() -> String {
    CLIENT_VERSION
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| FALLBACK_CLIENT_VERSION.to_string())
}

fn client_version_from_query(query: &str) -> Option<&str> {
    query.split('&').find_map(|pair| {
        pair.strip_prefix("client_version=")
            .filter(|v| !v.is_empty() && v.len() <= 32 && !v.starts_with('.'))
            .filter(|v| {
                v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
            })
    })
}

fn version_key(version: &str) -> Vec<u64> {
    version
        .split(['-', '+'])
        .next()
        .unwrap_or("")
        .split('.')
        .map(|part| part.parse().unwrap_or(0))
        .collect()
}

fn newer_version(current: Option<&str>, seen: &str) -> bool {
    current.is_none_or(|current| version_key(seen) > version_key(current))
}

fn remember_client_version(query: Option<&str>) {
    if let Some(version) = query.and_then(client_version_from_query) {
        let mut current = CLIENT_VERSION.lock().unwrap();
        if newer_version(current.as_deref(), version) {
            *current = Some(version.to_string());
        }
    }
}

// Failures repeat on every refresh while upstream is unreachable; record only
// changes, and forget the state once a refresh succeeds.
fn log_refresh_failure(paths: &AccountPaths, query: &str, reason: &str, served: &str) {
    let key = (query.to_string(), format!("{reason}|{served}"));
    let mut last = LAST_FAILURE.lock().unwrap();
    if last.as_ref() == Some(&key) {
        return;
    }
    crate::runtime::append_log(
        paths,
        "native.models.refresh_failed",
        json!({"query": query, "reason": reason, "served": served}),
    );
    *last = Some(key);
}

// The client refreshes the catalog every few seconds; record only changes in
// the query or slug set, which is what diagnosing list flips needs.
fn log_refresh_if_changed(paths: &AccountPaths, query: &str, models: &[Value]) {
    let slugs: Vec<String> = models
        .iter()
        .filter_map(|m| m["slug"].as_str().map(str::to_string))
        .collect();
    *LAST_FAILURE.lock().unwrap() = None;
    let mut last = LAST_REFRESH.get_or_init(Mutex::default).lock().unwrap();
    if last.as_ref() == Some(&(query.to_string(), slugs.clone())) {
        return;
    }
    crate::runtime::append_log(
        paths,
        "native.models.refreshed",
        json!({"query": query, "count": slugs.len(), "slugs": slugs}),
    );
    *last = Some((query.to_string(), slugs));
}

fn official_headers(
    paths: &AccountPaths,
    settings: &Settings,
    incoming: &HeaderMap,
) -> anyhow::Result<HeaderMap> {
    let mut headers = forward_headers(incoming);
    // The official client deliberately omits OAuth from a custom inference
    // origin. Only the capability-protected local gateway reads the live login;
    // it never renews it, changes it, or forwards it to external API routes.
    if !headers.contains_key(header::AUTHORIZATION) {
        anyhow::ensure!(
            settings.may_use_live_login(),
            "不能向自定义原始端点注入官方登录凭据"
        );
        let credential = AccountVault::new(paths.clone())
            .live_credential()?
            .context("请先登录官方 ChatGPT 账户")?;
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {}", credential.access_token).parse()?,
        );
        headers.insert("chatgpt-account-id", credential.account_id.parse()?);
    }
    Ok(headers)
}

/// Why a native request body could not be decoded. Each case keeps its own
/// status and message: image-heavy histories hit `TooLarge`, which must not be
/// reported as a malformed request.
#[derive(Debug, thiserror::Error)]
pub enum DecodeError {
    #[error("原生模型请求解压后超过 {} MiB，请新开任务或减少历史中的图片", LIMIT / (1024 * 1024))]
    TooLarge,
    #[error("原生模型请求压缩格式不受支持：{0}")]
    Encoding(String),
    #[error("原生模型请求 zstd 解压失败：{0}")]
    Zstd(std::io::Error),
    #[error("原生模型请求 JSON 无效：{0}")]
    Json(serde_json::Error),
}

impl DecodeError {
    pub fn status(&self) -> StatusCode {
        match self {
            Self::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::Encoding(_) => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::Zstd(_) | Self::Json(_) => StatusCode::BAD_REQUEST,
        }
    }
}

pub fn decode(headers: &HeaderMap, bytes: &Bytes) -> Result<Value, DecodeError> {
    let encoding = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("identity");
    let decoded = match encoding {
        "identity" | "" => bytes.to_vec(),
        "zstd" => {
            let decoder =
                zstd::stream::read::Decoder::new(bytes.as_ref()).map_err(DecodeError::Zstd)?;
            let mut decoded = Vec::new();
            decoder
                .take((LIMIT + 1) as u64)
                .read_to_end(&mut decoded)
                .map_err(DecodeError::Zstd)?;
            if decoded.len() > LIMIT {
                return Err(DecodeError::TooLarge);
            }
            decoded
        }
        other => return Err(DecodeError::Encoding(other.to_string())),
    };
    serde_json::from_slice(&decoded).map_err(DecodeError::Json)
}

pub fn forward_headers(headers: &HeaderMap) -> HeaderMap {
    let mut result = headers.clone();
    for name in [
        "host",
        "content-length",
        "connection",
        "upgrade",
        "transfer-encoding",
        "keep-alive",
        "proxy-authorization",
        "proxy-authenticate",
        "te",
        "trailer",
    ] {
        result.remove(name);
    }
    if let Some(connection) = headers
        .get(header::CONNECTION)
        .and_then(|v| v.to_str().ok())
    {
        for name in connection.split(',').map(str::trim) {
            result.remove(name);
        }
    }
    result
}

pub async fn official(
    client: &reqwest::Client,
    paths: &AccountPaths,
    settings: &Settings,
    headers: HeaderMap,
    method: Method,
    tail: &str,
    body: Bytes,
) -> anyhow::Result<Response<Body>> {
    let headers = official_headers(paths, settings, &headers)?;
    let endpoint = format!(
        "{}/{}",
        settings.upstream(&headers).trim_end_matches('/'),
        tail
    );
    let response = client
        .request(method, endpoint)
        .headers(forward_headers(&headers))
        .body(body)
        .send()
        .await?;
    let status = response.status();
    let headers = forward_headers(response.headers());
    let mut result = Response::new(Body::from_stream(response.bytes_stream()));
    *result.status_mut() = status;
    *result.headers_mut() = headers;
    Ok(result)
}

/// A thread's last channel. Older files stored a bare route string; those
/// entries load with `at = 0` and are refreshed on the next turn.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
enum ThreadRoute {
    Timed { route: String, at: u64 },
    Legacy(String),
}

impl ThreadRoute {
    fn route(&self) -> &str {
        match self {
            Self::Timed { route, .. } | Self::Legacy(route) => route,
        }
    }
    fn at(&self) -> u64 {
        match self {
            Self::Timed { at, .. } => *at,
            Self::Legacy(_) => 0,
        }
    }
}

const PARENT_THREAD: &str = "x-codex-parent-thread-id";
const SUBAGENT: &str = "x-openai-subagent";
/// `SubAgentSource::ThreadSpawn` in codex-rs (`spawn_agent` children).
const SPAWNED_CHILD: &str = "collab_spawn";

pub fn native_thread_id(headers: &HeaderMap, body: &Value) -> anyhow::Result<Option<String>> {
    let meta = client_metadata::metadata(headers, body)?;
    // An unidentified request must not overwrite the existing thread route
    // before preflight rejects it. Session ids are not proof of turn identity.
    for key in ["thread_id", "turn_id"] {
        if meta[key]
            .as_str()
            .is_none_or(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Ok(None);
        }
    }
    Ok(meta["thread_id"].as_str().map(str::to_owned))
}

/// Read the last provider route recorded for a conversation without changing
/// the route file. Missing or stale entries deliberately return None.
pub fn route_for_thread(paths: &AccountPaths, thread: &str) -> Option<String> {
    if thread.is_empty() || thread.len() > 256 || thread.chars().any(char::is_control) {
        return None;
    }
    let bytes = fs::read(paths.state_dir.join(THREAD_ROUTES)).ok()?;
    let routes = serde_json::from_slice::<HashMap<String, ThreadRoute>>(&bytes).ok()?;
    let entry = routes.get(thread)?;
    let at = entry.at();
    if at != 0 && crate::accounts::unix_now().saturating_sub(at) > THREAD_ROUTE_TTL_SECS {
        return None;
    }
    Some(entry.route().to_owned())
}

/// Request identity used for routing. The native client also mirrors the
/// subagent headers into `client_metadata`; that copy fills missing headers.
pub fn routing_headers(headers: &HeaderMap, body: &Value) -> HeaderMap {
    let mut result = headers.clone();
    for key in [PARENT_THREAD, SUBAGENT] {
        if result.contains_key(key) {
            continue;
        }
        if let Some(value) = body["client_metadata"][key]
            .as_str()
            .and_then(|v| v.parse().ok())
        {
            result.insert(key, value);
        }
    }
    result
}

pub fn is_spawned_child(headers: &HeaderMap) -> bool {
    headers.get(SUBAGENT).and_then(|v| v.to_str().ok()) == Some(SPAWNED_CHILD)
}

#[cfg(test)]
pub fn remember_route(
    paths: &AccountPaths,
    headers: &HeaderMap,
    model: &str,
    compact: bool,
) -> anyhow::Result<String> {
    remember_route_with(paths, headers, model, compact, &|_| true)
}

// Compaction and the exact internal reviewer may recover a managed parent route.
// The reviewer keeps its own model; ordinary bare models stay official.
// `spawn_agent` children follow their parent's managed channel: the parent
// model names official slugs because that is all it can see, and that choice
// must not silently move the child to the logged-in account. Inside the pool
// the child keeps its requested model when `routable` offers it.
pub fn remember_route_with(
    paths: &AccountPaths,
    headers: &HeaderMap,
    model: &str,
    compact: bool,
    routable: &dyn Fn(&str) -> bool,
) -> anyhow::Result<String> {
    let identity = |key| {
        headers
            .get(key)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty() && v.len() <= 256)
    };
    let reviewer = model == crate::subscription::AUTO_REVIEW_MODEL;
    let keys: &[&str] = if reviewer {
        &["x-codex-parent-thread-id", "thread-id", "session-id"]
    } else {
        &["thread-id", "session-id"]
    };
    let Some(thread) = keys.iter().copied().find_map(|key| identity(key)) else {
        return Ok(model.into());
    };
    let _guard = crate::store::lock(&paths.state_dir.join(".native-routes.lock"))?;
    let file = paths.state_dir.join(THREAD_ROUTES);
    // A damaged association file must not take official traffic down with it;
    // it is moved aside and behaves like a thread with no recorded channel.
    let mut routes: HashMap<String, ThreadRoute> = crate::store::load_or_quarantine(&file);
    if reviewer {
        // Native guardian review has its own thread-id. Its explicit parent
        // header (observed with CLI 0.167) is authoritative; only older requests
        // without it may recover a known thread/session association.
        let candidates: Vec<_> = if headers.contains_key("x-codex-parent-thread-id") {
            identity("x-codex-parent-thread-id").into_iter().collect()
        } else {
            [identity("thread-id"), identity("session-id")]
                .into_iter()
                .flatten()
                .collect()
        };
        for parent in candidates {
            if let Some(entry) = routes.get(parent) {
                return Ok(if is_managed_route(entry.route()) {
                    entry.route().to_string()
                } else {
                    model.into()
                });
            }
        }
        return Ok(model.into());
    }
    if is_spawned_child(headers) && !is_managed_route(model) {
        // The parent's current channel wins; a child whose parent record has
        // expired keeps the managed channel it was given before.
        let inherited = identity(PARENT_THREAD)
            .and_then(|parent| routes.get(parent))
            .or_else(|| routes.get(thread))
            .map(|entry| entry.route().to_string())
            .filter(|route| is_managed_route(route));
        if let Some(parent_route) = inherited {
            let same_model = crate::subscription::route_id(model);
            let route =
                if crate::subscription::is_pool_route(&parent_route) && routable(&same_model) {
                    same_model
                } else {
                    parent_route
                };
            let now = crate::accounts::unix_now();
            let unchanged = routes
                .get(thread)
                .is_some_and(|e| e.route() == route && e.at() + 24 * 60 * 60 > now);
            if !compact && !unchanged {
                routes.insert(
                    thread.into(),
                    ThreadRoute::Timed {
                        route: route.clone(),
                        at: now,
                    },
                );
                prune_thread_routes(&mut routes, now);
                atomic_write(&file, &serde_json::to_vec(&routes)?)?;
            }
            return Ok(route);
        }
    }
    if compact {
        if !is_managed_route(model)
            && let Some(entry) = routes.get(thread).filter(|e| is_managed_route(e.route()))
        {
            return Ok(entry.route().to_string());
        }
        return Ok(model.into());
    }
    let now = crate::accounts::unix_now();
    // Turns repeat the same model; only a channel change or a day-old stamp
    // needs a rewrite, instead of rewriting the whole file on every request.
    let unchanged = routes
        .get(thread)
        .is_some_and(|e| e.route() == model && e.at() + 24 * 60 * 60 > now);
    if !unchanged {
        routes.insert(
            thread.into(),
            ThreadRoute::Timed {
                route: model.into(),
                at: now,
            },
        );
        prune_thread_routes(&mut routes, now);
        atomic_write(&file, &serde_json::to_vec(&routes)?)?;
    }
    Ok(model.into())
}

fn prune_thread_routes(routes: &mut HashMap<String, ThreadRoute>, now: u64) {
    routes.retain(|_, e| e.at() == 0 || e.at() + THREAD_ROUTE_TTL_SECS > now);
    if routes.len() > THREAD_ROUTE_LIMIT {
        let mut stamps: Vec<u64> = routes.values().map(ThreadRoute::at).collect();
        stamps.sort_unstable();
        let cutoff = stamps[routes.len() - THREAD_ROUTE_LIMIT];
        routes.retain(|_, e| e.at() >= cutoff);
    }
}

pub fn failure(status: StatusCode, message: &str) -> Response<Body> {
    crate::http::error(status, "codex_plus_native_gateway", None, message)
}
