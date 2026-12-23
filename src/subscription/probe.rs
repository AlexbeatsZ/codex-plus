// Explicitly selected seats never fail over to another account during a test.
use super::*;
use crate::accounts::Usage;
use config::AccountReserve;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct ProbeSkipped(String);

fn eligible(usage: &Usage, reserve: &AccountReserve) -> anyhow::Result<()> {
    let rate = usage.rate_limit.as_ref().context("无法确认账户额度")?;
    if rate.allowed == Some(false) || rate.limit_reached == Some(true) {
        bail!("账户已达到额度上限");
    }
    match quota::evaluate(usage, reserve) {
        quota::ReserveStatus::Reserved(message) => bail!("{message}"),
        quota::ReserveStatus::Unknown => bail!("额度窗口信息不完整或已过期"),
        quota::ReserveStatus::Ready => {}
    }
    for window in quota::windows(usage) {
        if quota::remaining(window).context("无法确认剩余额度")? <= 0.0 {
            bail!("账户没有剩余额度");
        }
    }
    Ok(())
}

impl SubscriptionApi {
    async fn start_probe(
        &self,
        id: &str,
        body: &Value,
        batch: bool,
    ) -> anyhow::Result<(reqwest::Response, activation::ForegroundGuard)> {
        let model = body["model"].as_str().context("缺少模型")?;
        anyhow::ensure!(
            SubscriptionConfig::load(&self.paths)?.allows_model(id, model),
            "此账户未分配该模型"
        );
        let usage = self
            .fetch_usage(id)
            .await
            .map_err(|err| anyhow::anyhow!("无法读取实时额度，已停止该账户的测试（{err}）"))?;
        let config = SubscriptionConfig::load(&self.paths)?;
        anyhow::ensure!(config.allows_model(id, model), "账户模型已停用");
        if batch {
            anyhow::ensure!(
                config.account_order.iter().any(|seat| seat == id),
                "账户已退出参与列表"
            );
        }
        let reserve = config.account_reserves.get(id).cloned().unwrap_or_default();
        eligible(&usage, &reserve).map_err(|e| ProbeSkipped(e.to_string()))?;
        let activity = self
            .try_begin_foreground(id, reserve.enabled().then_some(&reserve))
            .map_err(|_| anyhow::anyhow!("无法确认保留额度"))?
            .context("账户接近保留额度且正在使用")?;
        let client = config.client()?;
        let response = self
            .authenticated_request(
                id,
                &client,
                &format!("{}/responses", self.native_base),
                NativeRequest::Probe(body),
            )
            .await?
            .context("账户凭据不可用")?;
        self.observe_headers_and_temporary(id, response.headers());
        Ok((response, activity))
    }

    pub(crate) async fn model_test_account(
        &self,
        id: &str,
        body: &Value,
    ) -> anyhow::Result<Vec<u8>> {
        let (response, _activity) = self.start_probe(id, body, false).await?;
        anyhow::ensure!(
            response.status().is_success(),
            "账户测试请求失败 HTTP {}",
            response.status().as_u16()
        );
        transport::read_bounded(response, 8 * 1024 * 1024).await
    }
}

mod astra;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protects_quota_even_without_a_configured_reserve() {
        let mut doc = json!({"rate_limit":{"allowed":true,"primary_window":{"used_percent":80,"limit_window_seconds":18000},"secondary_window":{"used_percent":95,"limit_window_seconds":604800}}});
        let check = |v: &Value, r: &AccountReserve| {
            eligible(&serde_json::from_value(v.clone()).unwrap(), r).is_ok()
        };
        let none = AccountReserve::default();
        assert!(check(&doc, &none));
        assert!(!check(
            &doc,
            &AccountReserve {
                long_term_percent: Some(5),
                ..Default::default()
            }
        ));
        doc["rate_limit"]["primary_window"]["used_percent"] = json!(100);
        assert!(!check(&doc, &none));
        doc["rate_limit"]["primary_window"]["used_percent"] = Value::Null;
        assert!(!check(&doc, &none));
        assert!(!check(&json!({}), &none));
    }
}
