//! Availability, explicit priority, session affinity, then active conversations and weekly scheduling.
use super::*;
use crate::accounts::Usage;
use quota::{ReserveStatus, remaining, windows};

const AFFINITY_LIMIT: usize = 4096;
const AFFINITY_TTL: u64 = 30 * 86400;

// Long-term affinity keeps a returning conversation on its account. Only recent
// conversations and open requests contribute to load for new assignments.
const ACTIVE_WINDOW: u64 = 10 * 60;
type InFlight = HashMap<(String, String), usize>;
pub(super) type SessionLoad = Arc<Mutex<InFlight>>;

pub(super) struct Claim {
    pub account: String,
    key: String,
    load: SessionLoad,
}

impl Drop for Claim {
    fn drop(&mut self) {
        let mut pending = self.load.lock().unwrap();
        let pair = (
            std::mem::take(&mut self.account),
            std::mem::take(&mut self.key),
        );
        if let std::collections::hash_map::Entry::Occupied(mut entry) = pending.entry(pair) {
            *entry.get_mut() -= 1;
            if *entry.get() == 0 {
                entry.remove();
            }
        }
    }
}

struct Candidate {
    id: String,
    score: Option<f64>,
    index: usize,
    slot: usize,
}

pub(super) struct Schedule {
    candidates: Vec<Candidate>,
    force_priority: bool,
}

impl Schedule {
    // Rank and reserve under one short lock. Every fallback takes a fresh snapshot;
    // no lock is held during quota checks, network I/O or response streaming.
    pub fn claim(&mut self, api: &SubscriptionApi, request: &cache::Request) -> Option<Claim> {
        if self.candidates.is_empty() {
            return None;
        }
        let mut pending = api.session_load.lock().unwrap();
        let loads = api.active_sessions(&pending);
        let key = request.key.clone().unwrap_or_default();
        let bound = api
            .bound_account(request.key.as_deref())
            .or_else(|| {
                pending
                    .keys()
                    .find(|(_, k)| !key.is_empty() && *k == key)
                    .map(|(id, _)| id.clone())
            })
            .or_else(|| request.parent_account(api));
        let rank = |c: &Candidate| {
            let unbound = usize::from(bound.as_ref() != Some(&c.id));
            let load = loads.get(&c.id).copied().unwrap_or(0);
            if self.force_priority {
                (c.slot, unbound, load)
            } else {
                (unbound, c.slot, load)
            }
        };
        let (index, _) = self
            .candidates
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| {
                rank(a)
                    .cmp(&rank(b))
                    .then_with(|| {
                        b.score
                            .partial_cmp(&a.score)
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .then_with(|| a.index.cmp(&b.index))
            })?;
        let account = self.candidates.swap_remove(index).id;
        *pending.entry((account.clone(), key.clone())).or_default() += 1;
        Some(Claim {
            account,
            key,
            load: api.session_load.clone(),
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Binding {
    record_id: String,
    touched_at: u64,
}

pub(super) fn session_key(headers: &HeaderMap) -> Option<String> {
    ["thread-id", "session-id"].into_iter().find_map(|name| {
        let value = headers.get(name)?.to_str().ok()?.trim();
        (!value.is_empty() && value.len() <= 512).then(|| format!("{name}:{value}"))
    })
}

pub(super) fn available(usage: &Usage) -> bool {
    usage
        .rate_limit
        .as_ref()
        .is_some_and(|rate| rate.allowed != Some(false) && rate.limit_reached != Some(true))
        && windows(usage).next().is_some()
        && windows(usage).all(|window| {
            window.limit_window_seconds.is_some_and(|s| s > 0)
                && window.reset_at.is_some_and(|r| r > unix_now() as i64)
                && remaining(window).is_some_and(|r| r > 0.0)
        })
}

/// Percent of a weekly allowance per day. Short-window percentages never rank accounts.
pub(super) fn weekly_score(usage: &Usage) -> Option<f64> {
    let window = windows(usage)
        .find(|w| w.limit_window_seconds == Some(604800))
        .or_else(|| windows(usage).find(|w| w.limit_window_seconds.is_some_and(|s| s > 86400)))?;
    let seconds = window.reset_at?.checked_sub(unix_now() as i64)?;
    (seconds > 0)
        .then(|| remaining(window).map(|r| r * 86400.0 / seconds as f64))
        .flatten()
}

impl SubscriptionApi {
    fn active_sessions(&self, pending: &InFlight) -> HashMap<String, usize> {
        let now = unix_now();
        let bindings = self.affinity.lock().unwrap();
        let mut counts = HashMap::new();
        let recent = |b: &Binding| now.saturating_sub(b.touched_at) < ACTIVE_WINDOW;
        for b in bindings.values().filter(|b| recent(b)) {
            *counts.entry(b.record_id.clone()).or_default() += 1;
        }
        for ((id, key), requests) in pending {
            if !bindings
                .get(key)
                .is_some_and(|b| b.record_id == *id && recent(b))
            {
                *counts.entry(id.clone()).or_default() +=
                    if key.is_empty() { *requests } else { 1 };
            }
        }
        counts
    }

    // An in-flight thread takes precedence over its last saved binding. Include
    // tool gaps only when the desktop still reports the thread as active.
    pub(crate) fn active_task_counts(
        &self,
        threads: &Value,
        busy: &HashSet<String>,
    ) -> HashMap<String, usize> {
        let mut counts = HashMap::new();
        let mut seen = HashSet::new();
        {
            let pending = self.session_load.lock().unwrap();
            for ((account, key), requests) in pending.iter() {
                if !busy.contains(account) {
                    continue;
                }
                *counts.entry(account.clone()).or_default() +=
                    if key.is_empty() { *requests } else { 1 };
                if let Some(id) = key.strip_prefix("thread-id:") {
                    seen.insert(id.to_owned());
                }
            }
        }
        for account in busy {
            counts.entry(account.clone()).or_insert(1);
        }
        let Some(ids) = threads.as_array() else {
            return counts;
        };
        let bindings = self.affinity.lock().unwrap();
        let now = unix_now();
        for id in ids.iter().take(50).filter_map(Value::as_str) {
            if id.is_empty() || id.len() > 512 || !seen.insert(id.to_owned()) {
                continue;
            }
            if let Some(binding) = bindings.get(&format!("thread-id:{id}"))
                && now.saturating_sub(binding.touched_at) < 3600
            {
                *counts.entry(binding.record_id.clone()).or_default() += 1;
            }
        }
        counts
    }

    pub(super) fn bound_account(&self, key: Option<&str>) -> Option<String> {
        self.affinity
            .lock()
            .unwrap()
            .get(key?)
            .filter(|b| unix_now().saturating_sub(b.touched_at) < AFFINITY_TTL)
            .map(|b| b.record_id.clone())
    }

    pub(crate) fn account_for_thread(&self, thread_id: &str) -> Option<String> {
        if thread_id.is_empty() || thread_id.len() > 256 || thread_id.chars().any(char::is_control)
        {
            return None;
        }
        let key = format!("thread-id:{thread_id}");
        self.bound_account(Some(&key))
    }

    pub(super) fn bind_session(&self, key: Option<&str>, id: &str) -> &'static str {
        let Some(key) = key else { return "new" };
        let now = unix_now();
        let mut bindings = self.affinity.lock().unwrap();
        bindings.retain(|_, b| now.saturating_sub(b.touched_at) < AFFINITY_TTL);
        // Determine the transition under the same lock as the write. Other
        // requests for this page can finish concurrently.
        let binding = match bindings.get(key) {
            None => "new",
            Some(previous) if previous.record_id == id => "same",
            Some(_) => "changed",
        };
        if let Some(previous) = bindings.get(key).filter(|b| b.record_id != id) {
            crate::runtime::append_log(
                &self.paths,
                "subscription.affinity.changed",
                json!({"from":previous.record_id.get(..10),"to":id.get(..10)}),
            );
        }
        bindings.insert(
            key.into(),
            Binding {
                record_id: id.into(),
                touched_at: now,
            },
        );
        if bindings.len() > AFFINITY_LIMIT
            && let Some(oldest) = bindings
                .iter()
                .min_by_key(|(_, b)| b.touched_at)
                .map(|(k, _)| k.clone())
        {
            bindings.remove(&oldest);
        }
        if let Err(error) = crate::store::save(
            &self.paths.state_dir.join("subscription-affinity.json"),
            &*bindings,
        ) {
            crate::runtime::append_log(
                &self.paths,
                "subscription.affinity.save_failed",
                json!({"error":error.to_string()}),
            );
        }
        binding
    }

    pub(super) fn scheduling_states(&self, config: &SubscriptionConfig) -> Vec<Value> {
        let loads = self.active_sessions(&self.session_load.lock().unwrap());
        let slots = config.effective_slots();
        let mut slot_meta: HashMap<String, (usize, Option<String>)> = HashMap::new();
        for (slot_idx, slot) in slots.iter().enumerate() {
            match slot {
                config::PoolSlot::Account { record_id } => {
                    slot_meta.insert(record_id.clone(), (slot_idx, None));
                }
                config::PoolSlot::Group { id, members, .. } => {
                    for member in members {
                        slot_meta.insert(member.clone(), (slot_idx, Some(id.clone())));
                    }
                }
            }
        }
        config
            .account_order
            .iter()
            .map(|id| {
                let usage = self.quota.latest_unexpired_usage(id);
                let (slot_index, group_id) = slot_meta
                    .get(id)
                    .map(|(i, g)| (Some(*i), g.clone()))
                    .unwrap_or((None, None));
                json!({
                    "recordId": id,
                    "activeSessions": loads.get(id).copied().unwrap_or(0),
                    "weeklyScore": usage.as_ref().and_then(weekly_score),
                    "available": usage.as_ref().map(available),
                    "priority": config.account_priority.iter().position(|p| p == id).map(|p| p + 1),
                    "slotIndex": slot_index,
                    "groupId": group_id,
                })
            })
            .collect()
    }

    pub(super) async fn scheduled_accounts(
        &self,
        config: &SubscriptionConfig,
        model: &str,
        client: &reqwest::Client,
    ) -> (Schedule, usize, usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
        // One shared deadline and per-account fetch locks bound concurrent cold starts.
        let results =
            futures_util::stream::iter(config.account_order.clone().into_iter().enumerate().map(
                |(index, owned_id)| async move {
                    let id = &owned_id;
                    if let Some(temp) = config.account_temporary.get(id)
                        && let Some(reason) = self.check_temporary_time_only(id, temp)
                    {
                        let _ = self.retire_temporary_account(id, reason);
                    }
                    if config.account_priority.contains(id)
                        && let Some(exit) = config.account_priority_exit.get(id)
                        && let Some(reason) = self.check_priority_exit_time_only(id, exit)
                    {
                        let _ = self.retire_priority_exit_account(id, reason);
                    }
                    if !config.allows_model(id, model)
                        || self.cooling(id, model)
                        || self.is_rejected_current(id)
                    {
                        return (index, id.clone(), None, false);
                    }
                    let default_reserve = config::AccountReserve::default();
                    let reserve = config
                        .account_reserves
                        .get(id)
                        .filter(|r| r.enabled())
                        .unwrap_or(&default_reserve);
                    let current =
                        SubscriptionConfig::load(&self.paths).unwrap_or_else(|_| config.clone());
                    if !current.routes_to(id, model) {
                        return (
                            index,
                            id.clone(),
                            Some(ReserveStatus::Reserved(String::new())),
                            false,
                        );
                    }
                    let temp = current.account_temporary.get(id).filter(|t| t.enabled());
                    let priority_exit = current
                        .account_priority
                        .contains(id)
                        .then(|| {
                            current
                                .account_priority_exit
                                .get(id)
                                .filter(|e| e.enabled())
                        })
                        .flatten();
                    let status = self
                        .check_policies(id, Some(reserve), temp, priority_exit, client, deadline)
                        .await;
                    let usage = self.quota.latest_unexpired_usage(id);
                    let ready =
                        status == ReserveStatus::Ready && usage.as_ref().is_some_and(available);
                    (index, id.clone(), Some(status), ready)
                },
            ))
            .buffer_unordered(6)
            .collect::<Vec<_>>()
            .await;
        let mut unknown = 0;
        let mut reserved = 0;
        let mut candidates = Vec::new();
        for (index, id, status, ready) in results {
            if ready {
                let score = self
                    .quota
                    .latest_unexpired_usage(&id)
                    .as_ref()
                    .and_then(weekly_score);
                candidates.push((id, score, index));
            } else {
                match status {
                    Some(ReserveStatus::Unknown) => unknown += 1,
                    Some(ReserveStatus::Reserved(_)) => reserved += 1,
                    _ => {}
                }
            }
        }
        let current = SubscriptionConfig::load(&self.paths).unwrap_or_else(|_| config.clone());
        candidates.retain(|(id, _, _)| current.routes_to(id, model));
        let slots = current.effective_slots();
        let mut slot_of: HashMap<String, usize> = HashMap::new();
        for (slot_idx, slot) in slots.iter().enumerate() {
            match slot {
                config::PoolSlot::Account { record_id } => {
                    slot_of.entry(record_id.clone()).or_insert(slot_idx);
                }
                config::PoolSlot::Group { members, .. } => {
                    for member in members {
                        slot_of.entry(member.clone()).or_insert(slot_idx);
                    }
                }
            }
        }
        let candidates = candidates
            .into_iter()
            .map(|(id, score, index)| Candidate {
                slot: slot_of.get(&id).copied().unwrap_or(usize::MAX),
                id,
                score,
                index,
            })
            .collect();
        (
            Schedule {
                candidates,
                force_priority: current.force_priority,
            },
            reserved,
            unknown,
        )
    }
}

#[cfg(test)]
mod tests;
