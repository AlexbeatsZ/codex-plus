use std::sync::{Arc, Mutex};

use anyhow::Context as _;
use serde_json::{Value, json};

#[path = "model_test/mod.rs"]
mod model_test;

use crate::accounts::{AccountPaths, AccountVault};
use crate::integrations::ApiIntegrations;
use crate::providers::{DiscoverRequest, SaveRequest};
use crate::subscription::SubscriptionConfig;

const MODEL_TEST_HISTORY_LIMIT: usize = 50;

#[derive(Clone)]
pub struct BridgeService {
    paths: Arc<AccountPaths>,
    pub apis: ApiIntegrations,
    chat_bridge: crate::chat_bridge::ChatBridge,
    model_test_jobs: Arc<Mutex<Option<Value>>>,
    model_test_history: Arc<Mutex<Vec<Value>>>,
}

impl From<ApiIntegrations> for BridgeService {
    fn from(apis: ApiIntegrations) -> Self {
        let paths = apis.paths().clone();
        let history_path = paths.state_dir.join("model-test-history.json");
        let history = crate::store::load_or_quarantine::<Vec<Value>>(&history_path);
        Self {
            apis,
            paths: Arc::new(paths),
            chat_bridge: crate::chat_bridge::ChatBridge::default(),
            model_test_jobs: Arc::default(),
            model_test_history: Arc::new(Mutex::new(
                history
                    .into_iter()
                    .take(MODEL_TEST_HISTORY_LIMIT)
                    .collect::<Vec<_>>(),
            )),
        }
    }
}

impl BridgeService {
    pub fn new(paths: AccountPaths) -> Self {
        ApiIntegrations::new(paths).into()
    }

    pub fn paths(&self) -> &AccountPaths {
        self.paths.as_ref()
    }

    pub fn chat_bridge(&self) -> &crate::chat_bridge::ChatBridge {
        &self.chat_bridge
    }

    pub async fn handle(&self, path: &str, payload: Value) -> Value {
        let result = match path {
            "/accounts/list" => self.list().await,
            "/accounts/activity" => {
                let (ids, official) = self.apis.subscription.quota_activity();
                let tasks = self
                    .apis
                    .subscription
                    .active_task_counts(&payload["activeThreads"], &ids);
                Ok(json!({
                    "status": "ok", "recordIds": ids, "official": official > 0, "officialTasks": official,
                    "activeTasks": tasks
                }))
            }
            "/answers/account" => self.answer_account(payload),
            "/accounts/usage" => self.usage(payload).await,
            "/accounts/astra-check" => self.astra_check(payload).await,
            "/accounts/reset-credits" => self.reset_credits(payload).await,
            "/accounts/reset-credits/consume" => self.consume_reset_credit(payload).await,
            "/accounts/reset-credits/rules/list" => Ok(self.apis.automation.list_rules()),
            "/accounts/reset-credits/rules/set" => self.set_reset_credit_rule(payload),
            "/automation/auto-continue/get" => Ok(self.apis.automation.get_auto_continue()),
            "/automation/auto-continue/set" => self.set_auto_continue(payload),
            "/automation/auto-continue/claim" => self.apis.automation.claim_continue(
                payload["threadId"].as_str().unwrap_or_default(),
                payload["turnId"].as_str().unwrap_or_default(),
            ),
            "/automation/status" => self.automation_status(payload).await,
            "/accounts/import" => self.import(payload).await,
            "/accounts/rename" => self.rename(payload).await,
            "/accounts/delete" => self.delete(payload).await,
            "/accounts/switch" => self.switch(payload).await,
            "/accounts/web-login" => self.web_login().await,
            "/api-providers/subscription/get" => self.apis.subscription.view(),
            "/api-providers/subscription/save" => {
                match serde_json::from_value::<SubscriptionConfig>(payload) {
                    Ok(config) => self.apis.subscription.save(config),
                    Err(_) => Err(anyhow::anyhow!("账户池配置参数无效")),
                }
            }
            "/api-providers/subscription/discover" => {
                match serde_json::from_value::<SubscriptionConfig>(payload) {
                    Ok(config) => self.apis.subscription.discover(config).await,
                    Err(_) => Err(anyhow::anyhow!("账户池模型发现参数无效")),
                }
            }
            "/api-providers/list" => self.api_list().await,
            "/api-providers/discover" => self.api_discover(payload).await,
            "/api-providers/save" => self.api_save(payload).await,
            "/api-providers/delete" => self.api_delete(payload).await,
            "/api-providers/catalog" => self.api_catalog().await,
            "/model-test/run" => self.model_test(payload).await,
            "/model-test/start" => self.model_test_start(payload).await,
            "/model-test/status" => self.model_test_status(payload),
            "/model-test/history" => self.model_test_history(),
            "/model-test/detail" => self.model_test_detail(payload),
            "/model-test/rescore" => self.model_test_rescore(payload).await,
            "/chat-bridge/event" => Ok(self.chat_bridge.handle_event(payload)),
            _ => Err(anyhow::anyhow!("未知的 codex-plus 请求")),
        };
        match result {
            Ok(value) => value,
            Err(error) => {
                crate::runtime::append_log(
                    self.paths(),
                    "bridge.request.failed",
                    json!({"path": path, "message": error.to_string()}),
                );
                json!({"status": "failed", "message": error.to_string()})
            }
        }
    }

    async fn list(&self) -> anyhow::Result<Value> {
        let paths = self.paths.as_ref().clone();
        let accounts = tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .list_accounts()
                .map_err(anyhow::Error::from)
        })
        .await
        .context("账户读取任务失败")??;
        let (quota_in_use, official) = self.apis.subscription.quota_activity();
        let tasks = self
            .apis
            .subscription
            .active_task_counts(&Value::Null, &quota_in_use);
        let accounts: Vec<Value> = accounts
            .into_iter()
            .map(|account| {
                let count = tasks.get(&account.record_id).copied().unwrap_or(0)
                    + if account.active { official } else { 0 };
                let mut value = serde_json::to_value(account)?;
                value["quotaInUse"] = Value::Bool(count > 0);
                value["activeTasks"] = json!(count);
                Ok(value)
            })
            .collect::<serde_json::Result<_>>()?;
        let rules = self.apis.automation.list_rules();
        let subscription = self.apis.subscription.pool_snapshot().ok();
        Ok(json!({
            "status": "ok",
            "accounts": accounts,
            "resetCreditRules": rules["rules"],
            "subscription": subscription,
        }))
    }

    async fn astra_check(&self, payload: Value) -> anyhow::Result<Value> {
        let id = required_record_id(&payload)?;
        self.apis
            .subscription
            .astra_check(&id, payload["batch"] == true)
            .await
    }

    async fn usage(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let usage = self.apis.subscription.fetch_usage(&record_id).await?;
        Ok(json!({"status": "ok", "recordId": record_id, "usage": usage}))
    }

    fn answer_account(&self, payload: Value) -> anyhow::Result<Value> {
        let thread_id = payload
            .get("threadId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| {
                !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
            })
            .ok_or_else(|| anyhow::anyhow!("回答任务 ID 无效"))?;

        let route = crate::native_gateway::route_for_thread(self.paths(), thread_id);
        let record_id = match route.as_deref() {
            Some(route) if crate::subscription::is_pool_route(route) => {
                self.apis.subscription.account_for_thread(thread_id)
            }
            Some(route) if crate::providers::is_managed_route(route) => None,
            _ => {
                let paths = self.paths.as_ref().clone();
                AccountVault::new(paths)
                    .list_accounts()?
                    .into_iter()
                    .find(|account| account.active)
                    .map(|account| account.record_id)
            }
        };

        let accounts = if let Some(record_id) = record_id {
            let paths = self.paths.as_ref().clone();
            AccountVault::new(paths)
                .list_accounts()?
                .into_iter()
                .filter(|account| account.record_id == record_id)
                .map(|account| {
                    display_account_name(account.alias.as_deref(), account.name.as_deref())
                })
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        Ok(json!({"status":"ok", "accounts":accounts}))
    }

    async fn reset_credits(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let credits = AccountVault::new(self.paths.as_ref().clone())
            .fetch_reset_credits(&record_id)
            .await?;
        let rules = self.apis.automation.list_rules();
        Ok(
            json!({"status": "ok", "recordId": record_id, "resetCredits": credits, "resetCreditRules": rules["rules"]}),
        )
    }

    async fn consume_reset_credit(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let credit_id = payload
            .get("creditId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if credit_id.is_some_and(|id| id.len() > 200 || id.chars().any(char::is_control)) {
            anyhow::bail!("重置卡 ID 无效");
        }
        let redeem_request_id = payload
            .get("redeemRequestId")
            .and_then(Value::as_str)
            .and_then(|value| uuid::Uuid::parse_str(value.trim()).ok())
            .ok_or_else(|| anyhow::anyhow!("缺少有效的重置请求 ID"))?
            .to_string();
        let outcome = AccountVault::new(self.paths.as_ref().clone())
            .consume_reset_credit(&record_id, credit_id, &redeem_request_id)
            .await?;
        self.apis.automation.on_manual_reset_consumed(
            &record_id,
            credit_id,
            &outcome,
            &self.apis.subscription,
        );
        crate::runtime::append_log(
            self.paths(),
            "accounts.reset_credit.consumed",
            json!({
                "recordId": record_id,
                "creditId": credit_id,
                "redeemRequestId": redeem_request_id,
                "code": outcome.get("code"),
            }),
        );
        Ok(json!({"status": "ok", "recordId": record_id, "outcome": outcome}))
    }

    fn set_reset_credit_rule(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let credit_id = payload
            .get("creditId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("缺少重置卡 ID"))?
            .to_string();
        if credit_id.len() > 200 || credit_id.chars().any(char::is_control) {
            anyhow::bail!("重置卡 ID 无效");
        }
        let expires_at = payload
            .get("expiresAt")
            .and_then(crate::automation::parse_timestamp_seconds);
        let on_short_exhausted = payload
            .get("onShortExhausted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let on_long_exhausted = payload
            .get("onLongExhausted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.apis.automation.set_rule(
            record_id,
            credit_id,
            expires_at,
            on_short_exhausted,
            on_long_exhausted,
        )
    }

    fn set_auto_continue(&self, payload: Value) -> anyhow::Result<Value> {
        let thread_id = payload
            .get("threadId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("缺少任务 ID"))?
            .to_string();
        if thread_id.len() > 128 || thread_id.chars().any(char::is_control) {
            anyhow::bail!("任务 ID 无效");
        }
        let enabled = payload
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.apis.automation.set_auto_continue(thread_id, enabled)
    }

    async fn automation_status(&self, payload: Value) -> anyhow::Result<Value> {
        let check_official = payload
            .get("checkOfficial")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let check_pool = payload
            .get("checkPool")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Ok(self
            .apis
            .automation
            .status(&self.apis.subscription, check_official, check_pool)
            .await)
    }

    async fn import(&self, payload: Value) -> anyhow::Result<Value> {
        let contents = payload
            .get("authContents")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("请输入 auth.json 内容"))?
            .as_bytes()
            .to_vec();
        let paths = self.paths.as_ref().clone();
        let account = tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .import_auth(&contents)
                .map_err(anyhow::Error::from)
        })
        .await
        .context("账户导入任务失败")??;
        Ok(json!({"status": "ok", "account": account}))
    }

    async fn switch(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let paths = self.paths.as_ref().clone();
        let validate_id = record_id.clone();
        tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .validate_switch(&validate_id)
                .map_err(anyhow::Error::from)
        })
        .await
        .context("账户切换验证任务失败")??;
        crate::runtime::queue_switch(self.paths(), &record_id)?;
        Ok(json!({
            "status": "accepted",
            "recordId": record_id,
            "message": "正在切换账户并重新启动 Codex…"
        }))
    }

    async fn delete(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let paths = self.paths.as_ref().clone();
        let delete_id = record_id.clone();
        tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .delete_account(&delete_id)
                .map_err(anyhow::Error::from)
        })
        .await
        .context("账户删除任务失败")??;
        Ok(json!({"status": "ok", "recordId": record_id}))
    }

    async fn rename(&self, payload: Value) -> anyhow::Result<Value> {
        let record_id = required_record_id(&payload)?;
        let alias = payload.get("alias").and_then(Value::as_str).map(str::trim);
        if let Some(alias) = alias
            && (alias.chars().count() > 80 || alias.chars().any(char::is_control))
        {
            anyhow::bail!("账户别名无效");
        }
        let paths = self.paths.as_ref().clone();
        let rename_id = record_id.clone();
        let rename_alias = alias.map(str::to_string);
        let account = tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .rename_account(&rename_id, rename_alias.as_deref())
                .map_err(anyhow::Error::from)
        })
        .await
        .context("账户别名保存任务失败")??;
        Ok(json!({"status": "ok", "recordId": record_id, "account": account}))
    }

    async fn web_login(&self) -> anyhow::Result<Value> {
        let paths = self.paths.as_ref().clone();
        tokio::task::spawn_blocking(move || {
            AccountVault::new(paths)
                .validate_web_login()
                .map_err(anyhow::Error::from)
        })
        .await
        .context("网页登录验证任务失败")??;
        crate::runtime::queue_web_login(self.paths())?;
        Ok(json!({
            "status": "accepted",
            "message": "正在保存当前账户并重新启动到登录页面…"
        }))
    }

    async fn api_list(&self) -> anyhow::Result<Value> {
        Ok(json!({"status":"ok", "providers":self.apis.list()?}))
    }

    async fn api_discover(&self, payload: Value) -> anyhow::Result<Value> {
        let request: DiscoverRequest =
            serde_json::from_value(payload).context("模型发现参数无效")?;
        self.apis.discover_external(request).await
    }

    async fn api_save(&self, payload: Value) -> anyhow::Result<Value> {
        let request: SaveRequest = serde_json::from_value(payload).context("API 保存参数无效")?;
        let apis = self.apis.clone();
        let (id, providers) =
            tokio::task::spawn_blocking(move || apis.save_external(request)).await??;
        Ok(json!({"status":"ok", "providerId":id, "providers":providers}))
    }

    async fn api_delete(&self, payload: Value) -> anyhow::Result<Value> {
        let id = required_provider_id(&payload)?;
        let apis = self.apis.clone();
        let providers = tokio::task::spawn_blocking(move || apis.delete_external(&id)).await??;
        Ok(json!({"status":"ok", "providers":providers}))
    }

    async fn api_catalog(&self) -> anyhow::Result<Value> {
        Ok(json!({"status":"ok", "models":self.apis.catalog_checked()?}))
    }
}

fn required_record_id(payload: &Value) -> anyhow::Result<String> {
    let value = payload
        .get("recordId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("缺少账户记录 ID"))?;
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        anyhow::bail!("账户记录 ID 无效");
    }
    Ok(value.to_string())
}

fn display_account_name(alias: Option<&str>, name: Option<&str>) -> String {
    let alias = alias.map(str::trim).filter(|value| !value.is_empty());
    let name = name.map(str::trim).filter(|value| !value.is_empty());
    match (alias, name) {
        (Some(alias), Some(name)) => format!("{alias} ({name})"),
        (Some(alias), _) => alias.to_owned(),
        (None, Some(name)) => name.to_owned(),
        (None, None) => "未命名账户".to_owned(),
    }
}

fn required_provider_id(payload: &Value) -> anyhow::Result<String> {
    let id = payload
        .get("providerId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| anyhow::anyhow!("缺少 API ID"))?;
    if id.len() > 80 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        anyhow::bail!("API ID 无效");
    }
    Ok(id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_strictly_validated() {
        assert!(required_record_id(&json!({"recordId": "a".repeat(64)})).is_ok());
        assert!(required_record_id(&json!({"recordId": ""})).is_err());
        assert!(required_record_id(&json!({"recordId": "bad\nvalue"})).is_err());
    }
}
