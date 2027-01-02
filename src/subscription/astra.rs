//! Observe real pooled responses. Never generate a probe or change sampling.
use super::*;

pub(super) const MODEL: &str = "gpt-6.3-astra";

pub(super) fn reported_top_p(event: &Value) -> Option<f64> {
    event["response"]["top_p"]
        .as_f64()
        .filter(|p| (0.0..=1.0).contains(p))
}

#[derive(Serialize, Deserialize)]
pub(super) struct Warning {
    thread: String,
    turn: String,
    value: f64,
}

const WARNINGS: &str = "subscription-astra-warnings.json";

impl SubscriptionApi {
    fn remove_astra_account(&self, id: &str) -> anyhow::Result<()> {
        let _guard = self.config_lock.lock().unwrap();
        let mut config = SubscriptionConfig::load(&self.paths)?;
        // Even an off-schedule seat can have an automatic re-entry rule.
        config.move_account_to_fallback(id, &FallbackTarget::Leave);
        config.write_unchecked(&self.paths)?;
        self.foreground.notify_waiters();
        Ok(())
    }

    pub(super) fn astra_anomaly(
        &self,
        id: &str,
        value: f64,
        late: bool,
        request: &cache::Request,
    ) -> bool {
        let removed = self.remove_astra_account(id).is_ok();
        let mut recorded = false;
        if late
            && let Some(thread) = request
                .key
                .as_deref()
                .and_then(|k| k.strip_prefix("thread-id:"))
            && let Some(turn) = &request.turn
        {
            let mut warnings = self.astra_warnings.lock().unwrap();
            warnings.retain(|w| w.thread != thread || w.turn != *turn);
            warnings.push(Warning {
                thread: thread.to_owned(),
                turn: turn.clone(),
                value,
            });
            if warnings.len() > 512 {
                warnings.remove(0);
            }
            recorded = crate::store::save(&self.paths.state_dir.join(WARNINGS), &*warnings).is_ok();
        }
        crate::runtime::append_log(
            &self.paths,
            "subscription.astra.top_p",
            json!({"account":id.get(..10),"topP":value,"afterOutput":late,"removed":removed,"warningSaved":recorded}),
        );
        removed
    }

    pub(crate) fn astra_warnings_for_thread(&self, thread: &str) -> HashMap<String, f64> {
        self.astra_warnings
            .lock()
            .unwrap()
            .iter()
            .filter(|w| w.thread == thread)
            .map(|w| (w.turn.clone(), w.value))
            .collect()
    }

    pub(super) fn load_astra_warnings(paths: &AccountPaths) -> Vec<Warning> {
        crate::store::load_or_quarantine(&paths.state_dir.join(WARNINGS))
    }
}
