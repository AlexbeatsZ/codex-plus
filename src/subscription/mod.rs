//! Ordered, opt-in native Codex credential routing behind the existing broker.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context as _, bail};
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Response, StatusCode};
use base64::Engine as _;
use futures_util::{Stream, StreamExt as _};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::pin::Pin;

use crate::accounts::{AccountCredential, AccountPaths, AccountVault, atomic_write};
use crate::accounts::{CredentialFailure, unix_now};
use crate::providers::CatalogModel;

const NATIVE_BASE: &str = "https://chatgpt.com/backend-api/codex";
use crate::accounts::REFRESH_URL;
const PRELUDE_LIMIT: usize = 1024 * 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const ROUTE_PREFIX: &str = "cp-pool-";
pub const AUTO_REVIEW_MODEL: &str = "codex-auto-review";

mod config;
use config::FallbackTarget;
pub use config::SubscriptionConfig;
mod activation;
mod astra;
mod cache;
mod probe;
mod quota;
mod scheduling;

pub fn is_pool_route(route: &str) -> bool {
    route.starts_with(ROUTE_PREFIX)
}

pub fn route_id(model: &str) -> String {
    format!(
        "{ROUTE_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(model)
    )
}

// Only the Shale endpoint owns this short-lived backoff. A dropped connection
// says nothing about quota and must never cool an account for other clients.
#[derive(Clone, Default)]
pub(crate) struct StudyBackoff {
    recent: Arc<Mutex<HashMap<(String, String), (std::time::Instant, StudyFailure)>>>,
}

#[derive(Clone, Copy)]
enum StudyFailure {
    Network,
    Stream,
}

impl StudyFailure {
    fn response(self) -> Response<Body> {
        let (code, reason) = match self {
            Self::Network => (
                "pool_network_error",
                "订阅 API 上游连接失败，请检查网络或代理",
            ),
            Self::Stream => ("pool_stream_error", "账户池上游在有效输出前中断"),
        };
        error(StatusCode::BAD_GATEWAY, code, reason)
    }
}

impl StudyBackoff {
    fn cooling(&self, id: &str, model: &str) -> Option<StudyFailure> {
        let mut recent = self.recent.lock().unwrap();
        recent.retain(|_, (until, _)| *until > std::time::Instant::now());
        recent
            .get(&(id.to_owned(), model.to_owned()))
            .map(|(_, failure)| *failure)
    }

    fn record(&self, id: &str, model: &str, failure: StudyFailure) {
        self.recent.lock().unwrap().insert(
            (id.to_owned(), model.to_owned()),
            (std::time::Instant::now() + Duration::from_secs(5), failure),
        );
    }
}

#[derive(Clone)]
pub struct SubscriptionApi {
    paths: AccountPaths,
    native_base: String,
    refresh_url: String,
    state: Arc<Mutex<HashMap<(String, String), AccountState>>>,
    rejected: Arc<Mutex<HashMap<String, String>>>,
    quota: Arc<quota::QuotaTracker>,
    config_lock: Arc<Mutex<()>>,
    astra_warnings: Arc<Mutex<Vec<astra::Warning>>>,
    activity: Arc<Mutex<activation::Activity>>,
    foreground: Arc<tokio::sync::Notify>,
    usage_observed: Arc<tokio::sync::Notify>,
    cache: Arc<cache::Cache>,
    affinity: Arc<Mutex<HashMap<String, scheduling::Binding>>>,
    session_load: scheduling::SessionLoad,
}

enum NativeRequest<'a> {
    Discover,
    Pooled(&'a Value, &'a HeaderMap, StreamWait),
    Activate(&'a Value),
    Probe(&'a Value),
    /// The fixed Astra observation probe is explicitly user initiated. It is
    /// allowed to run for any saved account, regardless of pool membership or
    /// model-assignment checkboxes.
    AstraProbe(&'a Value),
}

/// Why an account is skipped for a while. Only `Quota` may be lifted early
/// by a fresh usage read; the others are rate, model or credential limits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CoolReason {
    Quota,
    RateLimit,
    ModelUnavailable,
    Credential,
}

impl CoolReason {
    fn label(self) -> &'static str {
        match self {
            Self::Quota => "额度限制",
            Self::RateLimit => "请求频率限制",
            Self::ModelUnavailable => "该账户不可用此模型",
            Self::Credential => "凭据暂时不可用",
        }
    }
}

impl Serialize for CoolReason {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.label())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountState {
    record_id: String,
    model: String,
    reason: CoolReason,
    retry_at: u64,
    #[serde(skip)]
    observed_at: std::time::Instant,
}

impl SubscriptionApi {
    fn reset_temporary_progress(&self, id: &str) {
        let mut ledger = self.quota.temporary.lock().unwrap();
        ledger.remove(id);
        let _ = self.save_temporary_ledger(&ledger);
    }

    pub fn new(paths: AccountPaths) -> Self {
        let rejected = std::fs::read(paths.state_dir.join("subscription-rejected.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        let temporary =
            crate::store::load_or_quarantine(&paths.state_dir.join("subscription-temporary.json"));
        let priority_exit = crate::store::load_or_quarantine(
            &paths.state_dir.join("subscription-priority-exit.json"),
        );
        let affinity =
            crate::store::load_or_quarantine(&paths.state_dir.join("subscription-affinity.json"));
        Self {
            astra_warnings: Arc::new(Mutex::new(Self::load_astra_warnings(&paths))),
            paths,
            native_base: NATIVE_BASE.into(),
            refresh_url: REFRESH_URL.into(),
            state: Arc::new(Mutex::new(HashMap::new())),
            rejected: Arc::new(Mutex::new(rejected)),
            quota: Arc::new(quota::QuotaTracker::with_ledgers(temporary, priority_exit)),
            config_lock: Arc::default(),
            activity: Arc::default(),
            foreground: Arc::default(),
            usage_observed: Arc::default(),
            cache: Arc::default(),
            affinity: Arc::new(Mutex::new(affinity)),
            session_load: Default::default(),
        }
    }

    pub fn usage_observed(&self) -> Arc<tokio::sync::Notify> {
        self.usage_observed.clone()
    }

    pub fn latest_usage(&self, id: &str) -> Option<crate::accounts::Usage> {
        self.quota.latest_unexpired_usage(id)
    }

    pub fn clear_quota_after_reset(&self, id: &str) {
        self.quota.expire_snapshot(id);
        self.state
            .lock()
            .unwrap()
            .retain(|(record_id, _), state| record_id != id || state.reason != CoolReason::Quota);
        self.foreground.notify_waiters();
        self.usage_observed.notify_waiters();
    }

    // Off-schedule accounts cannot be sent a request just to check a timer.
    // Reconcile their return before choosing candidates, including an empty pool.
    fn scheduled_config(&self) -> anyhow::Result<SubscriptionConfig> {
        let mut config = SubscriptionConfig::load(&self.paths)?;
        if config
            .account_temporary
            .keys()
            .any(|id| !config.account_order.contains(id))
        {
            let _guard = self.config_lock.lock().unwrap();
            config = SubscriptionConfig::load(&self.paths)?;
            for (id, rule) in config.account_temporary.clone() {
                if !config.account_order.contains(&id) {
                    if rule.auto_join {
                        let outside_time = self.check_temporary_time_only(&id, &rule).is_some();
                        let eligible = !outside_time
                            && (!rule.needs_usage()
                                || self.quota.latest_unexpired_usage(&id).is_some_and(|usage| {
                                    self.evaluate_temporary_usage(&id, &usage, &rule)
                                        == quota::ReserveStatus::Ready
                                }));
                        if eligible {
                            let fallback = match rule.fallback.clone() {
                                Some(FallbackTarget::Leave) | None => FallbackTarget::Auto,
                                Some(value) => value,
                            };
                            let _ = config.move_account_to_fallback(&id, &fallback);
                            config.account_temporary.insert(id.clone(), rule);
                            config.write_unchecked(&self.paths)?;
                            self.reset_temporary_progress(&id);
                        }
                    } else if rule.can_return()
                        && let Some(reason) = self.check_temporary_time_only(&id, &rule)
                    {
                        self.retire_temporary_unlocked(&mut config, &id, reason)?;
                    }
                }
            }
        }
        Ok(config)
    }

    pub async fn pool_has_available_account(&self) -> bool {
        let Ok(config) = self.scheduled_config() else {
            return false;
        };
        if !config.enabled || config.account_order.is_empty() {
            return false;
        }
        let mut ids = config
            .account_order
            .iter()
            .filter(|id| config.has_assigned_model(id));
        let mut reads = futures_util::stream::FuturesUnordered::new();
        for id in ids.by_ref().take(3) {
            reads.push(self.available_for_continue(&config, id));
        }
        while let Some(ready) = reads.next().await {
            if ready {
                return true;
            }
            if let Some(id) = ids.next() {
                reads.push(self.available_for_continue(&config, id));
            }
        }
        false
    }

    async fn available_for_continue(&self, config: &SubscriptionConfig, id: &str) -> bool {
        let now = unix_now() as i64;
        if self.is_rejected_current(id) {
            return false;
        }
        let non_quota_cooling = {
            let states = self.state.lock().unwrap();
            states.iter().any(|((record_id, _), state)| {
                record_id == id && state.retry_at > unix_now() && state.reason != CoolReason::Quota
            })
        };
        if non_quota_cooling {
            return false;
        }
        let quota_cooling = {
            let states = self.state.lock().unwrap();
            states.iter().any(|((record_id, _), state)| {
                record_id == id && state.retry_at > unix_now() && state.reason == CoolReason::Quota
            })
        };
        let reserve = config.account_reserves.get(id).filter(|r| r.enabled());
        let cached = match reserve {
            Some(r) => self.quota.cached_entry(id, Some(r), None, None).flatten(),
            None => self.quota.latest_unexpired_usage(id),
        };
        let usage = match cached {
            Some(u) if !quota_cooling => Some(u),
            _ => self.fetch_usage(id).await.ok(),
        };
        let Some(usage) = usage else {
            return false;
        };
        if !crate::automation::is_usage_available(&usage, now) {
            return false;
        }
        let temporary = config.account_temporary.get(id).filter(|t| t.enabled());
        if let Some(temp) = temporary
            && self.check_temporary_time_only(id, temp).is_some()
        {
            return false;
        }
        if reserve.is_some() || temporary.is_some() {
            if self.evaluate_policies(id, &usage, reserve, temporary, None)
                != quota::ReserveStatus::Ready
            {
                return false;
            }
        }
        if let Some(reserve) = reserve {
            return self
                .quota
                .admission(id, reserve)
                .is_ok_and(|exclusive| !exclusive || !self.is_foreground_busy(id));
        }
        true
    }

    pub fn pool_snapshot(&self) -> anyhow::Result<Value> {
        let (config, quota_states) = {
            let _guard = self.config_lock.lock().unwrap();
            let mut config = SubscriptionConfig::load(&self.paths)?;
            let temp_ids: Vec<_> = config.account_temporary.keys().cloned().collect();
            for id in temp_ids {
                if !config.account_order.contains(&id) {
                    let Some(rule) = config.account_temporary.get(&id).cloned() else {
                        continue;
                    };
                    if rule.auto_join {
                        let outside_time = self.check_temporary_time_only(&id, &rule).is_some();
                        let eligible = !outside_time
                            && (!rule.needs_usage()
                                || self.quota.latest_unexpired_usage(&id).is_some_and(|usage| {
                                    self.evaluate_temporary_usage(&id, &usage, &rule)
                                        == quota::ReserveStatus::Ready
                                }));
                        if eligible {
                            let fallback = match rule.fallback.clone() {
                                Some(FallbackTarget::Leave) | None => FallbackTarget::Auto,
                                Some(value) => value,
                            };
                            let _ = config.move_account_to_fallback(&id, &fallback);
                            config.account_temporary.insert(id.clone(), rule);
                            let _ = config.write_unchecked(&self.paths);
                            self.reset_temporary_progress(&id);
                        }
                    }
                    continue;
                }
                let Some(temp) = config
                    .account_temporary
                    .get(&id)
                    .filter(|t| t.enabled())
                    .cloned()
                else {
                    continue;
                };
                if let Some(reason) = self.check_temporary_time_only(&id, &temp) {
                    let _ = self.retire_temporary_unlocked(&mut config, &id, reason);
                    continue;
                }
                if temp.needs_usage()
                    && let Some(usage) = self.quota.latest_unexpired_usage(&id)
                    && let quota::ReserveStatus::Reserved(reason) =
                        self.evaluate_temporary_usage(&id, &usage, &temp)
                {
                    let _ = self.retire_temporary_unlocked(&mut config, &id, reason);
                }
            }
            let priority_exit_ids: Vec<String> = config
                .account_priority
                .iter()
                .filter(|id| {
                    config
                        .account_priority_exit
                        .get(*id)
                        .is_some_and(|e| e.enabled())
                })
                .cloned()
                .collect();
            for id in priority_exit_ids {
                let Some(exit) = config
                    .account_priority_exit
                    .get(&id)
                    .filter(|e| e.enabled())
                    .cloned()
                else {
                    continue;
                };
                if let Some(reason) = self.check_priority_exit_time_only(&id, &exit) {
                    let _ = self.retire_priority_exit_unlocked(&mut config, &id, reason);
                    continue;
                }
                if exit.needs_usage()
                    && let Some(usage) = self.quota.latest_unexpired_usage(&id)
                    && let quota::ReserveStatus::Reserved(reason) =
                        self.evaluate_priority_exit_usage(&id, &usage, &exit)
                {
                    let _ = self.retire_priority_exit_unlocked(&mut config, &id, reason);
                }
            }
            let quota_states = self.quota_states(&config);
            (config, quota_states)
        };
        let states: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .values()
            .filter(|s| s.retry_at > unix_now())
            .cloned()
            .collect();
        let rejected_ids: Vec<_> = self.rejected.lock().unwrap().keys().cloned().collect();
        let blocked: Vec<_> = rejected_ids
            .iter()
            .filter(|id| self.is_rejected_current(id))
            .map(|id| json!({"recordId":id,"blocked":true,"reason":"凭据失效，请重新导入或登录"}))
            .collect();
        Ok(json!({
            "quotaStates": quota_states,
            "schedulingStates": self.scheduling_states(&config),
            "config": config,
            "accountStates": states,
            "blockedAccounts": blocked,
        }))
    }

    pub fn view(&self) -> anyhow::Result<Value> {
        let mut value = self.pool_snapshot()?;
        let accounts = AccountVault::new(self.paths.clone()).list_accounts()?;
        if let Some(map) = value.as_object_mut() {
            map.insert("status".into(), json!("ok"));
            map.insert("accounts".into(), json!(accounts));
        }
        Ok(value)
    }

    pub fn save(&self, mut config: SubscriptionConfig) -> anyhow::Result<Value> {
        if !config.pool_slots.is_empty() {
            config.sync_from_slots();
        }
        config
            .account_priority
            .retain(|id| config.account_order.contains(id));
        config
            .account_priority_exit
            .retain(|id, _| config.account_priority.contains(id));
        config
            .account_temporary
            .retain(|id, rule| config.account_order.contains(id) || rule.can_return());
        if config.enabled {
            let templates = crate::native_gateway::known_templates(&self.paths);
            let unknown: Vec<&str> = config
                .models
                .iter()
                .filter(|m| m.visible)
                .filter(|m| {
                    !crate::native_gateway::subscription_template_ready(&templates, &m.model_id)
                })
                .map(|m| m.model_id.as_str())
                .collect();
            if !unknown.is_empty() {
                bail!(
                    "以下订阅模型缺少官方能力信息：{}。请先点击“读取模型”，codex-plus 不会替它们假设上下文窗口或工具策略。",
                    unknown.join("、")
                );
            }
        }
        {
            let _guard = self.config_lock.lock().unwrap();
            let previous = SubscriptionConfig::load(&self.paths).unwrap_or_default();
            config.save(&self.paths)?;
            self.sync_temporary_on_save(&previous, &config)?;
        }
        self.foreground.notify_waiters();
        self.quota.clear();
        self.view()
    }

    fn is_rejected_current(&self, id: &str) -> bool {
        let revision = AccountVault::new(self.paths.clone())
            .credential_revision(id)
            .ok();
        // Caller must not hold rejected mutex: all credential IO has one lock order.
        self.rejected
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|old| revision.as_ref() == Some(old))
    }

    fn reject(&self, id: &str, revision: String) {
        let mut rejected = self.rejected.lock().unwrap();
        rejected.insert(id.to_string(), revision);
        if let Ok(raw) = serde_json::to_vec(&*rejected) {
            let _ = atomic_write(
                &self.paths.state_dir.join("subscription-rejected.json"),
                &raw,
            );
        }
    }

    fn cool(&self, id: &str, model: &str, reason: CoolReason, retry_at: u64) {
        let retry_at = if reason == CoolReason::Quota {
            retry_at.min(unix_now() + 60)
        } else {
            retry_at
        };
        let mut states = self.state.lock().unwrap();
        states.retain(|_, s| s.retry_at > unix_now());
        if states.len() >= 2048 {
            states.clear();
        }
        states.insert(
            (id.to_string(), model.to_string()),
            AccountState {
                record_id: id.into(),
                model: model.into(),
                reason,
                retry_at,
                observed_at: std::time::Instant::now(),
            },
        );
        if reason == CoolReason::Quota {
            self.usage_observed.notify_waiters();
        }
    }

    fn cooling(&self, id: &str, model: &str) -> bool {
        let states = self.state.lock().unwrap();
        [model, "*"].iter().any(|key| {
            states
                .get(&(id.into(), (*key).into()))
                .is_some_and(|s| s.retry_at > unix_now())
        })
    }

    fn credential_failed(&self, id: &str, error: &anyhow::Error) {
        if let Some(CredentialFailure::Rejected(revision)) =
            error.downcast_ref::<CredentialFailure>()
        {
            // Record exactly the failed generation, even if an import just replaced it.
            self.reject(id, revision.clone());
        } else {
            self.cool(id, "*", CoolReason::Credential, unix_now() + 60);
        }
    }

    // Discovery and inference share one bounded authentication/renewal policy.
    async fn authenticated_request(
        &self,
        id: &str,
        client: &reqwest::Client,
        endpoint: &str,
        purpose: NativeRequest<'_>,
    ) -> anyhow::Result<Option<reqwest::Response>> {
        let (body, headers) = match purpose {
            NativeRequest::Discover => (None, None),
            NativeRequest::Pooled(body, headers, _) => (Some(body), Some(headers)),
            NativeRequest::Activate(body)
            | NativeRequest::Probe(body)
            | NativeRequest::AstraProbe(body) => (Some(body), None),
        };
        let vault = AccountVault::new(self.paths.clone());
        let mut credential = match vault.credential(id, client, &self.refresh_url, None).await {
            Ok(c) => c,
            Err(error) => {
                self.credential_failed(id, &error);
                return Ok(None);
            }
        };
        for attempt in 0..2 {
            // Credentials may have been refreshed asynchronously, including after a 401.
            if let Some(body) = body {
                let current = SubscriptionConfig::load(&self.paths)?;
                let model = body["model"].as_str().context("缺少模型")?;
                let allowed = match purpose {
                    NativeRequest::Probe(_) => current.allows_model(id, model),
                    NativeRequest::AstraProbe(_) => true,
                    NativeRequest::Activate(_) => {
                        current.auto_activate && current.routes_to(id, model)
                    }
                    NativeRequest::Pooled(..) => current.routes_to(id, model),
                    NativeRequest::Discover => unreachable!(),
                };
                if !allowed {
                    return Ok(None);
                }
            }
            let mut request = native_request(client, &credential, endpoint, body.is_some());
            if let Some(body) = body {
                request = request.json(body);
            }
            if let Some(headers) = headers {
                // Codex uses hyphenated HTTP headers for prompt-cache affinity.
                // Underscored names are JSON metadata fields, not these headers.
                for name in ["session-id", "thread-id", cache::TURN_STATE] {
                    if let Some(value) = headers.get(name) {
                        request = request.header(name, value);
                    }
                }
            }
            let wait = match purpose {
                NativeRequest::Pooled(_, _, wait) => wait,
                NativeRequest::Discover => StreamWait::Timed(Duration::from_secs(25)),
                _ => StreamWait::Timed(IDLE_TIMEOUT),
            };
            let response = wait
                .run(request.send())
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| anyhow::anyhow!("订阅 API 上游连接失败，请检查网络或代理"))?;
            if response.status() != StatusCode::UNAUTHORIZED {
                return Ok(Some(response));
            }
            if attempt == 1 {
                self.reject(id, credential.revision);
                return Ok(None);
            }
            match vault
                .credential(
                    id,
                    client,
                    &self.refresh_url,
                    Some(&credential.access_token),
                )
                .await
            {
                Ok(c) => credential = c,
                Err(error) => {
                    self.credential_failed(id, &error);
                    return Ok(None);
                }
            }
        }
        unreachable!("authentication is bounded to two attempts")
    }

    pub async fn discover(&self, draft: SubscriptionConfig) -> anyhow::Result<Value> {
        let client = draft.client()?;
        if draft.account_order.is_empty() {
            bail!("请先选择参与账户池的账户");
        }
        // Discovery and inference use the same native credential contract.
        for id in &draft.account_order {
            if self.is_rejected_current(id) || self.cooling(id, "*") {
                continue;
            }
            let Some(response) = self
                .authenticated_request(
                    id,
                    &client,
                    &format!(
                        "{}/models?client_version={}",
                        self.native_base,
                        crate::native_gateway::native_client_version()
                    ),
                    NativeRequest::Discover,
                )
                .await?
            else {
                continue;
            };
            if !response.status().is_success() {
                bail!("账户池模型接口返回 HTTP {}", response.status().as_u16());
            }
            let value: Value = tokio::time::timeout(Duration::from_secs(25), response.json())
                .await
                .context("订阅 API 模型目录读取超时")?
                .context("订阅 API 模型目录无效")?;
            crate::native_gateway::archive_official(&self.paths, &value)?;
            let models: Vec<String> = value["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| m["visibility"].as_str() != Some("hide"))
                .filter_map(|m| m["slug"].as_str().or_else(|| m["id"].as_str()))
                .map(str::to_string)
                .collect();
            if models.is_empty() {
                bail!("该账户没有可用模型");
            }
            let previous = if draft.models.is_empty() {
                None
            } else {
                Some(draft.models.as_slice())
            };
            let mut models = crate::providers::rediscover_settings(previous, models);
            config::apply_model_defaults(&mut models);
            return Ok(json!({"status":"ok", "models":models}));
        }
        bail!("参与账户均缺少有效凭据，请重新登录或导入最新 auth.json")
    }

    pub async fn responses(
        &self,
        headers: HeaderMap,
        body: Value,
        compact: bool,
    ) -> Response<Body> {
        if compact {
            return error(
                StatusCode::BAD_REQUEST,
                "pool_compaction_v2_required",
                "账户池使用原生 Responses v2 压缩，请使用 codex-plus 账户池 provider",
            );
        }
        self.responses_with_backoff(headers, body, None).await
    }

    pub(crate) async fn responses_with_backoff(
        &self,
        headers: HeaderMap,
        mut body: Value,
        study: Option<&StudyBackoff>,
    ) -> Response<Body> {
        let config = match self.scheduled_config() {
            Ok(c) => c,
            Err(_) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "pool_config_invalid",
                    "账户池配置无效",
                );
            }
        };
        let wait = StreamWait::for_request(study.is_some());
        let route = body["model"].as_str().unwrap_or("");
        let model = if route == AUTO_REVIEW_MODEL {
            if !config.enabled
                || config.account_order.is_empty()
                || !config.models.iter().any(|model| model.visible)
            {
                return error(
                    StatusCode::NOT_FOUND,
                    "pool_review_unavailable",
                    "原生自动审批需要已启用且有参与账户的 ChatGPT 订阅账户池；请启用账户池或在官方界面选择人工审批",
                );
            }
            AUTO_REVIEW_MODEL.to_owned()
        } else {
            let Some(model) = config
                .models
                .iter()
                .find(|m| m.visible && (route_id(&m.model_id) == route || m.model_id == route))
                .map(|m| m.model_id.clone())
                .filter(|_| config.enabled)
            else {
                return error(
                    StatusCode::NOT_FOUND,
                    "pool_disabled",
                    "账户池已关闭或模型不再可用",
                );
            };
            model
        };
        // Stateful response references are account-bound and cannot safely fail over.
        if body
            .get("previous_response_id")
            .is_some_and(|v| !v.is_null())
            || body.get("conversation").is_some_and(|v| !v.is_null())
        {
            return error(
                StatusCode::BAD_REQUEST,
                "pool_stateful_request",
                "账户池需要完整 input，不支持跨账户服务端会话引用",
            );
        }
        if body["input"]
            .as_array()
            .is_some_and(|items| items.iter().any(|i| i["type"] == "item_reference"))
        {
            return error(
                StatusCode::BAD_REQUEST,
                "pool_stateful_request",
                "账户池不支持跨账户 item 引用",
            );
        }
        body["model"] = json!(model);
        body["store"] = json!(false);
        if body.get("instructions").is_none() {
            body["instructions"] = json!("");
        }
        let stream_requested = body["stream"] == true;
        if !stream_requested {
            return error(
                StatusCode::BAD_REQUEST,
                "pool_stream_required",
                "Codex 账户池需要 stream=true",
            );
        }
        // Wait before acquiring any quota reservation. A sibling may have consumed
        // the remaining allowance or the user may have edited the pool meanwhile.
        let mut request = cache::Request::new(self, &headers, &body);
        request.stagger(&self.cache, &body).await;
        let config = if request.wait_ms.is_some() {
            match SubscriptionConfig::load(&self.paths) {
                Ok(current)
                    if current.enabled
                        && current
                            .models
                            .iter()
                            .any(|m| m.visible && m.model_id == model) =>
                {
                    current
                }
                _ => {
                    return error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "pool_disabled",
                        "账户池或所选模型已停用",
                    );
                }
            }
        } else {
            config
        };
        let client = match config.client() {
            Ok(c) => c,
            Err(_) => {
                return error(
                    StatusCode::BAD_GATEWAY,
                    "pool_proxy_invalid",
                    "账户池网络配置无效",
                );
            }
        };
        if !config
            .account_order
            .iter()
            .any(|id| config.allows_model(id, &model))
        {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "pool_model_unassigned",
                "没有参与调度的账户可用此模型，请在账户管理中分配模型",
            );
        }
        let endpoint = format!("{}/responses", self.native_base);
        let mut astra_mismatch = None;
        let mut tried = 0;
        let mut busy = false;
        let mut last_failure = None;
        let mut retried_transport = false;
        let quota_deadline = tokio::time::Instant::now() + Duration::from_secs(25);
        let (mut scheduled, mut reserved, mut unknown) =
            self.scheduled_accounts(&config, &model, &client).await;
        // Scheduling may complete an exit policy. Do not reuse that stale policy.
        let config = match SubscriptionConfig::load(&self.paths) {
            Ok(config) if config.enabled => config,
            _ => {
                return error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "pool_disabled",
                    "账户池已停用或配置不可用",
                );
            }
        };
        let mut quota_budget =
            quota_deadline.saturating_duration_since(tokio::time::Instant::now());
        while let Some(claim) = scheduled.claim(self, &request) {
            let id = &claim.account;
            if !config.routes_to(id, &model)
                || self.cooling(id, &model)
                || self.is_rejected_current(id)
            {
                continue;
            }
            if let Some(failure) = study.and_then(|backoff| backoff.cooling(id, &model)) {
                last_failure.get_or_insert(failure);
                continue;
            }
            let reserve = config.account_reserves.get(id).filter(|r| r.enabled());
            let temporary = config.account_temporary.get(id).filter(|t| t.enabled());
            let priority_exit = config
                .account_priority
                .contains(id)
                .then(|| config.account_priority_exit.get(id).filter(|e| e.enabled()))
                .flatten();
            if reserve.is_some() || temporary.is_some() || priority_exit.is_some() {
                let started = tokio::time::Instant::now();
                let status = self
                    .check_policies(
                        id,
                        reserve,
                        temporary,
                        priority_exit,
                        &client,
                        started + quota_budget,
                    )
                    .await;
                quota_budget = quota_budget.saturating_sub(started.elapsed());
                match status {
                    quota::ReserveStatus::Ready => {}
                    quota::ReserveStatus::Reserved(_) => {
                        reserved += 1;
                        continue;
                    }
                    quota::ReserveStatus::Unknown => {
                        unknown += 1;
                        continue;
                    }
                }
            }
            let Ok(current) = SubscriptionConfig::load(&self.paths) else {
                continue;
            };
            if !current.routes_to(id, &model)
                || current.account_reserves.get(id) != config.account_reserves.get(id)
                || current.account_temporary.get(id) != config.account_temporary.get(id)
            {
                continue;
            }
            let activity = match self.try_begin_foreground(id, reserve) {
                Ok(Some(guard)) => guard,
                Ok(None) => {
                    busy = true;
                    crate::runtime::append_log(
                        &self.paths,
                        "subscription.reserve.busy",
                        json!({"account": id.get(..10)}),
                    );
                    continue;
                }
                Err(quota::ReserveStatus::Reserved(_)) => {
                    reserved += 1;
                    continue;
                }
                Err(_) => {
                    unknown += 1;
                    continue;
                }
            };
            tried += 1;
            let upstream_headers = request.headers(&self.cache, id, &headers);
            let response = match self
                .authenticated_request(
                    id,
                    &client,
                    &endpoint,
                    NativeRequest::Pooled(&body, &upstream_headers, wait),
                )
                .await
            {
                Ok(Some(response)) => response,
                Ok(None) => continue,
                Err(_) => {
                    let failure = StudyFailure::Network;
                    if let Some(backoff) = study {
                        backoff.record(id, &model, failure);
                        if !retried_transport {
                            retried_transport = true;
                            last_failure = Some(failure);
                            continue;
                        }
                    }
                    return failure.response();
                }
            };
            let status = response.status();
            let turn_state = response.headers().get(cache::TURN_STATE).cloned();
            self.observe_headers_and_temporary(id, response.headers());
            let retry_after = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok());
            if !status.is_success() {
                let bytes = match read_bounded(response, 16 * 1024 * 1024).await {
                    Ok(b) => b,
                    Err(_) => {
                        return error(
                            StatusCode::BAD_GATEWAY,
                            "pool_invalid_response",
                            "账户池响应读取失败",
                        );
                    }
                };
                let value = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
                if let Some((reason, until)) = recoverable(&value, retry_after) {
                    self.cool(id, &model, reason, until);
                    continue;
                }
                return error(
                    status,
                    "pool_upstream_rejected",
                    &format!(
                        "账户池上游拒绝请求（HTTP {}），请检查模型、权限或请求格式",
                        status.as_u16()
                    ),
                );
            }
            match prepare_stream(response, model == astra::MODEL, wait).await {
                Ok(Prepared::AstraMismatch(p, updates)) => {
                    for update in updates {
                        self.observe_event_and_temporary(id, Some(update));
                    }
                    if !self.astra_anomaly(id, p, false, &request) {
                        return error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "pool_astra_save_failed",
                            "Astra top_p 异常，无法保存退池设置，请检查账户池配置",
                        );
                    }
                    astra_mismatch = Some(p);
                    continue;
                }
                Ok(Prepared::Retry(value)) => {
                    if let Some((reason, until)) = recoverable(&value, retry_after) {
                        self.cool(id, &model, reason, until);
                        continue;
                    }
                    return error(
                        StatusCode::BAD_GATEWAY,
                        "pool_upstream_failed",
                        "账户池上游在输出前返回错误",
                    );
                }
                Ok(Prepared::Stream {
                    prefix,
                    mut tail,
                    mut guard,
                }) => {
                    if let Some(p) = guard.anomaly.take() {
                        self.astra_anomaly(id, p, true, &request);
                    }
                    // Local Shale diagnostics only. Never expose account identifiers or the
                    // upstream sticky token, and never add these fields to upstream requests.
                    let binding = self.bind_session(request.key.as_deref(), id);
                    let trace = study.map(|_| {
                        let replayed = upstream_headers.contains_key(cache::TURN_STATE);
                        let sample = uuid::Uuid::new_v4().simple().to_string();
                        crate::runtime::append_log(
                            &self.paths,
                            "subscription.shale.route",
                            json!({"sample":sample, "binding":binding, "turnStateSent":replayed}),
                        );
                        (sample, binding, replayed)
                    });
                    for update in guard.quota_updates.drain(..) {
                        self.observe_event_and_temporary(id, Some(update));
                    }
                    if let Some(value) = &guard.failure
                        && let Some((reason, until)) = recoverable(value, retry_after)
                    {
                        self.cool(id, &model, reason, until);
                    }
                    request.accepted(self, id, turn_state, &body);
                    let child_sample = request.child_sample;
                    let router = self.clone();
                    let record = HeaderValue::from_str(id);
                    let record_id = id.clone();
                    let model = model.clone();
                    let stream_sample = trace.as_ref().map(|(sample, _, _)| sample.clone());
                    let stream = async_stream::stream! {
                        let _activity = activity;
                        let _claim = claim;
                        if let Some(sample) = child_sample { guard.log_cache_usage(&router.paths, sample); }
                        yield Ok::<Bytes, std::io::Error>(Bytes::from(prefix));
                        let mut reason = "eof";
                        while !guard.terminal {
                            match wait.run(tail.next()).await {
                                Ok(Some(Ok(bytes))) => {
                                    guard.push(&bytes);
                                    if let Some(p) = guard.anomaly.take() {
                                        router.astra_anomaly(&record_id, p, true, &request);
                                    }
                                    if let Some(sample) = child_sample { guard.log_cache_usage(&router.paths, sample); }
                                    for update in guard.quota_updates.drain(..) { router.observe_event_and_temporary(&record_id, Some(update)); }
                                    if let Some(value) = &guard.failure {
                                        if let Some((reason, until)) = recoverable(value, retry_after) { router.cool(&record_id,&model,reason,until); }
                                    }
                                    yield Ok(bytes);
                                }
                                Ok(None) => break,
                                Ok(Some(Err(_))) => { reason = "transport"; break; }
                                Err(_) => { reason = "idle_timeout"; break; }
                            }
                        }
                        let padding = guard.finish(reason == "eof");
                        if let Some(p) = guard.anomaly.take() {
                            router.astra_anomaly(&record_id, p, true, &request);
                        }
                        if !padding.is_empty() {
                            yield Ok(Bytes::from_static(padding));
                        }
                        if !guard.terminal {
                            let mut details = json!({"reason":reason});
                            if let Some(sample) = &stream_sample { details["sample"] = json!(sample); }
                            crate::runtime::append_log(&router.paths, "subscription.stream.interrupted", details);
                            // Never delimit a pending JSON line on transport failure.
                            if guard.buffer.is_empty() {
                                yield Ok(Bytes::from_static(b"\n"));
                            }
                            yield Ok(Bytes::from("event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"upstream_stream_error\",\"message\":\"账户池上游流中断；已输出内容不会自动重放\"}}}\n\n"));
                        }
                    };
                    let mut response = crate::http::response(
                        StatusCode::OK,
                        "text/event-stream",
                        Body::from_stream(stream),
                    );
                    if let Some((sample, binding, replayed)) = trace {
                        let value = format!("{sample}.{binding}.{}", u8::from(replayed));
                        if let Ok(header) = HeaderValue::from_str(&value) {
                            response.headers_mut().insert("x-shale-route", header);
                        }
                    }
                    if let Ok(record) = record {
                        response
                            .headers_mut()
                            .insert("x-codex-plus-account-record", record);
                    }
                    return response;
                }
                Err(_) => {
                    let failure = StudyFailure::Stream;
                    if let Some(backoff) = study {
                        backoff.record(id, &model, failure);
                        if !retried_transport {
                            retried_transport = true;
                            last_failure = Some(failure);
                            continue;
                        }
                    }
                    return failure.response();
                }
            }
        }
        if let Some(p) = astra_mismatch {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "pool_astra_top_p",
                &format!("GPT-6.3 Astra 返回 top_p {p}，已移出异常账户，暂无其他可用账户"),
            );
        }
        if let Some(failure) = last_failure {
            return failure.response();
        }
        if busy {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "subscription_reserve_busy",
                "设置了保留额度的账户仍有请求进行中，请等待本次用量核对后重试",
            );
        }
        if unknown > 0 {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "subscription_quota_unknown",
                "参与账户的保留额度暂无法确认，其余账户已达保留阈值或不可用；请检查网络并稍后重试",
            );
        }
        if reserved > 0 {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "subscription_reserve_reached",
                "参与账户已达到保留或临时使用额度，暂不可用；请等待额度重置、调整设置或选择其他账户",
            );
        }
        let message = if tried == 0 {
            "账户池暂时没有可用账户，请查看额度和冷却状态"
        } else {
            "账户池参与账户均不可用，请查看额度或更新登录凭据"
        };
        error(
            StatusCode::TOO_MANY_REQUESTS,
            "subscription_exhausted",
            message,
        )
    }
}

mod transport;
use transport::*;

#[cfg(test)]
mod tests;
