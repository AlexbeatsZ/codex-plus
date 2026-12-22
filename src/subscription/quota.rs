//! Account-local reserve and temporary quota checks. Unknown quota never authorizes reserved usage.
use super::*;
use crate::accounts::{RateLimit, Usage, UsageWindow};
use config::{AccountReserve, AccountTemporary, FallbackTarget, TemporaryResetTarget};
use std::time::Instant;

const CACHE_TTL: Duration = Duration::from_secs(15);
const NEAR_LIMIT_TTL: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct TemporaryProgress {
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub duration_minutes: Option<u32>,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub until_reset: Option<TemporaryResetTarget>,
    #[serde(default)]
    pub target_reset_at: Option<i64>,
    #[serde(default)]
    pub target_baseline_used: Option<f64>,
    #[serde(default)]
    pub short_baseline_used: Option<f64>,
    #[serde(default)]
    pub short_last_used: Option<f64>,
    #[serde(default)]
    pub short_reset_at: Option<i64>,
    #[serde(default)]
    pub long_baseline_used: Option<f64>,
    #[serde(default)]
    pub long_last_used: Option<f64>,
    #[serde(default)]
    pub long_reset_at: Option<i64>,
    #[serde(default)]
    pub completed_reason: Option<String>,
}

#[derive(Default)]
pub(super) struct QuotaTracker {
    observations: Mutex<HashMap<String, Observation>>,
    fetch_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub(super) temporary: Mutex<HashMap<String, TemporaryProgress>>,
    pub(super) priority_exit: Mutex<HashMap<String, TemporaryProgress>>,
}

#[derive(Clone)]
struct Observation {
    // Distinguish a concurrent update from the age of the complete snapshot.
    updated_at: Instant,
    observed_unix: Option<u64>,
    usage: Option<Usage>,
    at: Instant,
    // A usage read started before a protected stream closed cannot settle it.
    settled_after: Option<Instant>,
}

#[derive(Debug, PartialEq)]
pub(super) enum ReserveStatus {
    Ready,
    Reserved(String),
    Unknown,
}

pub(super) fn windows(usage: &Usage) -> impl Iterator<Item = &UsageWindow> {
    usage.rate_limit.iter().flat_map(|rate| {
        [rate.primary_window.as_ref(), rate.secondary_window.as_ref()]
            .into_iter()
            .flatten()
    })
}

fn threshold(reserve: &AccountReserve, window: &UsageWindow) -> Option<(u8, &'static str)> {
    match window.limit_window_seconds? {
        0 => None,
        1..=86400 => reserve.short_term_percent.map(|p| (p, "短期额度")),
        _ => reserve.long_term_percent.map(|p| (p, "长期额度")),
    }
}

pub(super) fn remaining(window: &UsageWindow) -> Option<f64> {
    let used = window.used_percent?;
    (used.is_finite() && (0.0..=100.0).contains(&used)).then_some(100.0 - used)
}

pub(super) fn near_reserve(usage: &Usage, reserve: &AccountReserve) -> bool {
    windows(usage).any(|window| {
        threshold(reserve, window).is_some_and(|(percent, _)| {
            percent > 0
                && remaining(window).is_some_and(|value| {
                    value > f64::from(percent) && value <= f64::from(percent) + 5.0
                })
        })
    })
}

pub(super) fn evaluate(usage: &Usage, reserve: &AccountReserve) -> ReserveStatus {
    let mut short_seen = false;
    let mut long_seen = false;
    let mut present = false;
    let mut unknown = false;
    for window in windows(usage) {
        present = true;
        if window.limit_window_seconds.is_none_or(|s| s == 0)
            || window
                .reset_at
                .is_some_and(|reset| reset <= unix_now() as i64)
        {
            unknown = true;
            continue;
        }
        match window.limit_window_seconds {
            Some(1..=86400) => short_seen = true,
            Some(86401..) => long_seen = true,
            _ => {}
        }
        if let Some((percent, label)) = threshold(reserve, window) {
            match remaining(window) {
                Some(value) if value <= f64::from(percent) => {
                    return ReserveStatus::Reserved(format!(
                        "{label}剩余 {value:.1}% ≤ 保留 {percent}%"
                    ));
                }
                None => unknown = true,
                _ => {}
            }
        }
    }
    if !present
        || unknown
        || (reserve.short_term_percent.is_some() && !short_seen)
        || (reserve.long_term_percent.is_some() && !long_seen)
    {
        ReserveStatus::Unknown
    } else {
        ReserveStatus::Ready
    }
}

fn update_temporary_window(
    baseline_used: &mut Option<f64>,
    last_used: &mut Option<f64>,
    stored_reset_at: &mut Option<i64>,
    window: &UsageWindow,
) -> Option<f64> {
    if window.limit_window_seconds.is_none_or(|s| s == 0)
        || window
            .reset_at
            .is_some_and(|reset| reset <= unix_now() as i64)
    {
        return None;
    }
    let used = window.used_percent?;
    if !used.is_finite() || !(0.0..=100.0).contains(&used) {
        return None;
    }
    match (*baseline_used, *last_used) {
        (None, _) => {
            *baseline_used = Some(used);
            *last_used = Some(used);
            *stored_reset_at = window.reset_at;
            Some(0.0)
        }
        (Some(base), last) => {
            let prev_used = last.unwrap_or(base);
            let reset_advanced = match (*stored_reset_at, window.reset_at) {
                (Some(old_r), Some(new_r)) => {
                    new_r > old_r + 60 || (new_r > old_r && used + 1e-6 < prev_used)
                }
                _ => false,
            };
            if reset_advanced {
                let prior_consumed = (prev_used - base).max(0.0);
                let new_base = -prior_consumed;
                *baseline_used = Some(new_base);
                *last_used = Some(used);
                *stored_reset_at = window.reset_at;
                Some((used - new_base).max(0.0))
            } else {
                if stored_reset_at.is_none() && window.reset_at.is_some() {
                    *stored_reset_at = window.reset_at;
                }
                let effective = prev_used.max(used);
                *last_used = Some(effective);
                Some((effective - base).max(0.0))
            }
        }
    }
}

pub(super) fn sync_temporary_time_fields(
    progress: &mut TemporaryProgress,
    temp: &AccountTemporary,
    now: i64,
) {
    if let Some(mins) = temp.duration_minutes {
        if progress.duration_minutes != Some(mins) || progress.expires_at.is_none() {
            progress.started_at = Some(now);
            progress.duration_minutes = Some(mins);
            progress.expires_at = Some(now + i64::from(mins) * 60);
        }
    } else {
        progress.started_at = None;
        progress.duration_minutes = None;
        progress.expires_at = None;
    }
    if progress.until_reset != temp.until_reset {
        progress.until_reset = temp.until_reset;
        progress.target_reset_at = None;
        progress.target_baseline_used = None;
    }
    if temp.short_term_percent.is_none() {
        progress.short_baseline_used = None;
        progress.short_last_used = None;
        progress.short_reset_at = None;
    }
    if temp.long_term_percent.is_none() {
        progress.long_baseline_used = None;
        progress.long_last_used = None;
        progress.long_reset_at = None;
    }
}

fn utc8_minute_of_day(now: i64) -> u16 {
    (((now + 8 * 60 * 60).rem_euclid(24 * 60 * 60)) / 60) as u16
}

fn in_temporary_time_ranges(temp: &AccountTemporary, now: i64) -> bool {
    if temp.time_ranges.is_empty() {
        return true;
    }
    let minute = utc8_minute_of_day(now);
    temp.time_ranges.iter().any(|range| {
        if range.start_minutes < range.end_minutes {
            minute >= range.start_minutes && minute < range.end_minutes
        } else {
            minute >= range.start_minutes || minute < range.end_minutes
        }
    })
}

pub(super) fn evaluate_temporary_time(
    progress: &TemporaryProgress,
    temp: &AccountTemporary,
    now: i64,
) -> Option<String> {
    if !in_temporary_time_ranges(temp, now) {
        return Some("当前不在任何临时时间段内，已自动移出额度池".into());
    }
    if let Some(mins) = temp.duration_minutes
        && progress.expires_at.is_some_and(|exp| now >= exp)
    {
        return Some(format!(
            "临时使用时间已到：设定 {mins} 分钟已到期，已自动移出额度池"
        ));
    }
    if let Some(target) = temp.until_reset
        && progress
            .target_reset_at
            .is_some_and(|reset_at| now >= reset_at)
    {
        return Some(format!(
            "临时使用已到期：已达下一次{}刷新时间，已自动移出额度池",
            target.label()
        ));
    }
    None
}

pub(super) fn evaluate_temporary_progress(
    progress: &mut TemporaryProgress,
    usage: &Usage,
    temp: &AccountTemporary,
) -> ReserveStatus {
    let now = unix_now() as i64;
    sync_temporary_time_fields(progress, temp, now);
    if let Some(reason) = evaluate_temporary_time(progress, temp, now) {
        return ReserveStatus::Reserved(reason);
    }
    let mut short_seen = false;
    let mut long_seen = false;
    let mut until_reset_seen = false;
    let mut unknown = false;
    for window in windows(usage) {
        let Some(seconds) = window.limit_window_seconds else {
            unknown = true;
            continue;
        };
        if seconds > 0
            && seconds <= 86400
            && let Some(target) = temp.short_remaining_percent
        {
            if window.reset_at.is_none_or(|r| r <= now) {
                unknown = true;
                continue;
            }
            match remaining(window) {
                Some(value) if value <= f64::from(target) => {
                    return ReserveStatus::Reserved(format!(
                        "5h 剩余额度 {value:.1}% ≤ {target}%，条件已达成"
                    ));
                }
                None => unknown = true,
                _ => {}
            }
            short_seen = true;
        }
        if seconds > 86400
            && let Some(target) = temp.weekly_remaining_percent
        {
            if window.reset_at.is_none_or(|r| r <= now) {
                unknown = true;
                continue;
            }
            match remaining(window) {
                Some(value) if value <= f64::from(target) => {
                    return ReserveStatus::Reserved(format!(
                        "周剩余额度 {value:.1}% ≤ {target}%，优先目标已完成"
                    ));
                }
                None => unknown = true,
                _ => {}
            }
            long_seen = true;
        }
        if seconds == 0 {
            unknown = true;
            continue;
        }
        let used = window
            .used_percent
            .filter(|u| u.is_finite() && (0.0..=100.0).contains(u));
        if let Some(target) = temp.until_reset {
            let matches = match target {
                TemporaryResetTarget::Short => seconds <= 86400,
                TemporaryResetTarget::Long => seconds > 86400,
            };
            if matches {
                until_reset_seen = true;
                match (progress.target_reset_at, window.reset_at) {
                    (None, Some(reset_at)) if reset_at > now => {
                        progress.target_reset_at = Some(reset_at);
                        progress.target_baseline_used = used;
                    }
                    (Some(target_r), Some(new_r)) => {
                        let reset_triggered = new_r <= now
                            || new_r > target_r + 60
                            || (new_r > target_r
                                && used
                                    .zip(progress.target_baseline_used)
                                    .is_some_and(|(u, base)| u + 1e-6 < base));
                        if reset_triggered {
                            return ReserveStatus::Reserved(format!(
                                "临时使用已到期：已达下一次{}刷新时间，已自动移出额度池",
                                target.label()
                            ));
                        }
                        if let Some(u) = used {
                            progress.target_baseline_used =
                                Some(progress.target_baseline_used.map_or(u, |b| b.max(u)));
                        }
                    }
                    _ => unknown = true,
                }
            }
        }
        if seconds <= 86400 {
            if let Some(limit) = temp.short_term_percent {
                short_seen = true;
                match update_temporary_window(
                    &mut progress.short_baseline_used,
                    &mut progress.short_last_used,
                    &mut progress.short_reset_at,
                    window,
                ) {
                    Some(consumed) if consumed + 1e-9 >= f64::from(limit) => {
                        return ReserveStatus::Reserved(format!(
                            "临时额度已达标：5h 额度本次已用 {consumed:.1}% ≥ 设定 {limit}%，已自动移出额度池"
                        ));
                    }
                    None => unknown = true,
                    _ => {}
                }
            }
        } else if let Some(limit) = temp.long_term_percent {
            long_seen = true;
            match update_temporary_window(
                &mut progress.long_baseline_used,
                &mut progress.long_last_used,
                &mut progress.long_reset_at,
                window,
            ) {
                Some(consumed) if consumed + 1e-9 >= f64::from(limit) => {
                    return ReserveStatus::Reserved(format!(
                        "临时额度已达标：周额度本次已用 {consumed:.1}% ≥ 设定 {limit}%，已自动移出额度池"
                    ));
                }
                None => unknown = true,
                _ => {}
            }
        }
    }
    if ((temp.short_term_percent.is_some() || temp.short_remaining_percent.is_some())
        && !short_seen)
        || ((temp.long_term_percent.is_some() || temp.weekly_remaining_percent.is_some())
            && !long_seen)
        || (temp.until_reset.is_some() && !until_reset_seen)
        || unknown
    {
        ReserveStatus::Unknown
    } else {
        ReserveStatus::Ready
    }
}

impl QuotaTracker {
    pub(super) fn with_ledgers(
        temporary: HashMap<String, TemporaryProgress>,
        priority_exit: HashMap<String, TemporaryProgress>,
    ) -> Self {
        Self {
            observations: Mutex::new(HashMap::new()),
            fetch_locks: Mutex::new(HashMap::new()),
            temporary: Mutex::new(temporary),
            priority_exit: Mutex::new(priority_exit),
        }
    }

    pub(super) fn clear(&self) {
        self.observations.lock().unwrap().clear();
    }

    pub(super) fn latest_unexpired_usage(&self, id: &str) -> Option<Usage> {
        let observations = self.observations.lock().unwrap();
        let observation = observations.get(id)?;
        if observation.settled_after.is_some()
            || observation.at.elapsed() >= Duration::from_secs(300)
            || observation.usage.as_ref().is_some_and(|usage| {
                windows(usage).any(|w| w.reset_at.is_some_and(|reset| reset <= unix_now() as i64))
            })
        {
            return None;
        }
        observation.usage.clone()
    }

    // Called under the activity lock immediately before a request is admitted.
    pub(super) fn admission(
        &self,
        id: &str,
        reserve: &AccountReserve,
    ) -> Result<bool, ReserveStatus> {
        let observations = self.observations.lock().unwrap();
        let entry = observations.get(id).ok_or(ReserveStatus::Unknown)?;
        let usage = entry.usage.as_ref().ok_or(ReserveStatus::Unknown)?;
        let status = evaluate(usage, reserve);
        if status != ReserveStatus::Ready {
            return Err(status);
        }
        let near = near_reserve(usage, reserve);
        if entry.settled_after.is_some()
            || entry.at.elapsed() >= if near { NEAR_LIMIT_TTL } else { CACHE_TTL }
            || !scheduling::available(usage)
        {
            return Err(ReserveStatus::Unknown);
        }
        Ok(near || reserve.short_term_percent.is_some_and(|p| p > 0))
    }

    pub(super) fn finish_debit(&self, id: &str) {
        let mut observations = self.observations.lock().unwrap();
        let now = Instant::now();
        // A settings save may have cleared the snapshot during the stream.
        let entry = observations.entry(id.into()).or_insert(Observation {
            usage: None,
            at: now,
            updated_at: now,
            observed_unix: None,
            settled_after: None,
        });
        entry.updated_at = now;
        entry.settled_after = Some(now);
    }

    pub(super) fn expire_snapshot(&self, id: &str) {
        if let Some(entry) = self.observations.lock().unwrap().get_mut(id) {
            // Keep the high-water mark for delayed events, but require a fresh GET.
            entry.at = Instant::now() - CACHE_TTL;
            entry.updated_at = Instant::now();
            entry.observed_unix = None;
            entry.settled_after = None;
        }
    }

    fn near_policy(
        usage: &Usage,
        policy: Option<&AccountTemporary>,
        ledger: &Mutex<HashMap<String, TemporaryProgress>>,
        id: &str,
    ) -> bool {
        if policy
            .and_then(|t| t.short_remaining_percent)
            .is_some_and(|target| {
                windows(usage)
                    .filter(|w| w.limit_window_seconds.is_some_and(|s| s > 0 && s <= 86400))
                    .any(|w| remaining(w).is_some_and(|r| r <= f64::from(target) + 5.0))
            })
        {
            return true;
        }
        if policy
            .and_then(|t| t.weekly_remaining_percent)
            .is_some_and(|target| {
                windows(usage)
                    .filter(|w| w.limit_window_seconds.is_some_and(|s| s > 86400))
                    .any(|w| remaining(w).is_some_and(|r| r <= f64::from(target) + 5.0))
            })
        {
            return true;
        }
        let Some(temp) = policy.filter(|t| t.enabled()) else {
            return false;
        };
        let guard = ledger.lock().unwrap();
        let Some(progress) = guard.get(id) else {
            return false;
        };
        windows(usage).any(|window| {
            let Some(seconds) = window.limit_window_seconds else {
                return false;
            };
            let Some(used) = window
                .used_percent
                .filter(|u| u.is_finite() && (0.0..=100.0).contains(u))
            else {
                return false;
            };
            let (limit, base) = if seconds > 0 && seconds <= 86400 {
                (temp.short_term_percent, progress.short_baseline_used)
            } else if seconds > 86400 {
                (temp.long_term_percent, progress.long_baseline_used)
            } else {
                (None, None)
            };
            match (limit, base) {
                (Some(limit), Some(base)) => {
                    let consumed = (used - base).max(0.0);
                    consumed < f64::from(limit) && consumed + 5.0 >= f64::from(limit)
                }
                _ => false,
            }
        })
    }

    fn near_limit(
        &self,
        id: &str,
        usage: &Usage,
        reserve: Option<&AccountReserve>,
        temporary: Option<&AccountTemporary>,
        priority_exit: Option<&AccountTemporary>,
    ) -> bool {
        if reserve.is_some_and(|r| near_reserve(usage, r)) {
            return true;
        }
        Self::near_policy(usage, temporary, &self.temporary, id)
            || Self::near_policy(usage, priority_exit, &self.priority_exit, id)
    }

    pub(super) fn cached_entry(
        &self,
        id: &str,
        reserve: Option<&AccountReserve>,
        temporary: Option<&AccountTemporary>,
        priority_exit: Option<&AccountTemporary>,
    ) -> Option<Option<Usage>> {
        // near_limit may acquire the policy ledgers. Save and view paths
        // acquire those ledgers before observations, so never nest in reverse.
        let observation = self.observations.lock().unwrap().get(id)?.clone();
        let ttl = if observation
            .usage
            .as_ref()
            .is_some_and(|usage| self.near_limit(id, usage, reserve, temporary, priority_exit))
        {
            NEAR_LIMIT_TTL
        } else {
            CACHE_TTL
        };
        if observation.settled_after.is_some()
            || observation.at.elapsed() >= ttl
            || observation.usage.as_ref().is_some_and(|usage| {
                windows(usage).any(|w| w.reset_at.is_some_and(|reset| reset <= unix_now() as i64))
            })
        {
            return None;
        }
        let current = self.observations.lock().unwrap();
        if current.get(id)?.updated_at != observation.updated_at {
            return None;
        }
        if let (Some(u), Some(r)) = (&observation.usage, reserve)
            && evaluate(u, r) == ReserveStatus::Unknown
        {
            return None;
        }
        Some(observation.usage)
    }

    fn cached(&self, id: &str, reserve: &AccountReserve) -> Option<ReserveStatus> {
        self.cached_entry(id, Some(reserve), None, None)
            .map(|usage| {
                usage
                    .as_ref()
                    .map_or(ReserveStatus::Unknown, |u| evaluate(u, reserve))
            })
    }

    pub(super) fn record(&self, id: &str, usage: Option<Usage>) {
        let now = Instant::now();
        self.observations.lock().unwrap().insert(
            id.into(),
            Observation {
                usage,
                settled_after: None,
                at: now,
                updated_at: now,
                observed_unix: Some(unix_now()),
            },
        );
    }

    pub(super) fn observe_headers(&self, id: &str, headers: &HeaderMap) -> Option<Usage> {
        let window = |kind: &str| -> Option<UsageWindow> {
            let value = |suffix: &str| {
                headers
                    .get(format!("x-codex-{kind}-{suffix}"))?
                    .to_str()
                    .ok()
            };
            let used_percent = value("used-percent")?.parse::<f64>().ok()?;
            if !used_percent.is_finite() || !(0.0..=100.0).contains(&used_percent) {
                return None;
            }
            Some(UsageWindow {
                used_percent: Some(used_percent),
                limit_window_seconds: value("window-minutes")
                    .and_then(|v| v.parse::<u64>().ok())
                    .and_then(|m| m.checked_mul(60)),
                reset_at: value("reset-at").and_then(|v| v.parse().ok()),
                reset_after_seconds: None,
            })
        };
        let primary = window("primary");
        let secondary = window("secondary");
        if primary.is_none() && secondary.is_none() {
            return None;
        }
        self.observe_event(
            id,
            Some(Usage {
                plan_type: None,
                credits: None,
                show_unified_usage_in_settings: None,
                rate_limit_reset_credits: None,
                rate_limit: Some(RateLimit {
                    allowed: None,
                    limit_reached: None,
                    primary_window: primary,
                    secondary_window: secondary,
                }),
            }),
        )
    }

    pub(super) fn observe_event(&self, id: &str, usage: Option<Usage>) -> Option<Usage> {
        self.observe(id, usage, None)
    }

    fn observe(
        &self,
        id: &str,
        usage: Option<Usage>,
        query_started: Option<Instant>,
    ) -> Option<Usage> {
        let Some(mut usage) = usage else {
            return None;
        };
        let mut observations = self.observations.lock().unwrap();
        let now = Instant::now();
        let mut at = now;
        let barrier = observations.get(id).and_then(|o| o.settled_after);
        let settled_after = barrier.filter(|end| query_started.is_none_or(|start| start <= *end));
        // An initial post-stream GET can lag behind the final SSE. Keep the
        // higher debit only for matching, still-live windows. Never fill in
        // missing windows in a fresh GET or carry a debit across a reset.
        if barrier.is_some()
            && settled_after.is_none()
            && let Some(old) = observations.get(id).and_then(|o| o.usage.as_ref())
            && let Some(rate) = &mut usage.rate_limit
        {
            for next in [&mut rate.primary_window, &mut rate.secondary_window]
                .into_iter()
                .flatten()
            {
                if let Some(prev) = windows(old).find(|w| {
                    w.limit_window_seconds == next.limit_window_seconds
                        && matches!((w.reset_at, next.reset_at), (Some(a), Some(b))
                            if a > unix_now() as i64 && a.abs_diff(b) <= 2)
                }) && remaining(prev).is_some()
                    && remaining(next).is_some()
                    && prev.used_percent > next.used_percent
                {
                    next.used_percent = prev.used_percent;
                }
            }
        }
        if let Some(old) = observations
            .get(id)
            .filter(|o| query_started.is_none_or(|started| o.updated_at > started))
            .and_then(|o| o.usage.as_ref())
        {
            // Partial headers must not erase the other window. Delayed concurrent
            // responses must not reopen an account in the same reset window.
            if let (Some(next), Some(previous)) = (&mut usage.rate_limit, &old.rate_limit) {
                // A partial update cannot renew windows it did not report.
                // Bound the lifetime even when busy streams keep returning
                // identical pre-request snapshots. A fresh GET resets the TTL.
                if query_started.is_none() {
                    at = observations[id].at;
                }
                next.allowed = next.allowed.or(previous.allowed);
                next.limit_reached = next.limit_reached.or(previous.limit_reached);
                let duration =
                    |w: &Option<UsageWindow>| w.as_ref().and_then(|w| w.limit_window_seconds);
                let (mut first, mut second) =
                    (&previous.primary_window, &previous.secondary_window);
                if (duration(&next.primary_window).is_some()
                    && duration(&next.primary_window) == duration(second)
                    && duration(&next.primary_window) != duration(first))
                    || (duration(&next.secondary_window).is_some()
                        && duration(&next.secondary_window) == duration(first)
                        && duration(&next.secondary_window) != duration(second))
                {
                    std::mem::swap(&mut first, &mut second);
                }
                for (new, old) in [
                    (&mut next.primary_window, first),
                    (&mut next.secondary_window, second),
                ] {
                    match (new.as_mut(), old) {
                        (Some(new), Some(old))
                            if new.limit_window_seconds == old.limit_window_seconds =>
                        {
                            if new.reset_at.is_none() {
                                new.reset_at = old.reset_at;
                            }
                            // Servers may round a still-active reset by a second.
                            if let (Some(a), Some(b)) = (new.reset_at, old.reset_at)
                                && b > unix_now() as i64
                                && a.abs_diff(b) <= 2
                            {
                                new.reset_at = old.reset_at;
                            }
                            if new.reset_at == old.reset_at {
                                new.used_percent = match (new.used_percent, old.used_percent) {
                                    (Some(a), Some(b)) => Some(a.max(b)),
                                    (a, b) => a.or(b),
                                };
                            } else if matches!((new.reset_at, old.reset_at), (Some(a), Some(b)) if a < b)
                            {
                                *new = old.clone();
                            }
                        }
                        (None, Some(old)) => *new = Some(old.clone()),
                        _ => {}
                    }
                }
            }
        }
        let result = usage.clone();
        observations.insert(
            id.into(),
            Observation {
                usage: Some(usage),
                settled_after,
                at,
                updated_at: now,
                observed_unix: Some(unix_now()),
            },
        );
        Some(result)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DisplayQuota {
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at: Option<u64>,
    windows: Vec<DisplayWindow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DisplayWindow {
    name: String,
    remaining: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    resets_at: Option<i64>,
}

impl SubscriptionApi {
    /// Shared ordering and labels for Shale. IDs are internal only.
    pub(crate) fn display_accounts(&self) -> Vec<(String, String)> {
        let mut ids = self.paths.saved_record_ids();
        let order: HashMap<_, _> = SubscriptionConfig::load(&self.paths)
            .unwrap_or_default()
            .account_order
            .into_iter()
            .enumerate()
            .map(|(i, id)| (id, i))
            .collect();
        ids.sort_unstable();
        ids.sort_by_key(|id| order.get(id).copied().unwrap_or(usize::MAX));
        let aliases = crate::accounts::AccountVault::new(self.paths.clone()).display_aliases();
        let mut labels = Vec::new();
        let mut counts = HashMap::new();
        for (index, id) in ids.into_iter().enumerate() {
            let label = aliases
                .get(&id)
                .map(|a| a.trim())
                .filter(|a| !a.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("订阅账号 {}", index + 1));
            *counts.entry(label.clone()).or_insert(0) += 1;
            labels.push((id, label));
        }
        for (index, (_, label)) in labels.iter_mut().enumerate() {
            if counts[label] > 1 {
                label.push_str(&format!(" · {}", index + 1));
            }
        }
        labels
    }

    pub(crate) fn display_quotas(&self) -> Vec<DisplayQuota> {
        let accounts = self.display_accounts();
        let now = unix_now() as i64;
        let cache = self.quota.observations.lock().unwrap();
        accounts
            .into_iter()
            .map(|(id, label)| {
                let entry = cache.get(&id);
                let updated_at = entry.and_then(|e| e.observed_unix).map(|t| t * 1000);
                let windows: Vec<_> = entry
                    .filter(|_| updated_at.is_some())
                    .and_then(|e| e.usage.as_ref())
                    .into_iter()
                    .flat_map(windows)
                    .enumerate()
                    .filter_map(|(i, window)| {
                        if window.reset_at.is_some_and(|reset| reset <= now) {
                            return None;
                        }
                        let name = match window.limit_window_seconds {
                            Some(604800) => "每周".into(),
                            Some(s) if s > 0 && s % 86400 == 0 => format!("{} 天", s / 86400),
                            Some(s) if s > 0 && s % 3600 == 0 => format!("{} 小时", s / 3600),
                            Some(s) if s > 0 && s % 60 == 0 => format!("{} 分钟", s / 60),
                            _ => format!("窗口 {}", i + 1),
                        };
                        Some(DisplayWindow {
                            name,
                            remaining: remaining(window)?,
                            resets_at: window.reset_at.and_then(|t| t.checked_mul(1000)),
                        })
                    })
                    .collect();
                DisplayQuota {
                    label,
                    updated_at: updated_at.filter(|_| !windows.is_empty()),
                    windows,
                }
            })
            .collect()
    }

    pub(super) fn save_temporary_ledger(
        &self,
        temporary: &HashMap<String, TemporaryProgress>,
    ) -> anyhow::Result<()> {
        crate::store::save(
            &self.paths.state_dir.join("subscription-temporary.json"),
            temporary,
        )
    }

    fn save_priority_exit_ledger(
        &self,
        priority_exit: &HashMap<String, TemporaryProgress>,
    ) -> anyhow::Result<()> {
        crate::store::save(
            &self.paths.state_dir.join("subscription-priority-exit.json"),
            priority_exit,
        )
    }

    fn sync_policy_ledger(
        &self,
        ledger_mutex: &Mutex<HashMap<String, TemporaryProgress>>,
        active_members: &[String],
        prev_members: &[String],
        prev_policies: &HashMap<String, AccountTemporary>,
        curr_policies: &HashMap<String, AccountTemporary>,
        now: i64,
    ) -> HashMap<String, TemporaryProgress> {
        let mut ledger = ledger_mutex.lock().unwrap();
        let mut updated = HashMap::new();
        for (id, policy) in curr_policies {
            if !active_members.contains(id) || !policy.enabled() {
                continue;
            }
            let was_active = prev_members.contains(id)
                && prev_policies.get(id).is_some_and(|prev| prev.enabled());
            let mut progress = match ledger.get(id) {
                Some(existing) if was_active && existing.completed_reason.is_none() => {
                    existing.clone()
                }
                _ => TemporaryProgress::default(),
            };
            progress.completed_reason = None;
            sync_temporary_time_fields(&mut progress, policy, now);
            if policy.needs_usage()
                && let Some(usage) = self.quota.latest_unexpired_usage(id)
            {
                let _ = evaluate_temporary_progress(&mut progress, &usage, policy);
            }
            updated.insert(id.clone(), progress);
        }
        for (id, existing) in ledger.iter() {
            if updated.contains_key(id) || active_members.contains(id) {
                continue;
            }
            if !prev_policies.contains_key(id) && existing.completed_reason.is_some() {
                updated.insert(id.clone(), existing.clone());
            }
        }
        *ledger = updated.clone();
        updated
    }

    pub(super) fn sync_temporary_on_save(
        &self,
        previous: &SubscriptionConfig,
        current: &SubscriptionConfig,
    ) -> anyhow::Result<()> {
        let now = unix_now() as i64;
        let temp_updated = self.sync_policy_ledger(
            &self.quota.temporary,
            &current
                .account_temporary
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            &previous
                .account_temporary
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            &previous.account_temporary,
            &current.account_temporary,
            now,
        );
        self.save_temporary_ledger(&temp_updated)?;
        let priority_updated = self.sync_policy_ledger(
            &self.quota.priority_exit,
            &current.account_priority,
            &previous.account_priority,
            &previous.account_priority_exit,
            &current.account_priority_exit,
            now,
        );
        self.save_priority_exit_ledger(&priority_updated)
    }

    fn check_policy_time_only(
        &self,
        ledger_mutex: &Mutex<HashMap<String, TemporaryProgress>>,
        save_priority: bool,
        id: &str,
        policy: &AccountTemporary,
    ) -> Option<String> {
        let now = unix_now() as i64;
        let mut ledger = ledger_mutex.lock().unwrap();
        let entry = ledger.entry(id.to_string()).or_default();
        if entry.completed_reason.is_some() {
            *entry = TemporaryProgress::default();
        }
        let before = entry.clone();
        sync_temporary_time_fields(entry, policy, now);
        let changed = *entry != before;
        let reason = evaluate_temporary_time(entry, policy, now);
        if changed {
            if save_priority {
                let _ = self.save_priority_exit_ledger(&ledger);
            } else {
                let _ = self.save_temporary_ledger(&ledger);
            }
        }
        reason
    }

    pub(super) fn check_temporary_time_only(
        &self,
        id: &str,
        temp: &AccountTemporary,
    ) -> Option<String> {
        self.check_policy_time_only(&self.quota.temporary, false, id, temp)
    }

    pub(super) fn check_priority_exit_time_only(
        &self,
        id: &str,
        exit: &AccountTemporary,
    ) -> Option<String> {
        self.check_policy_time_only(&self.quota.priority_exit, true, id, exit)
    }

    fn evaluate_policy_usage(
        &self,
        ledger_mutex: &Mutex<HashMap<String, TemporaryProgress>>,
        save_priority: bool,
        id: &str,
        usage: &Usage,
        policy: &AccountTemporary,
    ) -> ReserveStatus {
        let mut ledger = ledger_mutex.lock().unwrap();
        let entry = ledger.entry(id.to_string()).or_default();
        if entry.completed_reason.is_some() {
            *entry = TemporaryProgress::default();
        }
        let before = entry.clone();
        let status = evaluate_temporary_progress(entry, usage, policy);
        if *entry != before {
            if save_priority {
                let _ = self.save_priority_exit_ledger(&ledger);
            } else {
                let _ = self.save_temporary_ledger(&ledger);
            }
        }
        status
    }

    pub(super) fn evaluate_temporary_usage(
        &self,
        id: &str,
        usage: &Usage,
        temp: &AccountTemporary,
    ) -> ReserveStatus {
        self.evaluate_policy_usage(&self.quota.temporary, false, id, usage, temp)
    }

    pub(super) fn evaluate_priority_exit_usage(
        &self,
        id: &str,
        usage: &Usage,
        exit: &AccountTemporary,
    ) -> ReserveStatus {
        self.evaluate_policy_usage(&self.quota.priority_exit, true, id, usage, exit)
    }

    /// Completing a temporary / conditional transition rule moves the account
    /// according to its configured `fallback` (defaulting to removing it from
    /// the entire pool). Returns `Ok(true)` if the account left the pool, or
    /// `Ok(false)` if it transitioned into another active pool slot.
    pub(super) fn retire_temporary_unlocked(
        &self,
        config: &mut SubscriptionConfig,
        id: &str,
        reason: String,
    ) -> anyhow::Result<bool> {
        let Some(temp) = config.account_temporary.get(id).cloned() else {
            return Ok(false);
        };
        let fallback = temp.fallback.clone().unwrap_or(FallbackTarget::Leave);
        let (left_pool, dest_label) = if temp.auto_join {
            config.remove_from_slots(id);
            config
                .account_temporary
                .insert(id.to_string(), temp.clone());
            (
                true,
                "已自动移出额度池，等待条件重新满足后自动加入".to_string(),
            )
        } else {
            config.move_account_to_fallback(id, &fallback)
        };
        let final_reason = if temp.auto_join {
            format!("{reason}，已自动移出额度池，等待条件重新满足后自动加入")
        } else if matches!(fallback, FallbackTarget::Leave) {
            if reason.contains("移出额度池") {
                reason
            } else {
                format!("{reason}，{dest_label}")
            }
        } else {
            format!("{}；{dest_label}", reason.replace("，已自动移出额度池", ""))
        };
        config.write_unchecked(&self.paths)?;
        {
            let mut ledger = self.quota.temporary.lock().unwrap();
            ledger.insert(
                id.to_string(),
                TemporaryProgress {
                    completed_reason: Some(final_reason.clone()),
                    ..TemporaryProgress::default()
                },
            );
            self.save_temporary_ledger(&ledger)?;
        }
        crate::runtime::append_log(
            &self.paths,
            "subscription.temporary.completed",
            json!({"recordId": id, "reason": final_reason, "leftPool": left_pool}),
        );
        Ok(left_pool)
    }

    /// Completing a priority-pool exit policy ONLY demotes the account out of
    /// `account_priority` back to the automatic pool; `account_order` and any
    /// orthogonal `account_temporary` limit are preserved.
    pub(super) fn retire_priority_exit_unlocked(
        &self,
        config: &mut SubscriptionConfig,
        id: &str,
        reason: String,
    ) -> anyhow::Result<()> {
        if !config.account_priority_exit.contains_key(id) {
            return Ok(());
        }
        let preserved_temp = config.account_temporary.get(id).cloned();
        if !config.pool_slots.is_empty() {
            let _ = config.move_account_to_fallback(id, &FallbackTarget::Auto);
            if let Some(temp) = preserved_temp {
                config.account_temporary.insert(id.to_string(), temp);
            }
        } else {
            config.account_priority.retain(|item| item != id);
            config.account_priority_exit.remove(id);
        }
        let reason = format!(
            "{}；已退出优先池，恢复自动分配",
            reason.replace("，已自动移出额度池", "")
        );
        config.write_unchecked(&self.paths)?;
        {
            let mut ledger = self.quota.priority_exit.lock().unwrap();
            ledger.insert(
                id.to_string(),
                TemporaryProgress {
                    completed_reason: Some(reason.clone()),
                    ..TemporaryProgress::default()
                },
            );
            self.save_priority_exit_ledger(&ledger)?;
        }
        crate::runtime::append_log(
            &self.paths,
            "subscription.priority_exit.completed",
            json!({"recordId": id, "reason": reason}),
        );
        Ok(())
    }

    pub(super) fn retire_temporary_account(
        &self,
        id: &str,
        reason: String,
    ) -> anyhow::Result<bool> {
        let _guard = self.config_lock.lock().unwrap();
        let mut config = SubscriptionConfig::load(&self.paths)?;
        self.retire_temporary_unlocked(&mut config, id, reason)
    }

    pub(super) fn retire_priority_exit_account(
        &self,
        id: &str,
        reason: String,
    ) -> anyhow::Result<()> {
        let _guard = self.config_lock.lock().unwrap();
        let mut config = SubscriptionConfig::load(&self.paths)?;
        self.retire_priority_exit_unlocked(&mut config, id, reason)
    }

    pub(super) fn reconcile_temporary_with_usage(&self, id: &str, usage: &Usage) {
        let _guard = self.config_lock.lock().unwrap();
        let Ok(mut config) = SubscriptionConfig::load(&self.paths) else {
            return;
        };
        if !config.account_order.iter().any(|entry| entry == id)
            && !config.account_temporary.contains_key(id)
        {
            return;
        }
        if let Some(temp) = config
            .account_temporary
            .get(id)
            .filter(|t| t.enabled())
            .cloned()
        {
            if let Some(reason) = self.check_temporary_time_only(id, &temp) {
                let _ = self.retire_temporary_unlocked(&mut config, id, reason);
                return;
            }
            if temp.needs_usage()
                && let ReserveStatus::Reserved(reason) =
                    self.evaluate_temporary_usage(id, usage, &temp)
            {
                let _ = self.retire_temporary_unlocked(&mut config, id, reason);
                return;
            }
        }
        if config.account_priority.iter().any(|entry| entry == id)
            && let Some(exit) = config
                .account_priority_exit
                .get(id)
                .filter(|e| e.enabled())
                .cloned()
        {
            if let Some(reason) = self.check_priority_exit_time_only(id, &exit) {
                let _ = self.retire_priority_exit_unlocked(&mut config, id, reason);
                return;
            }
            if exit.needs_usage()
                && let ReserveStatus::Reserved(reason) =
                    self.evaluate_priority_exit_usage(id, usage, &exit)
            {
                let _ = self.retire_priority_exit_unlocked(&mut config, id, reason);
            }
        }
    }

    pub(super) fn observe_headers_and_temporary(&self, id: &str, headers: &HeaderMap) {
        if let Some(usage) = self.quota.observe_headers(id, headers) {
            self.reconcile_temporary_with_usage(id, &usage);
            self.usage_observed.notify_waiters();
        }
    }

    pub(super) fn observe_event_and_temporary(&self, id: &str, usage: Option<Usage>) {
        if let Some(usage) = self.quota.observe_event(id, usage) {
            self.reconcile_temporary_with_usage(id, &usage);
            self.usage_observed.notify_waiters();
        }
    }

    pub async fn fetch_usage(&self, id: &str) -> anyhow::Result<Usage> {
        let started = Instant::now();
        let usage = AccountVault::new(self.paths.clone())
            .fetch_usage(id)
            .await?;
        let usage = self.quota.observe(id, Some(usage), Some(started)).unwrap();
        self.reconcile_temporary_with_usage(id, &usage);
        let available =
            usage.rate_limit.as_ref().is_some_and(|rate| {
                rate.allowed != Some(false) && rate.limit_reached != Some(true)
            }) && windows(&usage).next().is_some()
                && windows(&usage).all(|window| {
                    window
                        .limit_window_seconds
                        .is_some_and(|seconds| seconds > 0)
                        && window
                            .reset_at
                            .is_none_or(|reset| reset > unix_now() as i64)
                        && remaining(window).is_some_and(|value| value > 0.0)
                });
        if available {
            self.state.lock().unwrap().retain(|(record_id, _), state| {
                record_id != id || state.reason != CoolReason::Quota || state.observed_at > started
            });
        }
        Ok(usage)
    }

    pub(super) fn evaluate_policies(
        &self,
        id: &str,
        usage: &Usage,
        reserve: Option<&AccountReserve>,
        temporary: Option<&AccountTemporary>,
        priority_exit: Option<&AccountTemporary>,
    ) -> ReserveStatus {
        let mut unknown = false;
        if let Some(temp) = temporary {
            match self.evaluate_temporary_usage(id, usage, temp) {
                ReserveStatus::Reserved(reason) => {
                    if self
                        .retire_temporary_account(id, reason.clone())
                        .unwrap_or(true)
                    {
                        return ReserveStatus::Reserved(reason);
                    }
                }
                ReserveStatus::Unknown => unknown = true,
                ReserveStatus::Ready => {}
            }
        }
        if let Some(exit) = priority_exit {
            match self.evaluate_priority_exit_usage(id, usage, exit) {
                ReserveStatus::Reserved(reason) => {
                    // Completing priority exit demotes the account to automatic
                    // scheduling instead of blocking it from the pool.
                    let _ = self.retire_priority_exit_account(id, reason);
                }
                ReserveStatus::Unknown => unknown = true,
                ReserveStatus::Ready => {}
            }
        }
        if let Some(reserve) = reserve {
            match evaluate(usage, reserve) {
                ReserveStatus::Reserved(reason) => return ReserveStatus::Reserved(reason),
                ReserveStatus::Unknown => unknown = true,
                ReserveStatus::Ready => {}
            }
        }
        if unknown {
            ReserveStatus::Unknown
        } else {
            ReserveStatus::Ready
        }
    }

    #[allow(dead_code)]
    pub(super) async fn check_reserve(
        &self,
        id: &str,
        reserve: &AccountReserve,
        client: &reqwest::Client,
        deadline: tokio::time::Instant,
    ) -> ReserveStatus {
        self.check_policies(id, Some(reserve), None, None, client, deadline)
            .await
    }

    pub(super) async fn check_policies(
        &self,
        id: &str,
        reserve: Option<&AccountReserve>,
        temporary: Option<&AccountTemporary>,
        priority_exit: Option<&AccountTemporary>,
        client: &reqwest::Client,
        deadline: tokio::time::Instant,
    ) -> ReserveStatus {
        let mut active_temporary = temporary;
        if let Some(temp) = temporary
            && let Some(reason) = self.check_temporary_time_only(id, temp)
        {
            if self
                .retire_temporary_account(id, reason.clone())
                .unwrap_or(true)
            {
                return ReserveStatus::Reserved(reason);
            }
            active_temporary = None;
        }
        let mut active_priority_exit = priority_exit;
        if let Some(exit) = priority_exit
            && let Some(reason) = self.check_priority_exit_time_only(id, exit)
        {
            let _ = self.retire_priority_exit_account(id, reason);
            active_priority_exit = None;
        }
        if reserve.is_none()
            && active_temporary.is_none_or(|t| !t.needs_usage())
            && active_priority_exit.is_none_or(|e| !e.needs_usage())
        {
            return ReserveStatus::Ready;
        }
        if let Some(cached) =
            self.quota
                .cached_entry(id, reserve, active_temporary, active_priority_exit)
        {
            return cached.map_or(ReserveStatus::Unknown, |usage| {
                self.evaluate_policies(id, &usage, reserve, active_temporary, active_priority_exit)
            });
        }
        if tokio::time::Instant::now() >= deadline {
            return ReserveStatus::Unknown;
        }
        let lock = self
            .quota
            .fetch_locks
            .lock()
            .unwrap()
            .entry(id.into())
            .or_default()
            .clone();
        let Ok(_guard) = tokio::time::timeout_at(deadline, lock.lock()).await else {
            return ReserveStatus::Unknown;
        };
        if let Some(cached) =
            self.quota
                .cached_entry(id, reserve, active_temporary, active_priority_exit)
        {
            return cached.map_or(ReserveStatus::Unknown, |usage| {
                self.evaluate_policies(id, &usage, reserve, active_temporary, active_priority_exit)
            });
        }
        if tokio::time::Instant::now() >= deadline {
            return ReserveStatus::Unknown;
        }
        let vault = AccountVault::new(self.paths.clone());
        let started = Instant::now();
        let usage = tokio::time::timeout_at(
            deadline,
            vault.fetch_usage_with_client(id, client, &self.refresh_url),
        )
        .await;
        match usage {
            Ok(Ok(usage)) => {
                let usage = self.quota.observe(id, Some(usage), Some(started)).unwrap();
                self.evaluate_policies(id, &usage, reserve, active_temporary, active_priority_exit)
            }
            result => {
                if let Ok(Err(error)) = &result
                    && matches!(
                        error.downcast_ref::<CredentialFailure>(),
                        Some(
                            CredentialFailure::Rejected(_)
                                | CredentialFailure::RefreshUnavailable(_)
                        )
                    )
                {
                    self.credential_failed(id, error);
                }
                self.quota.record(id, None);
                ReserveStatus::Unknown
            }
        }
    }

    fn format_policy_parts(
        policy: &AccountTemporary,
        progress: Option<&TemporaryProgress>,
        now: i64,
    ) -> Vec<String> {
        let mut parts = Vec::new();
        if let Some(target) = policy.short_remaining_percent {
            parts.push(format!("5h 剩余 ≤ {target}%"));
        }
        if let Some(target) = policy.weekly_remaining_percent {
            parts.push(format!("周剩余 ≤ {target}%"));
        }
        if let Some(limit) = policy.short_term_percent {
            if let Some((base, last)) =
                progress.and_then(|p| p.short_baseline_used.zip(p.short_last_used))
            {
                let consumed = (last - base).max(0.0);
                if base < 0.0 {
                    parts.push(format!(
                        "5h 额度本次已用 {consumed:.1}% / {limit}%（已跨重置）"
                    ));
                } else {
                    parts.push(format!(
                        "5h 额度本次已用 {consumed:.1}% / {limit}%（基线 {base:.1}%）"
                    ));
                }
            } else {
                parts.push(format!("5h 额度目标 {limit}%（待首次用量确认）"));
            }
        }
        if let Some(limit) = policy.long_term_percent {
            if let Some((base, last)) =
                progress.and_then(|p| p.long_baseline_used.zip(p.long_last_used))
            {
                let consumed = (last - base).max(0.0);
                if base < 0.0 {
                    parts.push(format!(
                        "周额度本次已用 {consumed:.1}% / {limit}%（已跨重置）"
                    ));
                } else {
                    parts.push(format!(
                        "周额度本次已用 {consumed:.1}% / {limit}%（基线 {base:.1}%）"
                    ));
                }
            } else {
                parts.push(format!("周额度目标 {limit}%（待首次用量确认）"));
            }
        }
        if let Some(mins) = policy.duration_minutes {
            if let Some(exp) = progress.and_then(|p| p.expires_at) {
                let rem_secs = exp.saturating_sub(now);
                let rem_mins = if rem_secs > 0 {
                    (rem_secs + 59) / 60
                } else {
                    0
                };
                parts.push(format!("限时 {mins} 分钟（剩余约 {rem_mins} 分钟）"));
            } else {
                parts.push(format!("限时 {mins} 分钟"));
            }
        }
        if let Some(target) = policy.until_reset {
            if let Some(reset_at) = progress.and_then(|p| p.target_reset_at) {
                let rem_secs = reset_at.saturating_sub(now);
                let rem_mins = if rem_secs > 0 {
                    (rem_secs + 59) / 60
                } else {
                    0
                };
                parts.push(format!(
                    "直到下次{}刷新（剩余约 {rem_mins} 分钟）",
                    target.label()
                ));
            } else {
                parts.push(format!("直到下次{}刷新（待首次用量确认）", target.label()));
            }
        }
        parts
    }

    pub(super) fn quota_states(&self, config: &SubscriptionConfig) -> Vec<Value> {
        let mut items = Vec::new();
        let temp_ledger = self.quota.temporary.lock().unwrap();
        let priority_ledger = self.quota.priority_exit.lock().unwrap();
        let now = unix_now() as i64;
        for id in &config.account_order {
            if let Some(reserve) = config.account_reserves.get(id).filter(|r| r.enabled()) {
                let status = self
                    .quota
                    .cached(id, reserve)
                    .unwrap_or(ReserveStatus::Unknown);
                let (status, reason) = match status {
                    ReserveStatus::Ready => ("ready", "当前额度高于保留阈值".into()),
                    ReserveStatus::Reserved(reason) => ("reserved", reason),
                    ReserveStatus::Unknown => {
                        ("unknown", "额度待确认；发送前检查，无法确认时跳过".into())
                    }
                };
                items.push(json!({"recordId":id, "status":status, "reason":reason}));
            }
            if let Some(temp) = config.account_temporary.get(id).filter(|t| t.enabled()) {
                let progress = temp_ledger.get(id);
                let parts = Self::format_policy_parts(temp, progress, now);
                let dest = match temp.fallback.as_ref().unwrap_or(&FallbackTarget::Leave) {
                    FallbackTarget::Leave => "达标移出额度池".to_string(),
                    FallbackTarget::Auto => "达标转入自动分配池".to_string(),
                    FallbackTarget::Position { index } => {
                        format!("达标回到第 {} 位", index.saturating_add(1))
                    }
                    FallbackTarget::Priority => "达标转入优先顺序位".to_string(),
                    FallbackTarget::Group { group_id } => {
                        let name = config
                            .effective_slots()
                            .into_iter()
                            .find_map(|s| match s {
                                config::PoolSlot::Group { id, name, .. } if id == *group_id => {
                                    Some(name)
                                }
                                _ => None,
                            })
                            .unwrap_or_else(|| group_id.clone());
                        format!("达标转入小组「{name}」")
                    }
                };
                items.push(json!({
                    "recordId": id,
                    "status": "temporary",
                    "reason": format!("临时规则：{}（{dest}）", parts.join("，")),
                    "temporary": true,
                    "expiresAt": progress.and_then(|p| p.expires_at),
                    "targetResetAt": progress.and_then(|p| p.target_reset_at),
                }));
            }
            if config.account_priority.contains(id)
                && let Some(exit) = config.account_priority_exit.get(id).filter(|e| e.enabled())
            {
                let progress = priority_ledger.get(id);
                let parts = Self::format_policy_parts(exit, progress, now);
                items.push(json!({
                    "recordId": id,
                    "status": "priority_exit",
                    "reason": format!("优先池条件：{}", parts.join("，")),
                    "priorityExit": true,
                    "expiresAt": progress.and_then(|p| p.expires_at),
                    "targetResetAt": progress.and_then(|p| p.target_reset_at),
                }));
            }
        }
        for (id, progress) in temp_ledger.iter() {
            if !config.account_temporary.contains_key(id)
                && let Some(reason) = &progress.completed_reason
            {
                items.push(json!({
                    "recordId": id,
                    "status": "temporary_completed",
                    "reason": reason,
                    "temporary": true
                }));
            }
        }
        for (id, progress) in priority_ledger.iter() {
            if !config.account_priority_exit.contains_key(id)
                && let Some(reason) = &progress.completed_reason
            {
                items.push(json!({
                    "recordId": id,
                    "status": "priority_exit_completed",
                    "reason": reason,
                    "priorityExit": true
                }));
            }
        }
        items
    }
}

pub(super) fn usage_event(value: &Value) -> Option<Usage> {
    if value["type"] != "codex.rate_limits" {
        return None;
    }
    let limit = value["metered_limit_name"]
        .as_str()
        .or_else(|| value["limit_name"].as_str());
    if limit.is_some_and(|id| id != "codex") {
        return None;
    }
    let window = |kind: &str| -> Option<UsageWindow> {
        let value = &value["rate_limits"][kind];
        if value.is_null() {
            return None;
        }
        let used_percent = value["used_percent"].as_f64()?;
        if !used_percent.is_finite() || !(0.0..=100.0).contains(&used_percent) {
            return None;
        }
        Some(UsageWindow {
            used_percent: Some(used_percent),
            limit_window_seconds: value["window_minutes"]
                .as_u64()
                .and_then(|m| m.checked_mul(60)),
            reset_after_seconds: None,
            reset_at: value["reset_at"].as_i64(),
        })
    };
    let primary_window = window("primary");
    let secondary_window = window("secondary");
    if primary_window.is_none() && secondary_window.is_none() {
        return None;
    }
    Some(Usage {
        plan_type: None,
        credits: None,
        show_unified_usage_in_settings: None,
        rate_limit_reset_credits: None,
        rate_limit: Some(RateLimit {
            allowed: None,
            limit_reached: None,
            primary_window,
            secondary_window,
        }),
    })
}

#[cfg(test)]
#[path = "quota_tests.rs"]
mod tests;
