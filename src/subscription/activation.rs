use super::*;
use crate::accounts::Usage;
use fs2::FileExt as _;
use std::time::Instant;

const FIVE_HOURS: u64 = 5 * 60 * 60;
const WEEK: u64 = 7 * 24 * 60 * 60;
const POLL_INTERVAL: Duration = Duration::from_secs(5 * 60);
const DISPLAY_RECENT: Duration = Duration::from_secs(30);
const FAILURE_BACKOFF: u64 = 15 * 60;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(super) struct Activity {
    recent: HashMap<String, Instant>,
    // Display only. Activation uses request start times, including failed attempts.
    last_stream: HashMap<String, Instant>,
    official: Arc<()>,
    busy: HashMap<String, usize>,
}

pub(super) struct ForegroundGuard {
    activity: Arc<Mutex<Activity>>,
    id: String,
    pub(super) accepted: bool,
    refresh: Option<Arc<quota::QuotaTracker>>,
}

impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        let mut activity = self.activity.lock().unwrap();
        if self.accepted {
            activity
                .last_stream
                .retain(|_, at| at.elapsed() < DISPLAY_RECENT);
            activity.last_stream.insert(self.id.clone(), Instant::now());
        }
        if let Some(quota) = &self.refresh {
            quota.finish_debit(&self.id);
        }
        if let Some(count) = activity.busy.get_mut(&self.id) {
            *count -= 1;
            if *count == 0 {
                activity.busy.remove(&self.id);
            }
        }
    }
}

// An unused window slides forward with the server clock. A tiny request
// can leave used_percent at zero but pins reset_at to a fixed deadline.
#[derive(Default, Debug, PartialEq)]
struct Candidates {
    short: Option<i64>,
    week: Option<i64>,
}

impl Candidates {
    fn any(&self) -> bool {
        self.short.is_some() || self.week.is_some()
    }

    fn exclude_cooldowns(mut self, short: bool, week: bool) -> Self {
        if short {
            self.short = None;
        }
        if week {
            self.week = None;
        }
        self
    }
}

fn candidates(usage: &Usage, reserve: Option<&config::AccountReserve>, now: u64) -> Candidates {
    let Some(rate) = &usage.rate_limit else {
        return Candidates::default();
    };
    if rate.allowed == Some(false)
        || rate.limit_reached == Some(true)
        || reserve.is_some_and(|r| quota::evaluate(usage, r) != quota::ReserveStatus::Ready)
    {
        return Candidates::default();
    }
    let mut result = Candidates::default();
    for (duration, target) in [(FIVE_HOURS, &mut result.short), (WEEK, &mut result.week)] {
        let Some(window) = [rate.primary_window.as_ref(), rate.secondary_window.as_ref()]
            .into_iter()
            .flatten()
            .find(|w| w.limit_window_seconds == Some(duration))
        else {
            return Candidates::default();
        };
        let (Some(used), Some(reset)) = (window.used_percent, window.reset_at) else {
            return Candidates::default();
        };
        let left = reset.saturating_sub(now as i64);
        if !(0.0..100.0).contains(&used)
            || left <= 0
            || left > duration as i64 + 60
            || window
                .reset_after_seconds
                .is_some_and(|s| s == 0 || s > duration + 2 || left.abs_diff(s as i64) > 60)
        {
            return Candidates::default();
        }
        if used == 0.0
            && window.reset_after_seconds.map_or_else(
                || left.abs_diff(duration as i64) <= 5,
                |s| s.abs_diff(duration) <= 2,
            )
        {
            *target = Some(reset);
        }
    }
    result
}

impl SubscriptionApi {
    #[cfg(test)]
    pub(super) fn begin_foreground(&self, id: &str) -> ForegroundGuard {
        self.try_begin_foreground(id, None).unwrap().unwrap()
    }

    // Only foreground requests count. The official route holds a separate
    // guard until its response body is dropped, even for streaming responses.
    pub fn quota_activity(&self) -> (HashSet<String>, bool, HashSet<String>) {
        let activity = self.activity.lock().unwrap();
        (
            activity.busy.keys().cloned().collect(),
            Arc::strong_count(&activity.official) > 1,
            activity
                .last_stream
                .iter()
                .filter(|(id, at)| {
                    at.elapsed() < DISPLAY_RECENT && !activity.busy.contains_key(*id)
                })
                .map(|(id, _)| id.clone())
                .collect(),
        )
    }

    pub(super) fn is_foreground_busy(&self, id: &str) -> bool {
        self.activity.lock().unwrap().busy.contains_key(id)
    }

    pub(super) fn try_begin_foreground(
        &self,
        id: &str,
        reserve: Option<&config::AccountReserve>,
    ) -> Result<Option<ForegroundGuard>, quota::ReserveStatus> {
        let mut activity = self.activity.lock().unwrap();
        let exclusive = reserve
            .map(|r| self.quota.admission(id, r))
            .transpose()?
            .unwrap_or(false);
        if exclusive && activity.busy.contains_key(id) {
            return Ok(None);
        }
        activity.recent.retain(|_, at| at.elapsed() < POLL_INTERVAL);
        activity.recent.insert(id.into(), Instant::now());
        *activity.busy.entry(id.into()).or_default() += 1;
        self.foreground.notify_waiters();
        Ok(Some(ForegroundGuard {
            accepted: false,
            refresh: exclusive.then(|| self.quota.clone()),
            activity: self.activity.clone(),
            id: id.into(),
        }))
    }

    // Keep the login account busy until the official HTTP body is dropped,
    // including streams whose headers arrived long before the final event.
    pub(crate) async fn with_official_activity(
        &self,
        request: impl Future<Output = Response<Body>>,
    ) -> Response<Body> {
        let guard = self.activity.lock().unwrap().official.clone();
        self.foreground.notify_waiters();
        request.await.map(move |body| {
            Body::from_stream(body.into_data_stream().inspect(move |_| {
                let _ = &guard;
            }))
        })
    }

    fn activation_idle(&self, id: &str) -> anyhow::Result<bool> {
        let accounts = AccountVault::new(self.paths.clone()).list_accounts()?;
        let activity = self.activity.lock().unwrap();
        Ok(accounts.iter().any(|account| {
            account.record_id == id
                && (!account.active || Arc::strong_count(&activity.official) == 1)
        }) && !activity
            .recent
            .get(id)
            .is_some_and(|at| at.elapsed() < POLL_INTERVAL)
            && !activity.busy.contains_key(id))
    }

    pub(crate) async fn run_activation(&self) {
        let mut interval = tokio::time::interval(POLL_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if self.activate_idle_accounts().await.is_err() {
                crate::runtime::append_log(
                    &self.paths,
                    "subscription.activation.check_failed",
                    json!({"message":"自动激活检查失败；本轮跳过"}),
                );
            }
        }
    }

    async fn activate_idle_accounts(&self) -> anyhow::Result<()> {
        let config = self.scheduled_config()?;
        if !config.enabled || !config.auto_activate {
            return Ok(());
        }
        let Some(model) = config
            .models
            .iter()
            .find(|model| model.visible && model.model_id != AUTO_REVIEW_MODEL)
        else {
            return Ok(());
        };
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.paths.state_dir.join("subscription-activation.lock"))?;
        if lock.try_lock_exclusive().is_err() {
            return Ok(());
        }
        let ledger_path = self.paths.state_dir.join("subscription-activation.json");
        let mut attempts: HashMap<String, u64> = match std::fs::read(&ledger_path) {
            Ok(raw) => serde_json::from_slice(&raw)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(error) => return Err(error.into()),
        };
        attempts.retain(|_, until| *until > unix_now());
        let client = config.client()?;
        for id in &config.account_order {
            // Pre-0.3.44 entries only guarded the short window.
            let week_key = format!("week:{id}");
            if config.account_priority.contains(id)
                || config.account_temporary.contains_key(id)
                || (attempts.contains_key(id) && attempts.contains_key(&week_key))
                || !self.activation_idle(id)?
                || self.cooling(id, &model.model_id)
                || self.is_rejected_current(id)
            {
                continue;
            }
            let Ok(usage) = self.fetch_usage(id).await else {
                continue;
            };
            let reserve = config
                .account_reserves
                .get(id)
                .filter(|reserve| reserve.enabled());
            let first = candidates(&usage, reserve, unix_now())
                .exclude_cooldowns(attempts.contains_key(id), attempts.contains_key(&week_key));
            if !first.any() {
                continue;
            }
            // A fixed deadline, even one just created by another device,
            // must not cause a second generation.
            tokio::time::sleep(Duration::from_secs(2)).await;
            let Ok(usage) = self.fetch_usage(id).await else {
                continue;
            };
            let second = candidates(&usage, reserve, unix_now());
            let moved =
                |a: Option<i64>, b: Option<i64>| matches!((a,b), (Some(x),Some(y)) if y - x >= 2);
            let short = moved(first.short, second.short);
            let week = moved(first.week, second.week);
            if !short && !week {
                continue;
            }
            let interrupted = self.foreground.notified();
            tokio::pin!(interrupted);
            interrupted.as_mut().enable();
            if SubscriptionConfig::load(&self.paths)? != config {
                break;
            }
            if !self.activation_idle(id)?
                || self.cooling(id, &model.model_id)
                || self.is_rejected_current(id)
            {
                continue;
            }
            let started = unix_now();
            // A crash before receiving a terminal event must not lock out a full week.
            let mut record = |short_delay: u64, week_delay: u64| -> anyhow::Result<()> {
                if short {
                    attempts.insert(id.clone(), started + short_delay);
                }
                if week {
                    attempts.insert(week_key.clone(), started + week_delay);
                }
                atomic_write(&ledger_path, &serde_json::to_vec_pretty(&attempts)?)?;
                Ok(())
            };
            record(FAILURE_BACKOFF, FAILURE_BACKOFF)?;
            let outcome = tokio::select! {
                biased;
                _ = &mut interrupted => "interrupted",
                result = tokio::time::timeout(REQUEST_TIMEOUT, self.activation_request(id, &model.model_id, &client)) => {
                    match result {
                        Ok(Ok(true)) => "completed",
                        Ok(_) => "failed",
                        Err(_) => "timeout",
                    }
                },
            };
            match outcome {
                "completed" => record(FIVE_HOURS, WEEK)?,
                "interrupted" => record(POLL_INTERVAL.as_secs(), POLL_INTERVAL.as_secs())?,
                _ => {}
            }
            crate::runtime::append_log(
                &self.paths,
                "subscription.activation.attempt",
                json!({"recordId":id,"model":model.model_id,"outcome":outcome,
                    "short":short,"week":week,"shortNextAt":attempts.get(id),
                    "weekNextAt":attempts.get(&week_key)}),
            );
        }
        Ok(())
    }

    async fn activation_request(
        &self,
        id: &str,
        model: &str,
        client: &reqwest::Client,
    ) -> anyhow::Result<bool> {
        let body = json!({
            "model": model, "store": false, "stream": true,
            "instructions": "Reply only with OK.",
            "input": [{"role": "user", "content": "Reply only with OK."}],
            "tools": []
        });
        let endpoint = format!("{}/responses", self.native_base);
        let Some(response) = self
            .authenticated_request(id, client, &endpoint, Some(&body), None)
            .await?
        else {
            return Ok(false);
        };
        self.quota.observe_headers(id, response.headers());
        if !response.status().is_success() {
            return Ok(false);
        }
        if let Prepared::Stream {
            prefix,
            mut tail,
            mut guard,
        } = prepare_stream(response).await?
        {
            for update in guard.quota_updates.drain(..) {
                self.quota.observe_event(id, Some(update));
            }
            let mut size = prefix.len();
            while !guard.terminal && size < PRELUDE_LIMIT {
                let Some(bytes) = tail.next().await else {
                    break;
                };
                let bytes = bytes?;
                size += bytes.len();
                guard.push(&bytes);
                for update in guard.quota_updates.drain(..) {
                    self.quota.observe_event(id, Some(update));
                }
            }
            return Ok(guard.terminal && guard.failure.is_none());
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests;
