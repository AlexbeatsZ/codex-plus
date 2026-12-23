// Explicitly selected seats never fail over to another account during a test.
use super::*;

impl SubscriptionApi {
    async fn start_probe(
        &self,
        id: &str,
        body: &Value,
        batch: bool,
    ) -> anyhow::Result<(reqwest::Response, activation::ForegroundGuard)> {
        let model = body["model"].as_str().context("缺少模型")?;
        let config = SubscriptionConfig::load(&self.paths)?;
        anyhow::ensure!(config.allows_model(id, model), "此账户未分配该模型");
        if batch {
            anyhow::ensure!(
                config.account_order.iter().any(|seat| seat == id),
                "账户已退出参与列表"
            );
        }
        // Explicit tests track activity but never query usage or apply pool reserves.
        let activity = self.begin_foreground(id);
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
