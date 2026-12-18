//! Card-bound automatic rate-limit reset credit consumption and auto-continue coordination.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Notify;

use crate::accounts::{AccountPaths, AccountVault, Usage, UsageWindow, atomic_write, unix_now};
use crate::subscription::SubscriptionApi;

pub const FORCE_BEFORE_EXPIRY_SECS: i64 = 5 * 60;
const EXPIRY_GRACE_SECS: i64 = 60;
const RETRY_THROTTLE_SECS: i64 = 60;
const TRANSPORT_RETRY_SECS: i64 = 30;
const ACTIVE_POLL_INTERVAL_SECS: u64 = 60;
const OFFICIAL_READY_CACHE_SECS: u64 = 25;
const MAX_RECENT_EVENTS: usize = 30;
const MAX_AUTO_CONTINUE_THREADS: usize = 512;
const THREAD_FAILURE_TTL_SECS: i64 = 7 * 24 * 60 * 60;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResetCreditRule {
    pub record_id: String,
    pub credit_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub on_short_exhausted: bool,
    #[serde(default)]
    pub on_long_exhausted: bool,
    pub redeem_request_id: String,
    #[serde(default)]
    pub uncertain: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_attempt_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<String>,
    pub updated_at: i64,
}

impl ResetCreditRule {
    pub fn key(&self) -> String {
        rule_key(&self.record_id, &self.credit_id)
    }

    pub fn enabled(&self) -> bool {
        self.on_short_exhausted || self.on_long_exhausted
    }
}

pub fn rule_key(record_id: &str, credit_id: &str) -> String {
    format!("{record_id}:{credit_id}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerReason {
    BeforeExpiry,
    ShortExhausted,
    LongExhausted,
}

impl TriggerReason {
    pub fn code(self) -> &'static str {
        match self {
            Self::BeforeExpiry => "before_expiry",
            Self::ShortExhausted => "short_exhausted",
            Self::LongExhausted => "long_exhausted",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::BeforeExpiry => "重置卡到期前 5 分钟强制使用",
            Self::ShortExhausted => "5 小时额度耗尽",
            Self::LongExhausted => "周额度耗尽",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResetCreditEvent {
    pub record_id: String,
    pub credit_id: String,
    pub status: String,
    pub reason: String,
    pub message: String,
    pub at: i64,
    pub automatic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct AutoContinueEntry {
    #[serde(default)]
    resume_since: i64,
    #[serde(default)]
    claimed_turn: Option<String>,
    enabled: bool,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadQuotaFailure {
    pub channel: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
}

#[derive(Default)]
struct AutomationState {
    rules: HashMap<String, ResetCreditRule>,
    in_flight: HashSet<String>,
    recent_events: Vec<ResetCreditEvent>,
    reset_credit_version: u64,
    last_reset_event: Option<ResetCreditEvent>,
    auto_continue: HashMap<String, AutoContinueEntry>,
    thread_failures: HashMap<String, ThreadQuotaFailure>,
    official_ready_cache: Option<(Instant, u64, bool)>,
}

pub struct Automation {
    paths: AccountPaths,
    state: Mutex<AutomationState>,
    wake: Notify,
}

impl Automation {
    pub fn new(paths: AccountPaths) -> Arc<Self> {
        let mut rules: HashMap<String, ResetCreditRule> =
            crate::store::load_or_quarantine(&paths.state_dir.join("reset-credit-rules.json"));
        rules.retain(|_, rule| rule.enabled());
        let mut auto_continue: HashMap<String, AutoContinueEntry> =
            crate::store::load_or_quarantine(&paths.state_dir.join("auto-continue.json"));
        // Upgrading must not submit an unattended prompt for a pre-upgrade task.
        if auto_continue.values().any(|entry| entry.resume_since == 0) {
            for entry in auto_continue.values_mut().filter(|v| v.resume_since == 0) {
                entry.resume_since = unix_now() as i64;
            }
            if crate::store::save(&paths.state_dir.join("auto-continue.json"), &auto_continue)
                .is_err()
            {
                crate::runtime::append_log(&paths, "continue.migration_unavailable", json!({}));
            }
        }
        Arc::new(Self {
            paths,
            state: Mutex::new(AutomationState {
                rules,
                auto_continue,
                ..Default::default()
            }),
            wake: Notify::new(),
        })
    }

    pub fn wake(&self) {
        self.wake.notify_waiters();
    }

    pub fn list_rules(&self) -> Value {
        let guard = self.state.lock().unwrap();
        let mut rules: Vec<ResetCreditRule> = guard.rules.values().cloned().collect();
        rules.sort_by(|a, b| {
            a.expires_at
                .unwrap_or(i64::MAX)
                .cmp(&b.expires_at.unwrap_or(i64::MAX))
                .then_with(|| a.credit_id.cmp(&b.credit_id))
        });
        json!({
            "status": "ok",
            "rules": rules,
            "recentEvents": guard.recent_events,
            "resetCreditVersion": guard.reset_credit_version,
        })
    }

    pub fn set_rule(
        &self,
        record_id: String,
        credit_id: String,
        expires_at: Option<i64>,
        on_short_exhausted: bool,
        on_long_exhausted: bool,
    ) -> anyhow::Result<Value> {
        let key = rule_key(&record_id, &credit_id);
        let now = unix_now() as i64;
        let saved_rule = {
            let mut guard = self.state.lock().unwrap();
            let result = if !on_short_exhausted && !on_long_exhausted {
                guard.rules.remove(&key);
                None
            } else {
                let existing = guard.rules.get(&key);
                let redeem_request_id = existing
                    .map(|r| r.redeem_request_id.clone())
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let uncertain = existing.is_some_and(|r| r.uncertain);
                let expires_at = expires_at.or_else(|| existing.and_then(|r| r.expires_at));
                let rule = ResetCreditRule {
                    record_id: record_id.clone(),
                    credit_id: credit_id.clone(),
                    expires_at,
                    on_short_exhausted,
                    on_long_exhausted,
                    redeem_request_id,
                    uncertain,
                    last_attempt_at: None,
                    last_message: None,
                    updated_at: now,
                };
                guard.rules.insert(key, rule.clone());
                Some(rule)
            };
            self.persist_rules_locked(&guard.rules)?;
            result
        };
        crate::runtime::append_log(
            &self.paths,
            "accounts.reset_credit.rule_updated",
            json!({
                "recordId": record_id,
                "creditId": credit_id,
                "enabled": saved_rule.is_some(),
                "onShortExhausted": on_short_exhausted,
                "onLongExhausted": on_long_exhausted,
                "expiresAt": expires_at,
            }),
        );
        self.wake();
        let mut response = self.list_rules();
        response["rule"] = serde_json::to_value(saved_rule)?;
        Ok(response)
    }

    pub fn on_manual_reset_consumed(
        &self,
        record_id: &str,
        credit_id: Option<&str>,
        outcome: &Value,
        subscription: &SubscriptionApi,
    ) {
        let code = outcome.get("code").and_then(Value::as_str).unwrap_or("");
        if code != "reset" && code != "already_redeemed" {
            return;
        }
        let resolved_credit_id = outcome
            .pointer("/credit/id")
            .and_then(Value::as_str)
            .or(credit_id)
            .unwrap_or("");
        let now = unix_now() as i64;
        {
            let mut guard = self.state.lock().unwrap();
            let removed = if !resolved_credit_id.is_empty() {
                guard
                    .rules
                    .remove(&rule_key(record_id, resolved_credit_id))
                    .is_some()
            } else {
                false
            };
            if removed {
                let _ = self.persist_rules_locked(&guard.rules);
            }
            if code == "reset" {
                guard.reset_credit_version += 1;
                guard.official_ready_cache = None;
                let event = ResetCreditEvent {
                    record_id: record_id.to_string(),
                    credit_id: resolved_credit_id.to_string(),
                    status: "reset".into(),
                    reason: "manual".into(),
                    message: "已手动使用重置卡".into(),
                    at: now,
                    automatic: false,
                };
                guard.last_reset_event = Some(event.clone());
                push_recent_event(&mut guard.recent_events, event);
            }
        }
        if code == "reset" {
            subscription.clear_quota_after_reset(record_id);
        }
        self.wake();
    }

    pub fn get_auto_continue(&self) -> Value {
        let guard = self.state.lock().unwrap();
        let threads: HashMap<&String, bool> = guard
            .auto_continue
            .iter()
            .filter(|(_, entry)| entry.enabled)
            .map(|(id, _)| (id, true))
            .collect();
        let resume_since: HashMap<_, _> = guard
            .auto_continue
            .iter()
            .map(|(k, v)| (k, v.resume_since))
            .collect();
        let claimed: HashMap<_, _> = guard
            .auto_continue
            .iter()
            .filter_map(|(k, v)| v.claimed_turn.as_ref().map(|turn| (k, turn)))
            .collect();
        json!({"status":"ok","threads":threads,"resumeSince":resume_since,"claimed":claimed})
    }

    // Reserve before submitting. A lost reply must not cause a second send after reload.
    pub fn claim_continue(&self, thread: &str, turn: &str) -> anyhow::Result<Value> {
        anyhow::ensure!(
            !turn.is_empty() && turn.len() <= 128 && !turn.chars().any(char::is_control),
            "无效回合"
        );
        let mut guard = self.state.lock().unwrap();
        let mut next = guard.auto_continue.clone();
        let Some(entry) = next.get_mut(thread).filter(|e| e.enabled) else {
            return Ok(json!({"status":"ok","claimed":false}));
        };
        if entry.claimed_turn.as_deref() == Some(turn) {
            return Ok(json!({"status":"ok","claimed":false}));
        }
        entry.claimed_turn = Some(turn.to_owned());
        self.persist_auto_continue_locked(&next)?;
        guard.auto_continue = next;
        crate::runtime::append_log(&self.paths, "continue.reserved", json!({}));
        Ok(json!({"status":"ok","claimed":true}))
    }

    pub fn set_auto_continue(&self, thread_id: String, enabled: bool) -> anyhow::Result<Value> {
        let now = unix_now() as i64;
        {
            let mut guard = self.state.lock().unwrap();
            if enabled {
                let previous = guard
                    .auto_continue
                    .get(&thread_id)
                    .and_then(|e| e.claimed_turn.clone());
                guard.auto_continue.insert(
                    thread_id.clone(),
                    AutoContinueEntry {
                        resume_since: now,
                        claimed_turn: previous,
                        enabled: true,
                        updated_at: now,
                    },
                );
            } else {
                guard.auto_continue.remove(&thread_id);
            }
            if guard.auto_continue.len() > MAX_AUTO_CONTINUE_THREADS {
                let mut keys: Vec<(String, i64)> = guard
                    .auto_continue
                    .iter()
                    .map(|(k, v)| (k.clone(), v.updated_at))
                    .collect();
                keys.sort_by_key(|(_, ts)| *ts);
                let excess = keys.len().saturating_sub(MAX_AUTO_CONTINUE_THREADS);
                for (key, _) in keys.into_iter().take(excess) {
                    guard.auto_continue.remove(&key);
                }
            }
            self.persist_auto_continue_locked(&guard.auto_continue)?;
        }
        Ok(json!({"status": "ok", "threadId": thread_id, "enabled": enabled}))
    }

    pub fn record_thread_quota_exhausted(
        &self,
        thread_id: &str,
        channel: &str,
        retry_at: Option<i64>,
    ) {
        if thread_id.trim().is_empty() {
            return;
        }
        let now = unix_now() as i64;
        {
            let mut guard = self.state.lock().unwrap();
            guard
                .thread_failures
                .retain(|_, entry| now - entry.at < THREAD_FAILURE_TTL_SECS);
            if guard.thread_failures.len() >= 512 {
                guard.thread_failures.clear();
            }
            guard.thread_failures.insert(
                thread_id.to_string(),
                ThreadQuotaFailure {
                    channel: channel.to_string(),
                    at: now,
                    retry_at,
                },
            );
            if channel == "official" {
                guard.official_ready_cache = None;
            }
        }
        self.wake();
    }

    pub fn clear_thread_quota_failure(&self, thread_id: &str) {
        if thread_id.trim().is_empty() {
            return;
        }
        self.state.lock().unwrap().thread_failures.remove(thread_id);
    }

    pub async fn status(
        &self,
        subscription: &SubscriptionApi,
        check_official: bool,
        check_pool: bool,
    ) -> Value {
        let now = unix_now() as i64;
        let (version, last_reset_event, thread_failures, cached_official) = {
            let mut guard = self.state.lock().unwrap();
            guard
                .thread_failures
                .retain(|_, entry| now - entry.at < THREAD_FAILURE_TTL_SECS);
            let cached = guard.official_ready_cache.and_then(|(at, ver, ready)| {
                (ver == guard.reset_credit_version
                    && at.elapsed() < Duration::from_secs(OFFICIAL_READY_CACHE_SECS))
                .then_some(ready)
            });
            (
                guard.reset_credit_version,
                guard.last_reset_event.clone(),
                guard.thread_failures.clone(),
                cached,
            )
        };

        // Keep both checks inside the renderer bridge's 30s deadline. A timeout
        // means unknown and never authorizes a send.
        let official = async {
            if !check_official {
                return None;
            }
            if let Some(ready) = cached_official {
                return Some(ready);
            }
            let checked = self.check_official_ready(subscription).await;
            if let Some(ready) = checked {
                let mut guard = self.state.lock().unwrap();
                if guard.reset_credit_version == version {
                    guard.official_ready_cache = Some((Instant::now(), version, ready));
                }
            }
            checked
        };
        let pool = async {
            if check_pool {
                Some(subscription.pool_has_available_account().await)
            } else {
                None
            }
        };
        let budget = Duration::from_secs(25);
        let (official_ready, pool_ready) = tokio::join!(
            tokio::time::timeout(budget, official),
            tokio::time::timeout(budget, pool)
        );
        let official_ready = official_ready.ok().flatten();
        let pool_ready = pool_ready.ok().flatten();
        // Paginated thread/read replies sometimes omit model. Return only the
        // channel of enabled threads, never account identities or prompt data.
        let mut channels = HashMap::new();
        if let Ok(bytes) = std::fs::read(self.paths.state_dir.join("native-thread-routes.json"))
            && let Ok(routes) = serde_json::from_slice::<Value>(&bytes)
        {
            let guard = self.state.lock().unwrap();
            for (id, entry) in &guard.auto_continue {
                if !entry.enabled {
                    continue;
                }
                let key = &routes[id.as_str()];
                if let Some(route) = key["route"].as_str().or_else(|| key.as_str()) {
                    let ch = if crate::subscription::is_pool_route(route) {
                        "subscription"
                    } else if route.starts_with("cp-") {
                        "external"
                    } else {
                        "official"
                    };
                    channels.insert(id.clone(), ch);
                }
            }
        }

        json!({
            "status": "ok",
            "now": now,
            "resetCreditVersion": version,
            "lastResetEvent": last_reset_event,
            "officialReady": official_ready,
            "poolReady": pool_ready,
            "threadFailures": thread_failures, "channels":channels,
        })
    }

    async fn check_official_ready(&self, subscription: &SubscriptionApi) -> Option<bool> {
        let paths = self.paths.clone();
        let active_id = tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .list_accounts()
                .ok()
                .and_then(|list| list.into_iter().find(|a| a.active).map(|a| a.record_id))
        })
        .await
        .ok()??;
        let usage = subscription.fetch_usage(&active_id).await.ok()?;
        Some(is_usage_available(&usage, unix_now() as i64))
    }

    pub async fn run_scheduler(self: Arc<Self>, subscription: SubscriptionApi) {
        let usage_observed = subscription.usage_observed();
        loop {
            let next_sleep = self.process_rules_once(&subscription).await;
            match next_sleep {
                None => {
                    tokio::select! {
                        _ = self.wake.notified() => {}
                        _ = usage_observed.notified() => {}
                    }
                }
                Some(delay) => {
                    tokio::select! {
                        _ = self.wake.notified() => {}
                        _ = usage_observed.notified() => {}
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }

    /// Evaluates all enabled reset-credit rules once and returns the suggested sleep duration
    /// until the next check (`None` if no active rules remain).
    pub async fn process_rules_once(&self, subscription: &SubscriptionApi) -> Option<Duration> {
        let now = unix_now() as i64;
        let rules: Vec<ResetCreditRule> = {
            let guard = self.state.lock().unwrap();
            guard
                .rules
                .values()
                .filter(|r| r.enabled())
                .cloned()
                .collect()
        };
        if rules.is_empty() {
            return None;
        }

        // First, drop expired cards (> expires_at + grace).
        let mut active_rules = Vec::with_capacity(rules.len());
        for rule in rules {
            if let Some(exp) = rule.expires_at
                && now > exp + EXPIRY_GRACE_SECS
            {
                self.cancel_rule_with_event(
                    &rule,
                    "expired",
                    "expired",
                    "重置卡已到期，自动使用已取消".into(),
                );
                continue;
            }
            active_rules.push(rule);
        }
        if active_rules.is_empty() {
            return None;
        }

        // Group usage fetches by record_id so multiple cards on the same account only query once per tick.
        let mut usage_by_record: HashMap<String, Option<Usage>> = HashMap::new();
        for rule in &active_rules {
            let key = rule.key();
            if self.is_throttled(rule, now) {
                continue;
            }
            // Fast path: before-expiry forced trigger does NOT need to wait on /wham/usage!
            let trigger = if let Some(reason) = evaluate_trigger(rule, None, now) {
                Some(reason)
            } else {
                let usage = if let Some(cached) = usage_by_record.get(&rule.record_id) {
                    cached.clone()
                } else {
                    let fetched = match subscription.latest_usage(&rule.record_id) {
                        Some(u) => Some(u),
                        None => subscription.fetch_usage(&rule.record_id).await.ok(),
                    };
                    usage_by_record.insert(rule.record_id.clone(), fetched.clone());
                    fetched
                };
                evaluate_trigger(rule, usage.as_ref(), now)
            };

            let Some(reason) = trigger else {
                continue;
            };
            if !self.try_mark_in_flight(&key) {
                continue;
            }
            let outcome = self.execute_rule(rule, reason, subscription).await;
            self.clear_in_flight(&key);
            let _ = outcome;
        }

        // Compute optimal next wake time from remaining active rules.
        let now_after = unix_now() as i64;
        let guard = self.state.lock().unwrap();
        if guard.rules.is_empty() {
            return None;
        }
        let mut min_wait = ACTIVE_POLL_INTERVAL_SECS;
        for rule in guard.rules.values() {
            if let Some(exp) = rule.expires_at {
                let force_at = exp - FORCE_BEFORE_EXPIRY_SECS;
                if force_at > now_after {
                    let secs = (force_at - now_after) as u64;
                    min_wait = min_wait.min(secs.max(1));
                } else if now_after <= exp + EXPIRY_GRACE_SECS {
                    // Inside final 5-minute window: wake promptly for retry/expiry.
                    min_wait = min_wait.min(15);
                }
            }
        }
        Some(Duration::from_secs(min_wait.max(1)))
    }

    fn is_throttled(&self, rule: &ResetCreditRule, now: i64) -> bool {
        let Some(last) = rule.last_attempt_at else {
            return false;
        };
        let throttle = if rule.uncertain {
            TRANSPORT_RETRY_SECS
        } else {
            RETRY_THROTTLE_SECS
        };
        now - last < throttle
    }

    fn try_mark_in_flight(&self, key: &str) -> bool {
        self.state.lock().unwrap().in_flight.insert(key.to_string())
    }

    fn clear_in_flight(&self, key: &str) {
        self.state.lock().unwrap().in_flight.remove(key);
    }

    async fn execute_rule(
        &self,
        rule: &ResetCreditRule,
        reason: TriggerReason,
        subscription: &SubscriptionApi,
    ) -> anyhow::Result<()> {
        // Re-check rule still exists before consuming.
        let current = {
            let guard = self.state.lock().unwrap();
            guard.rules.get(&rule.key()).cloned()
        };
        let Some(current) = current else {
            return Ok(());
        };
        let vault = AccountVault::new(self.paths.clone());
        let result = vault
            .consume_reset_credit(
                &current.record_id,
                Some(&current.credit_id),
                &current.redeem_request_id,
            )
            .await;
        let now = unix_now() as i64;
        match result {
            Ok(outcome) => {
                let code = outcome.get("code").and_then(Value::as_str).unwrap_or("");
                if code == "reset" || (current.uncertain && code == "already_redeemed") {
                    let msg = format!("已自动使用重置卡（{}），自动规则已取消", reason.label());
                    self.complete_rule_reset(&current, reason, msg);
                    subscription.clear_quota_after_reset(&current.record_id);
                    let _ = subscription.fetch_usage(&current.record_id).await;
                    crate::runtime::append_log(
                        &self.paths,
                        "accounts.reset_credit.auto_consumed",
                        json!({
                            "recordId": current.record_id,
                            "creditId": current.credit_id,
                            "redeemRequestId": current.redeem_request_id,
                            "trigger": reason.code(),
                            "code": code,
                        }),
                    );
                } else if code == "already_redeemed" || code == "no_credit" {
                    let msg = if code == "already_redeemed" {
                        "该重置卡已被使用，自动规则已取消".to_string()
                    } else {
                        "该重置卡不可用，自动规则已取消".to_string()
                    };
                    self.cancel_rule_with_event(&current, code, reason.code(), msg);
                    crate::runtime::append_log(
                        &self.paths,
                        "accounts.reset_credit.auto_cancelled",
                        json!({
                            "recordId": current.record_id,
                            "creditId": current.credit_id,
                            "trigger": reason.code(),
                            "code": code,
                        }),
                    );
                } else {
                    let msg = if code == "nothing_to_reset" {
                        "当前额度尚未满足官方重置条件，稍后继续监测".to_string()
                    } else {
                        format!("自动重置未完成（{code}），稍后重试")
                    };
                    self.defer_rule(&current.key(), now, false, msg);
                    crate::runtime::append_log(
                        &self.paths,
                        "accounts.reset_credit.auto_deferred",
                        json!({
                            "recordId": current.record_id,
                            "creditId": current.credit_id,
                            "trigger": reason.code(),
                            "code": code,
                        }),
                    );
                }
            }
            Err(error) => {
                let msg = format!("自动使用重置卡请求失败，将使用同一请求 ID 重试：{error}");
                self.defer_rule(&current.key(), now, true, msg);
                crate::runtime::append_log(
                    &self.paths,
                    "accounts.reset_credit.auto_retry_pending",
                    json!({
                        "recordId": current.record_id,
                        "creditId": current.credit_id,
                        "redeemRequestId": current.redeem_request_id,
                        "trigger": reason.code(),
                        "message": error.to_string(),
                    }),
                );
            }
        }
        Ok(())
    }

    fn complete_rule_reset(&self, rule: &ResetCreditRule, reason: TriggerReason, message: String) {
        let now = unix_now() as i64;
        let mut guard = self.state.lock().unwrap();
        guard.rules.remove(&rule.key());
        let _ = self.persist_rules_locked(&guard.rules);
        guard.reset_credit_version += 1;
        guard.official_ready_cache = None;
        let event = ResetCreditEvent {
            record_id: rule.record_id.clone(),
            credit_id: rule.credit_id.clone(),
            status: "reset".into(),
            reason: reason.code().into(),
            message,
            at: now,
            automatic: true,
        };
        guard.last_reset_event = Some(event.clone());
        push_recent_event(&mut guard.recent_events, event);
    }

    fn cancel_rule_with_event(
        &self,
        rule: &ResetCreditRule,
        status: &str,
        reason: &str,
        message: String,
    ) {
        let now = unix_now() as i64;
        let mut guard = self.state.lock().unwrap();
        guard.rules.remove(&rule.key());
        let _ = self.persist_rules_locked(&guard.rules);
        let event = ResetCreditEvent {
            record_id: rule.record_id.clone(),
            credit_id: rule.credit_id.clone(),
            status: status.into(),
            reason: reason.into(),
            message,
            at: now,
            automatic: true,
        };
        push_recent_event(&mut guard.recent_events, event);
    }

    fn defer_rule(&self, key: &str, now: i64, mark_uncertain: bool, message: String) {
        let mut guard = self.state.lock().unwrap();
        if let Some(entry) = guard.rules.get_mut(key) {
            entry.last_attempt_at = Some(now);
            if mark_uncertain {
                entry.uncertain = true;
            }
            entry.last_message = Some(message);
            let _ = self.persist_rules_locked(&guard.rules);
        }
    }

    fn persist_rules_locked(&self, rules: &HashMap<String, ResetCreditRule>) -> anyhow::Result<()> {
        let path = self.paths.state_dir.join("reset-credit-rules.json");
        atomic_write(&path, &serde_json::to_vec_pretty(rules)?)?;
        Ok(())
    }

    fn persist_auto_continue_locked(
        &self,
        entries: &HashMap<String, AutoContinueEntry>,
    ) -> anyhow::Result<()> {
        let path = self.paths.state_dir.join("auto-continue.json");
        atomic_write(&path, &serde_json::to_vec_pretty(entries)?)?;
        Ok(())
    }
}

fn push_recent_event(events: &mut Vec<ResetCreditEvent>, event: ResetCreditEvent) {
    events.insert(0, event);
    if events.len() > MAX_RECENT_EVENTS {
        events.truncate(MAX_RECENT_EVENTS);
    }
}

pub fn evaluate_trigger(
    rule: &ResetCreditRule,
    usage: Option<&Usage>,
    now: i64,
) -> Option<TriggerReason> {
    if !rule.enabled() {
        return None;
    }
    if let Some(exp) = rule.expires_at
        && now >= exp - FORCE_BEFORE_EXPIRY_SECS
        && now <= exp + EXPIRY_GRACE_SECS
    {
        return Some(TriggerReason::BeforeExpiry);
    }
    let usage = usage?;
    if rule.on_long_exhausted && is_long_exhausted(usage, now) {
        return Some(TriggerReason::LongExhausted);
    }
    if rule.on_short_exhausted && is_short_exhausted(usage, now) {
        return Some(TriggerReason::ShortExhausted);
    }
    None
}

fn active_windows<'a>(usage: &'a Usage, now: i64) -> Vec<&'a UsageWindow> {
    usage
        .rate_limit
        .iter()
        .flat_map(|rate| [rate.primary_window.as_ref(), rate.secondary_window.as_ref()])
        .flatten()
        .filter(|w| w.reset_at.is_none_or(|reset| reset > now))
        .collect()
}

fn window_exhausted(window: &UsageWindow, global_blocked: bool) -> bool {
    let Some(used) = window.used_percent else {
        return false;
    };
    if !used.is_finite() {
        return false;
    }
    used >= 100.0 || (global_blocked && used >= 99.5)
}

pub fn is_short_exhausted(usage: &Usage, now: i64) -> bool {
    let Some(rate) = usage.rate_limit.as_ref() else {
        return false;
    };
    let global_blocked = rate.allowed == Some(false) || rate.limit_reached == Some(true);
    active_windows(usage, now)
        .into_iter()
        .filter(|w| matches!(w.limit_window_seconds, Some(1..=86400)))
        .any(|w| window_exhausted(w, global_blocked))
}

pub fn is_long_exhausted(usage: &Usage, now: i64) -> bool {
    let Some(rate) = usage.rate_limit.as_ref() else {
        return false;
    };
    let global_blocked = rate.allowed == Some(false) || rate.limit_reached == Some(true);
    active_windows(usage, now)
        .into_iter()
        .filter(|w| matches!(w.limit_window_seconds, Some(86401..)))
        .any(|w| window_exhausted(w, global_blocked))
}

pub fn is_usage_available(usage: &Usage, now: i64) -> bool {
    let Some(rate) = usage.rate_limit.as_ref() else {
        return false;
    };
    if rate.allowed == Some(false) || rate.limit_reached == Some(true) {
        return false;
    }
    let windows = active_windows(usage, now);
    if windows.is_empty() {
        return rate.allowed == Some(true);
    }
    windows.iter().all(|w| {
        w.used_percent
            .is_none_or(|used| used.is_finite() && used < 100.0)
    })
}

/// Parses an ISO-8601/RFC3339 timestamp string or unix timestamp (seconds or milliseconds) into unix seconds.
pub fn parse_timestamp_seconds(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(if n > 10_000_000_000 { n / 1000 } else { n });
    }
    if let Some(n) = value.as_f64().filter(|n| n.is_finite()) {
        let i = n as i64;
        return Some(if i > 10_000_000_000 { i / 1000 } else { i });
    }
    let text = value.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(n) = text.parse::<i64>() {
        return Some(if n > 10_000_000_000 { n / 1000 } else { n });
    }
    parse_rfc3339_seconds(text)
}

fn parse_rfc3339_seconds(s: &str) -> Option<i64> {
    // Expected format: YYYY-MM-DD[T| ]HH:MM:SS(.frac)?(Z|+HH:MM|-HH:MM)
    let bytes = s.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    if !matches!(bytes.get(10), Some(b'T' | b't' | b' ')) {
        return None;
    }
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    if bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
        return None;
    }
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = s.get(19..)?;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        rest = &after_dot[digits..];
    }
    let offset_secs: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else if let Some(sign) = rest
        .as_bytes()
        .first()
        .copied()
        .filter(|&b| b == b'+' || b == b'-')
    {
        let tz = &rest[1..];
        let (th, tm): (i64, i64) = if let Some((h, m)) = tz.split_once(':') {
            (h.parse().ok()?, m.parse().ok()?)
        } else if tz.len() == 4 {
            (tz[0..2].parse().ok()?, tz[2..4].parse().ok()?)
        } else {
            return None;
        };
        if !(0..=23).contains(&th) || !(0..=59).contains(&tm) {
            return None;
        }
        let mag = th * 3600 + tm * 60;
        if sign == b'+' { mag } else { -mag }
    } else {
        return None;
    };
    let days = days_from_civil(year, month as i64, day as i64);
    Some(days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs)
}

/// Howard Hinnant's algorithm converting proleptic Gregorian calendar date to days since 1970-01-01.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{AccountVault, RateLimit};
    use base64::Engine as _;
    use tempfile::TempDir;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn fake_jwt(account_id: &str, user_id: &str) -> String {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"alg":"none","typ":"JWT"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            json!({
                "email": format!("{user_id}@example.test"),
                "exp": unix_now() + 3600,
                "https://api.openai.com/auth": {
                    "chatgpt_account_id": account_id,
                    "chatgpt_account_user_id": user_id,
                    "chatgpt_plan_type": "plus"
                }
            })
            .to_string(),
        );
        format!("{header}.{payload}.sig")
    }

    fn test_paths(server: &MockServer) -> (TempDir, AccountPaths) {
        let dir = TempDir::new().unwrap();
        let codex_home = dir.path().join("codex");
        let state_dir = dir.path().join("state");
        std::fs::create_dir_all(&codex_home).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        let paths = AccountPaths {
            codex_home,
            state_dir,
            usage_endpoint: format!("{}/backend-api/wham/usage", server.uri()),
        };
        (dir, paths)
    }

    fn usage_with(short_used: f64, long_used: f64, allowed: bool, now: i64) -> Usage {
        Usage {
            plan_type: Some("plus".into()),
            rate_limit: Some(RateLimit {
                allowed: Some(allowed),
                limit_reached: Some(!allowed),
                primary_window: Some(UsageWindow {
                    used_percent: Some(short_used),
                    limit_window_seconds: Some(18_000),
                    reset_after_seconds: Some(3600),
                    reset_at: Some(now + 3600),
                }),
                secondary_window: Some(UsageWindow {
                    used_percent: Some(long_used),
                    limit_window_seconds: Some(604_800),
                    reset_after_seconds: Some(86_400),
                    reset_at: Some(now + 86_400),
                }),
            }),
            credits: None,
            show_unified_usage_in_settings: None,
            rate_limit_reset_credits: None,
        }
    }

    #[test]
    fn parses_rfc3339_and_numeric_timestamps() {
        assert_eq!(
            parse_timestamp_seconds(&json!("1970-01-01T00:00:00Z")),
            Some(0)
        );
        assert_eq!(
            parse_timestamp_seconds(&json!("2026-12-12T04:00:00+08:00")),
            parse_timestamp_seconds(&json!("2026-12-11T20:00:00Z"))
        );
        assert_eq!(
            parse_timestamp_seconds(&json!("2026-12-12T04:00:00.123456Z")),
            parse_timestamp_seconds(&json!("2026-12-12T04:00:00Z"))
        );
        assert_eq!(
            parse_timestamp_seconds(&json!(1_797_094_051_000_i64)),
            Some(1_797_094_051)
        );
        assert_eq!(
            parse_timestamp_seconds(&json!(1_797_094_051_i64)),
            Some(1_797_094_051)
        );
    }

    #[test]
    fn separates_short_and_long_exhaustion_and_guarantees_five_min_before_expiry() {
        let now = 2_000_000_000_i64;
        let base_rule = ResetCreditRule {
            record_id: "r".into(),
            credit_id: "card-1".into(),
            expires_at: Some(now + 3600),
            on_short_exhausted: false,
            on_long_exhausted: true,
            redeem_request_id: "00000000-0000-4000-8000-000000000001".into(),
            uncertain: false,
            last_attempt_at: None,
            last_message: None,
            updated_at: now,
        };
        // 5h is 100%, weekly is only 45% -> long-only rule must NOT trigger!
        let short_only_exhausted = usage_with(100.0, 45.0, false, now);
        assert_eq!(
            evaluate_trigger(&base_rule, Some(&short_only_exhausted), now),
            None
        );
        // Weekly is 100%, 5h is 40% -> long-only rule triggers!
        let long_only_exhausted = usage_with(40.0, 100.0, false, now);
        assert_eq!(
            evaluate_trigger(&base_rule, Some(&long_only_exhausted), now),
            Some(TriggerReason::LongExhausted)
        );
        // Short-only rule does NOT trigger on weekly exhaustion, DOES trigger on 5h exhaustion.
        let short_rule = ResetCreditRule {
            on_short_exhausted: true,
            on_long_exhausted: false,
            ..base_rule.clone()
        };
        assert_eq!(
            evaluate_trigger(&short_rule, Some(&long_only_exhausted), now),
            None
        );
        assert_eq!(
            evaluate_trigger(&short_rule, Some(&short_only_exhausted), now),
            Some(TriggerReason::ShortExhausted)
        );
        // 5 minutes before expiry: triggers BeforeExpiry EVEN WHEN quota is still plentiful (10% / 10%)!
        let plentiful = usage_with(10.0, 10.0, true, now);
        assert_eq!(
            evaluate_trigger(&base_rule, Some(&plentiful), now + 3600 - 301),
            None
        );
        assert_eq!(
            evaluate_trigger(&base_rule, Some(&plentiful), now + 3600 - 300),
            Some(TriggerReason::BeforeExpiry)
        );
        // Even without usage data at all, BeforeExpiry still fires!
        assert_eq!(
            evaluate_trigger(&base_rule, None, now + 3600 - 120),
            Some(TriggerReason::BeforeExpiry)
        );
    }

    #[tokio::test]
    async fn auto_consumes_bound_card_once_and_auto_cancels() {
        let server = MockServer::start().await;
        let (_dir, paths) = test_paths(&server);
        let vault = AccountVault::new(paths.clone());
        let auth = json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "id_token": fake_jwt("acct-1", "user-1"),
                "access_token": fake_jwt("acct-1", "user-1"),
                "refresh_token": "rt-1",
                "account_id": "acct-1"
            }
        });
        let account = vault.import_auth(auth.to_string().as_bytes()).unwrap();
        let now = unix_now() as i64;

        Mock::given(method("GET"))
            .and(path("/backend-api/wham/usage"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "plan_type": "plus",
                "rate_limit": {
                    "allowed": false,
                    "limit_reached": true,
                    "primary_window": {"used_percent": 100, "limit_window_seconds": 18000, "reset_at": now + 3600},
                    "secondary_window": {"used_percent": 30, "limit_window_seconds": 604800, "reset_at": now + 86400}
                }
            })))
            .mount(&server)
            .await;

        Mock::given(method("POST"))
            .and(path("/backend-api/wham/rate-limit-reset-credits/consume"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": "reset",
                "credit": {"id": "card-expiring-tonight"}
            })))
            .expect(1)
            .mount(&server)
            .await;

        let sub = SubscriptionApi::new(paths.clone());
        let automation = Automation::new(paths.clone());
        automation
            .set_rule(
                account.record_id.clone(),
                "card-expiring-tonight".into(),
                Some(now + 7200),
                true,
                false,
            )
            .unwrap();
        // Another card on the same account without rules must remain untouched.
        assert_eq!(
            automation.list_rules()["rules"].as_array().unwrap().len(),
            1
        );

        let next = automation.process_rules_once(&sub).await;
        assert_eq!(
            next, None,
            "one-shot rule must auto-cancel after successful reset"
        );
        assert_eq!(
            automation.list_rules()["rules"].as_array().unwrap().len(),
            0
        );
        assert_eq!(automation.list_rules()["resetCreditVersion"], 1);
        let events = automation.list_rules()["recentEvents"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(events[0]["creditId"], "card-expiring-tonight");
        assert_eq!(events[0]["status"], "reset");
        assert_eq!(events[0]["reason"], "short_exhausted");
    }

    #[tokio::test]
    async fn transport_failure_preserves_redeem_request_id_and_recovers_on_already_redeemed() {
        let server = MockServer::start().await;
        let (_dir, paths) = test_paths(&server);
        let vault = AccountVault::new(paths.clone());
        let auth = json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "id_token": fake_jwt("acct-2", "user-2"),
                "access_token": fake_jwt("acct-2", "user-2"),
                "refresh_token": "rt-2",
                "account_id": "acct-2"
            }
        });
        let account = vault.import_auth(auth.to_string().as_bytes()).unwrap();
        let now = unix_now() as i64;

        Mock::given(method("POST"))
            .and(path("/backend-api/wham/rate-limit-reset-credits/consume"))
            .respond_with(ResponseTemplate::new(502))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/backend-api/wham/rate-limit-reset-credits/consume"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": "already_redeemed"
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/backend-api/wham/usage"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "plan_type": "plus",
                "rate_limit": {"allowed": true, "limit_reached": false}
            })))
            .mount(&server)
            .await;

        let sub = SubscriptionApi::new(paths.clone());
        let automation = Automation::new(paths.clone());
        // Expiring in 2 minutes -> forced before-expiry trigger!
        let saved = automation
            .set_rule(
                account.record_id.clone(),
                "card-retry".into(),
                Some(now + 120),
                false,
                true,
            )
            .unwrap();
        let first_id = saved["rule"]["redeemRequestId"]
            .as_str()
            .unwrap()
            .to_string();

        // First tick hits 502 -> stays active, marked uncertain, keeps exact same redeemRequestId.
        let _ = automation.process_rules_once(&sub).await;
        {
            let mut guard = automation.state.lock().unwrap();
            let rule = guard.rules.values_mut().next().unwrap();
            assert!(rule.uncertain);
            assert_eq!(rule.redeem_request_id, first_id);
            // Backdate last_attempt_at so retry runs immediately in test.
            rule.last_attempt_at = Some(now - 120);
        }
        // Second tick gets `already_redeemed` while uncertain -> treated as success & auto-cancelled!
        let next = automation.process_rules_once(&sub).await;
        assert_eq!(next, None);
        assert_eq!(automation.list_rules()["resetCreditVersion"], 1);
    }
}

#[cfg(test)]
#[test]
fn resume_claim_survives_restart_and_never_replays_a_legacy_failure() {
    let temp = tempfile::tempdir().unwrap();
    let paths = AccountPaths {
        codex_home: temp.path().join("home"),
        state_dir: temp.path().to_owned(),
        usage_endpoint: String::new(),
    };
    crate::store::save(
        &paths.state_dir.join("auto-continue.json"),
        &json!({"t":{"enabled":true,"updatedAt":5}}),
    )
    .unwrap();
    let a = Automation::new(paths.clone());
    let since = a.get_auto_continue()["resumeSince"]["t"].as_i64().unwrap();
    assert!(since > 5);
    assert_eq!(a.claim_continue("t", "old").unwrap()["claimed"], true);
    drop(a);
    let b = Automation::new(paths);
    assert_eq!(b.get_auto_continue()["resumeSince"]["t"], since);
    assert_eq!(b.claim_continue("t", "old").unwrap()["claimed"], false);
    assert_eq!(b.claim_continue("t", "new").unwrap()["claimed"], true);
    b.set_auto_continue("t".into(), false).unwrap();
    assert_eq!(b.claim_continue("t", "other").unwrap()["claimed"], false);
}
