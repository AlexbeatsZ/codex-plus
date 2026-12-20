//! Availability, explicit priority, session affinity, then weekly scheduling.
use super::*;
use crate::accounts::Usage;
use quota::{ReserveStatus, remaining, windows};

const AFFINITY_LIMIT: usize = 4096;
const AFFINITY_TTL: u64 = 30 * 86400;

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
    pub(super) fn bound_account(&self, key: Option<&str>) -> Option<String> {
        self.affinity
            .lock()
            .unwrap()
            .get(key?)
            .filter(|b| unix_now().saturating_sub(b.touched_at) < AFFINITY_TTL)
            .map(|b| b.record_id.clone())
    }

    pub(super) fn bind_session(&self, key: Option<&str>, id: &str) {
        let Some(key) = key else { return };
        let now = unix_now();
        let mut bindings = self.affinity.lock().unwrap();
        bindings.retain(|_, b| now.saturating_sub(b.touched_at) < AFFINITY_TTL);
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
    }

    pub(super) fn scheduling_states(&self, config: &SubscriptionConfig) -> Vec<Value> {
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
        request: &cache::Request,
        client: &reqwest::Client,
    ) -> (Vec<String>, usize, usize) {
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
                    if self.cooling(id, model) || self.is_rejected_current(id) {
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
                    if !current.account_order.contains(id) {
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
        candidates.retain(|(id, _, _)| current.account_order.contains(id));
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
        let bound = request.preferred(self);
        candidates.sort_by(|a, b| {
            let slot_rank = |id: &String| slot_of.get(id).copied().unwrap_or(usize::MAX);
            let not_affinity = |id: &String| bound.as_ref() != Some(id);
            let primary = if current.force_priority {
                (slot_rank(&a.0), not_affinity(&a.0)).cmp(&(slot_rank(&b.0), not_affinity(&b.0)))
            } else {
                (not_affinity(&a.0), slot_rank(&a.0)).cmp(&(not_affinity(&b.0), slot_rank(&b.0)))
            };
            primary
                .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
                .then_with(|| a.2.cmp(&b.2))
        });
        (
            candidates.into_iter().map(|(id, _, _)| id).collect(),
            reserved,
            unknown,
        )
    }
}

#[cfg(test)]
mod tests;
