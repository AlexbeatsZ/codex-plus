use std::io::Read as _;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::Context as _;
use futures_util::{
    FutureExt,
    future::{BoxFuture, join_all},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::accounts::{AccountPaths, AccountVault};
use crate::integrations::ApiIntegrations;
use crate::providers::{
    DiscoverRequest, ProviderModel, ProviderProfile, ProviderStore, SaveRequest,
};
use crate::subscription::SubscriptionConfig;

const MODEL_TEST_HISTORY_LIMIT: usize = 50;

#[derive(Clone)]
pub struct BridgeService {
    paths: Arc<AccountPaths>,
    pub apis: ApiIntegrations,
    model_test_jobs: Arc<Mutex<HashMap<String, Value>>>,
    model_test_history: Arc<Mutex<Vec<Value>>>,
}

impl BridgeService {
    pub fn new(paths: AccountPaths) -> Self {
        let history_path = paths.state_dir.join("model-test-history.json");
        let history = crate::store::load_or_quarantine::<Vec<Value>>(&history_path);
        Self {
            apis: ApiIntegrations::new(paths.clone()),
            paths: Arc::new(paths),
            model_test_jobs: Arc::new(Mutex::new(HashMap::new())),
            model_test_history: Arc::new(Mutex::new(history.into_iter().take(MODEL_TEST_HISTORY_LIMIT).collect::<Vec<_>>())),
        }
    }

    pub fn paths(&self) -> &AccountPaths {
        self.paths.as_ref()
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

    async fn model_test(&self, payload: Value) -> anyhow::Result<Value> {
        self.run_model_test_payload(payload).await
    }

    async fn model_test_start(&self, payload: Value) -> anyhow::Result<Value> {
        let targets = payload.get("targets").and_then(Value::as_array).ok_or_else(|| anyhow::anyhow!("请至少选择一个 API 或账户模型"))?;
        if targets.is_empty() { anyhow::bail!("请至少选择一个 API 或账户模型"); }
        if targets.len() > 64 { anyhow::bail!("一次最多测试 64 个来源 × 模型组合"); }
        let job_id = uuid::Uuid::new_v4().to_string();
        let created_at = unix_ms();
        let job = json!({"jobId":job_id,"state":"running","createdAt":created_at,"updatedAt":created_at,"targetCount":targets.len()});
        self.model_test_jobs.lock().unwrap().insert(job_id.clone(), job);
        let service = self.clone();
        let job_payload = payload;
        let job_id_for_task = job_id.clone();
        tokio::spawn(async move {
            let result = service.run_model_test_payload(job_payload).await;
            let (state, response) = match result {
                Ok(value) => ("completed", value),
                Err(error) => ("failed", json!({"status":"failed","message":error.to_string()})),
            };
            let finished_at = unix_ms();
            let mut job = service.model_test_jobs.lock().unwrap().get(&job_id_for_task).cloned().unwrap_or_else(|| json!({"jobId":job_id_for_task}));
            job["state"] = Value::String(state.to_string());
            job["updatedAt"] = json!(finished_at);
            job["result"] = response.clone();
            service.model_test_jobs.lock().unwrap().insert(job_id_for_task.clone(), job.clone());
            if state == "completed" {
                let mut history = service.model_test_history.lock().unwrap();
                let entry = json!({"jobId":job_id_for_task,"createdAt":job["createdAt"],"completedAt":finished_at,"targetCount":job["targetCount"],"result":response});
                history.insert(0, entry);
                history.truncate(MODEL_TEST_HISTORY_LIMIT);
                let _ = crate::store::save(&service.paths.state_dir.join("model-test-history.json"), &*history);
            }
        });
        Ok(json!({"status":"accepted","jobId":job_id,"createdAt":created_at}))
    }

    fn model_test_status(&self, payload: Value) -> anyhow::Result<Value> {
        let job_id = payload.get("jobId").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or_else(|| anyhow::anyhow!("缺少模型测试任务 ID"))?;
        self.model_test_jobs.lock().unwrap().get(job_id).cloned().ok_or_else(|| anyhow::anyhow!("模型测试任务不存在或已重启丢失"))
    }

    fn model_test_history(&self) -> anyhow::Result<Value> {
        let history = self.model_test_history.lock().unwrap().clone();
        let jobs = self.model_test_jobs.lock().unwrap().values().cloned().filter(|job| job["state"] == "running").collect::<Vec<_>>();
        Ok(json!({"status":"ok","history":history,"running":jobs}))
    }

    async fn run_model_test_payload(&self, payload: Value) -> anyhow::Result<Value> {
        let targets = payload
            .get("targets")
            .and_then(Value::as_array)
            .ok_or_else(|| anyhow::anyhow!("请至少选择一个 API 或账户模型"))?;
        if targets.is_empty() {
            anyhow::bail!("请至少选择一个 API 或账户模型");
        }
        if targets.len() > 64 {
            anyhow::bail!("一次最多测试 64 个来源 × 模型组合");
        }
        let probe_count = payload
            .get("probeCount")
            .and_then(Value::as_u64)
            .unwrap_or(3)
            .clamp(1, 3) as usize;
        let mut jobs: Vec<BoxFuture<'static, anyhow::Result<Value>>> = Vec::new();
        for target in targets {
            let kind = target["kind"].as_str().unwrap_or_default().to_string();
            let model_id = target["modelId"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_string();
            if model_id.is_empty() {
                continue;
            }
            let label = target["label"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or(&model_id)
                .to_string();
            let target_key = target["key"].as_str().unwrap_or(&model_id).to_string();
            if kind == "account" {
                let record_id = target["recordId"].as_str().unwrap_or_default().to_string();
                if record_id.is_empty() {
                    continue;
                }
                let subscription = self.apis.subscription.clone();
                jobs.push(
                    async move {
                        run_account_model_test(
                            subscription,
                            target_key,
                            label,
                            record_id,
                            model_id,
                            probe_count,
                        )
                        .await
                    }
                    .boxed(),
                );
            } else if kind == "api" {
                let provider_id = target["providerId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                let profile = ProviderStore::load(self.paths())?
                    .providers
                    .into_iter()
                    .find(|provider| provider.id == provider_id)
                    .ok_or_else(|| anyhow::anyhow!("API 配置不存在或已删除"))?;
                let model = profile
                    .models
                    .iter()
                    .find(|model| model.model_id == model_id)
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("所选模型不存在或已删除"))?;
                let client = crate::net::external_client()?;
                jobs.push(
                    async move {
                        run_external_model_test(
                            client,
                            profile,
                            model,
                            target_key,
                            label,
                            probe_count,
                        )
                        .await
                    }
                    .boxed(),
                );
            }
        }
        if jobs.is_empty() {
            anyhow::bail!("没有可测试的模型");
        }
        let results = join_all(jobs)
            .await
            .into_iter()
            .map(|result| match result {
                Ok(value) => value,
                Err(error) => json!({"status":"failed", "message":error.to_string()}),
            })
            .collect::<Vec<_>>();
        Ok(json!({"status":"ok", "probeCount":probe_count, "results":results}))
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

const MODEL_TEST_PROMPTS: &[&str] = &[
    "你正在参与模型行为指纹测试。请只输出 317 个整数，每个整数都在 1 到 355 之间。数字之间用单个空格分隔。不要输出标题、解释、Markdown、代码块、序号或其他字符。不要排序，不要递增，不要去重。",
    "请完成一次无语义数字序列测试。只返回 331 个整数，范围为 1 到 355，使用空格分隔。不要解释，不要换成列表，不要输出前缀或后缀，不要排序或去重。",
    "请直接生成 309 个 1 到 355 之间的整数，用空格分隔。输出必须只有数字和空格，不要 Markdown，不要说明，不要按顺序排列，也不要重复删除。",
];

async fn run_external_model_test(
    client: reqwest::Client,
    profile: ProviderProfile,
    model: ProviderModel,
    key: String,
    label: String,
    probe_count: usize,
) -> anyhow::Result<Value> {
    let started = Instant::now();
    let probes = join_all((0..probe_count).map(|index| {
        let client = client.clone();
        let profile = profile.clone();
        let model = model.clone();
        async move {
            let prompt = MODEL_TEST_PROMPTS[index].to_string();
            let request = json!({
                "model": model.model_id,
                "input": [{"role":"user", "content": prompt}],
                "stream": false,
                "max_output_tokens": 1200
            });
            let probe_started = Instant::now();
            let proxy = crate::protocol_proxy::open_provider_responses_request(
                &client,
                &profile,
                request.clone(),
                None,
                "/v1/responses",
            )
            .await?;
            let status_code = proxy.upstream.status_code;
            let content_type = proxy.upstream.content_type.clone();
            let wire_api = proxy.upstream.wire_api;
            let bytes = proxy.upstream.response.bytes().await?;
            let (_, normalized) = crate::protocol_proxy::provider_non_stream_response(
                wire_api,
                status_code,
                &content_type,
                &bytes,
                &request,
            )?;
            if !(200..300).contains(&status_code) {
                let value: Value = serde_json::from_slice(&normalized).unwrap_or(Value::Null);
                let message = value
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .or_else(|| value.get("message").and_then(Value::as_str))
                    .unwrap_or("上游 API 拒绝了模型测试请求");
                return Ok(json!({
                    "status":"failed",
                    "statusCode":status_code,
                    "message":message,
                    "latencyMs":probe_started.elapsed().as_millis()
                }));
            }
            let response: Value =
                serde_json::from_slice(&normalized).context("模型测试响应不是有效 JSON")?;
            let text = response_text(&response);
            Ok(probe_result(
                &text,
                status_code,
                probe_started.elapsed().as_millis(),
            ))
        }
    }))
    .await;
    Ok(target_result(
        key,
        label,
        model.model_id,
        probes,
        started.elapsed().as_millis(),
    ))
}

async fn run_account_model_test(
    subscription: crate::subscription::SubscriptionApi,
    key: String,
    label: String,
    record_id: String,
    model_id: String,
    probe_count: usize,
) -> anyhow::Result<Value> {
    let started = Instant::now();
    let probes = join_all((0..probe_count).map(|index| {
        let subscription = subscription.clone();
        let record_id = record_id.clone();
        let model_id = model_id.clone();
        async move {
            let probe_started = Instant::now();
            match subscription
                .model_test_account(&record_id, &model_id, MODEL_TEST_PROMPTS[index])
                .await
            {
                Ok(text) => Ok(probe_result(
                    &text,
                    200,
                    probe_started.elapsed().as_millis(),
                )),
                Err(error) => Ok(json!({
                    "status":"failed",
                    "message":error.to_string(),
                    "latencyMs":probe_started.elapsed().as_millis()
                })),
            }
        }
    }))
    .await;
    Ok(target_result(
        key,
        label,
        model_id,
        probes,
        started.elapsed().as_millis(),
    ))
}

fn response_text(response: &Value) -> String {
    if let Some(text) = response.get("output_text").and_then(Value::as_str) {
        return text.to_string();
    }
    response
        .get("output")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("content").and_then(Value::as_array))
        .flatten()
        .filter_map(|item| {
            item.get("text")
                .and_then(Value::as_str)
                .or_else(|| item.get("output_text").and_then(Value::as_str))
        })
        .collect::<Vec<_>>()
        .join("")
}

fn unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default()
}

fn probe_result(text: &str, status_code: u16, latency_ms: u128) -> Value {
    let numbers = text
        .split(|character: char| !character.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u16>().ok())
        .collect::<Vec<_>>();
    let valid = numbers
        .iter()
        .filter(|number| (1..=355).contains(&**number))
        .count();
    let mut unique = std::collections::BTreeSet::new();
    let mut histogram = vec![0_u32; 355];
    for number in numbers
        .iter()
        .copied()
        .filter(|number| (1..=355).contains(number))
    {
        unique.insert(number);
        histogram[(number - 1) as usize] += 1;
    }
    let histogram_bytes = serde_json::to_vec(&histogram).unwrap_or_default();
    let sequence_bytes = serde_json::to_vec(&numbers).unwrap_or_default();
    let histogram_hash = format!("{:x}", Sha256::digest(histogram_bytes));
    let sequence_hash = format!("{:x}", Sha256::digest(sequence_bytes));
    json!({
        "status":"ok",
        "statusCode":status_code,
        "latencyMs":latency_ms,
        "totalNumbers":numbers.len(),
        "validNumbers":valid,
        "uniqueNumbers":unique.len(),
        "validRate":if numbers.is_empty() { 0.0 } else { valid as f64 / numbers.len() as f64 },
        "histogramHash":histogram_hash,
        "sequenceHash":sequence_hash,
        "preview":text.chars().take(240).collect::<String>(),
        "sampleNumbers":numbers.iter().copied().filter(|number| (1..=355).contains(number)).take(512).collect::<Vec<_>>()
    })
}

fn target_result(
    key: String,
    label: String,
    model_id: String,
    probes: Vec<anyhow::Result<Value>>,
    latency_ms: u128,
) -> Value {
    let mut probes = probes
        .into_iter()
        .map(|probe| match probe {
            Ok(value) => value,
            Err(error) => json!({"status":"failed", "message":error.to_string()}),
        })
        .collect::<Vec<_>>();
    let ok = probes
        .iter()
        .filter(|probe| probe["status"] == "ok")
        .count();
    let hashes = probes
        .iter()
        .filter(|probe| probe["status"] == "ok")
        .map(|probe| probe["sequenceHash"].as_str().unwrap_or_default())
        .collect::<Vec<_>>();
    let stable = hashes.len() >= 2 && hashes.windows(2).all(|pair| pair[0] == pair[1]);
    let mut dubias_samples = Vec::new();
    let fingerprints = probes
        .iter_mut()
        .filter_map(|probe| {
            let samples = probe["sampleNumbers"]
                .as_array()?
                .iter()
                .filter_map(Value::as_u64)
                .map(|value| value as u16)
                .collect::<Vec<_>>();
            if samples.len() >= 80 {
                dubias_samples.push(samples.clone());
            }
            let result = classify_model_fingerprint(&samples);
            probe.as_object_mut()?.remove("sampleNumbers");
            result
        })
        .collect::<Vec<_>>();
    let fingerprint = summarize_fingerprints(&fingerprints);
    let dubias_fingerprint = summarize_dubias_fingerprint(&dubias_samples, &model_id);
    json!({
        "status":if ok == probes.len() { "ok" } else { "partial" },
        "key":key,
        "label":label,
        "modelId":model_id,
        "latencyMs":latency_ms,
        "successfulProbes":ok,
        "fingerprintStable":stable,
        "fingerprint":fingerprint,
        "dubiasFingerprint":dubias_fingerprint,
        "probes":probes
    })
}

fn dubias_bank() -> &'static Value {
    static BANK: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    BANK.get_or_init(|| {
        let mut decoder = flate2::read::GzDecoder::new(include_bytes!("data/dubias_unified_bank.json.gz").as_slice());
        let mut bytes = Vec::new();
        decoder
            .read_to_end(&mut bytes)
            .expect("bundled Dubias bank is readable");
        serde_json::from_slice(&bytes).expect("bundled Dubias bank is valid JSON")
    })
}

fn mean(values: &[f64]) -> f64 {
    values.iter().sum::<f64>() / values.len().max(1) as f64
}

fn standardize(values: &[f64]) -> Vec<f64> {
    let center = mean(values);
    let variance = mean(&values.iter().map(|value| (value - center).powi(2)).collect::<Vec<_>>());
    let scale = variance.sqrt().max(1e-12);
    values.iter().map(|value| (value - center) / scale).collect()
}

fn dot(left: &[f64], right: &[f64]) -> f64 {
    left.iter().zip(right).map(|(a, b)| a * b).sum()
}

fn normalize(values: &[f64]) -> Vec<f64> {
    let scale = dot(values, values).sqrt().max(1e-12);
    values.iter().map(|value| value / scale).collect()
}

fn subtract_basis(values: &[f64], basis: &[Vec<f64>]) -> Vec<f64> {
    let coefficients = basis.iter().map(|row| dot(values, row)).collect::<Vec<_>>();
    values
        .iter()
        .enumerate()
        .map(|(index, value)| {
            value
                - basis
                    .iter()
                    .enumerate()
                    .map(|(row, vector)| coefficients[row] * vector[index])
                    .sum::<f64>()
        })
        .collect()
}

fn json_vector(value: &Value) -> Option<Vec<f64>> {
    value
        .as_array()?
        .iter()
        .map(Value::as_f64)
        .collect::<Option<Vec<_>>>()
}

fn json_matrix(value: &Value) -> Option<Vec<Vec<f64>>> {
    value
        .as_array()?
        .iter()
        .map(json_vector)
        .collect::<Option<Vec<_>>>()
}

fn json_tensor(value: &Value) -> Option<Vec<Vec<Vec<f64>>>> {
    value
        .as_array()?
        .iter()
        .map(json_matrix)
        .collect::<Option<Vec<_>>>()
}

fn dubias_hellinger_feature(samples: &[u16]) -> Vec<f64> {
    let mut counts = vec![0.5; 355];
    for value in samples.iter().copied().filter(|value| (1..=355).contains(value)) {
        counts[(value - 1) as usize] += 1.0;
    }
    let total = counts.iter().sum::<f64>();
    counts.iter().map(|value| (value / total).sqrt()).collect()
}

fn dubias_ordered_block_feature(samples: &[u16]) -> Vec<f64> {
    let base = samples.len() / 4;
    let remainder = samples.len() % 4;
    let mut pieces = Vec::with_capacity(74);
    let mut start = 0;
    for block in 0..4 {
        let size = base + usize::from(block < remainder);
        let mut bins = vec![0.5; 16];
        for value in &samples[start..start + size] {
            let index = ((((u32::from(*value) - 1) as f64 / 355.0) * 16.0).floor() as usize).min(15);
            bins[index] += 1.0;
        }
        let total = bins.iter().sum::<f64>();
        pieces.extend(bins.into_iter().map(|value| (value / total).sqrt()));
        start += size;
    }
    let mut last_digits = vec![0.5; 10];
    for value in samples {
        last_digits[(*value as usize) % 10] += 1.0;
    }
    let total = last_digits.iter().sum::<f64>();
    pieces.extend(last_digits.into_iter().map(|value| (value / total).sqrt()));
    pieces
}

fn dubias_feature_scores(samples: &[u16]) -> Option<Vec<f64>> {
    if samples.len() < 80 {
        return None;
    }
    let robust = dubias_bank()["robust"].as_object()?;
    let hellinger = robust.get("hellinger")?.as_object()?;
    let ordered = robust.get("ordered_blocks")?.as_object()?;

    let h_mean = json_vector(hellinger.get("feature_mean")?)?;
    let h_scale = json_vector(hellinger.get("feature_scale")?)?;
    let h_basis = json_matrix(hellinger.get("nuisance_basis")?)?;
    let h_centroids = json_matrix(hellinger.get("centroids")?)?;
    let h_feature = dubias_hellinger_feature(samples);
    let h_centered = h_feature
        .iter()
        .enumerate()
        .map(|(i, value)| (value - h_mean[i]) / h_scale[i])
        .collect::<Vec<_>>();
    let h_unit = normalize(&subtract_basis(&h_centered, &h_basis));
    let marginal = standardize(
        &h_centroids
            .iter()
            .map(|centroid| dot(&h_unit, centroid))
            .collect::<Vec<_>>(),
    );

    let o_mean = json_vector(ordered.get("feature_mean")?)?;
    let o_scale = json_vector(ordered.get("feature_scale")?)?;
    let o_basis = json_matrix(ordered.get("nuisance_basis")?)?;
    let o_centroids = json_matrix(ordered.get("centroids")?)?;
    let o_environment = json_tensor(ordered.get("environment_centroids")?)?;
    let o_feature = dubias_ordered_block_feature(samples);
    let o_centered = o_feature
        .iter()
        .enumerate()
        .map(|(i, value)| (value - o_mean[i]) / o_scale[i])
        .collect::<Vec<_>>();
    let o_raw = normalize(&o_centered);
    let environment_scores = o_environment
        .iter()
        .map(|centroids| centroids.iter().map(|centroid| dot(&o_raw, centroid)).collect::<Vec<_>>())
        .collect::<Vec<_>>();
    let template = standardize(
        &(0..o_centroids.len())
            .map(|model| {
                environment_scores
                    .iter()
                    .map(|scores| scores[model])
                    .fold(f64::NEG_INFINITY, f64::max)
            })
            .collect::<Vec<_>>(),
    );
    let o_projected = normalize(&subtract_basis(&o_centered, &o_basis));
    let nuisance = standardize(
        &o_centroids
            .iter()
            .map(|centroid| dot(&o_projected, centroid))
            .collect::<Vec<_>>(),
    );
    let ordered_scores = standardize(
        &template
            .iter()
            .zip(&nuisance)
            .map(|(template, nuisance)| 0.5 * template + 0.5 * nuisance)
            .collect::<Vec<_>>(),
    );
    let weight = ordered.get("weight")?.as_f64().unwrap_or(0.0);
    Some(
        marginal
            .iter()
            .zip(&ordered_scores)
            .map(|(marginal, ordered)| (1.0 - weight) * marginal + weight * ordered)
            .collect(),
    )
}

fn summarize_dubias_fingerprint(samples: &[Vec<u16>], expected_model: &str) -> Value {
    if samples.is_empty() {
        return json!({"status":"INSUFFICIENT", "validProbes":0});
    }
    let scores = samples
        .iter()
        .filter_map(|sample| dubias_feature_scores(sample))
        .collect::<Vec<_>>();
    if scores.is_empty() {
        return json!({"status":"INSUFFICIENT", "validProbes":0});
    }
    let model_count = scores[0].len();
    let aggregate = (0..model_count)
        .map(|index| mean(&scores.iter().map(|row| row[index]).collect::<Vec<_>>()))
        .collect::<Vec<_>>();
    let mut order = (0..model_count).collect::<Vec<_>>();
    order.sort_by(|left, right| aggregate[*right].total_cmp(&aggregate[*left]));
    let models = dubias_bank()["models"].as_array().expect("Dubias model list is an array");
    let candidates = order
        .iter()
        .take(5)
        .filter_map(|index| {
            Some(json!({
                "model": models.get(*index)?.get("id")?.as_str()?,
                "displayName": models.get(*index)?.get("display_name")?.as_str()?,
                "score": aggregate[*index]
            }))
        })
        .collect::<Vec<_>>();
    let best = candidates.first().cloned().unwrap_or(Value::Null);
    let model = best.get("model").and_then(Value::as_str);
    json!({
        "status":"RANKED",
        "model":model,
        "expectedModel":expected_model,
        "expectedModelMatch":model == Some(expected_model),
        "validProbes":scores.len(),
        "candidates":candidates,
        "method":"dubias-robust-bank-v1"
    })
}

fn fingerprint_bank() -> &'static Value {
    static BANK: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    BANK.get_or_init(|| {
        serde_json::from_str(include_str!("data/model_fingerprint_bank.json"))
            .expect("bundled model fingerprint bank is valid JSON")
    })
}

fn model_fingerprint_features(samples: &[u16]) -> Vec<f64> {
    fn histogram(values: &[u16]) -> Vec<f64> {
        let mut counts = vec![0.5_f64; 355];
        for value in values
            .iter()
            .copied()
            .filter(|value| (1..=355).contains(value))
        {
            counts[(value - 1) as usize] += 1.0;
        }
        let total = counts.iter().sum::<f64>();
        counts.into_iter().map(|count| count / total).collect()
    }
    fn ending_histogram(values: &[u16]) -> Vec<f64> {
        let mut counts = vec![0.5_f64; 10];
        for value in values
            .iter()
            .copied()
            .filter(|value| (1..=355).contains(value))
        {
            counts[(value % 10) as usize] += 1.0;
        }
        let total = counts.iter().sum::<f64>();
        counts.into_iter().map(|count| count / total).collect()
    }
    let mut features = histogram(samples)
        .into_iter()
        .map(|value| value / 3.0)
        .collect::<Vec<_>>();
    for index in 0..4 {
        let start = index * samples.len() / 4;
        let end = (index + 1) * samples.len() / 4;
        features.extend(
            histogram(&samples[start..end])
                .into_iter()
                .map(|value| value / 12.0),
        );
    }
    features.extend(
        ending_histogram(samples)
            .into_iter()
            .map(|value| value / 3.0),
    );
    features
}

fn classify_model_fingerprint(samples: &[u16]) -> Option<Value> {
    if samples.len() < 512 {
        return None;
    }
    let samples = &samples[..512];
    let features = model_fingerprint_features(samples);
    let mut accepted = Vec::new();
    for model in fingerprint_bank()["models"].as_array()?.iter() {
        let profile = model["profiles"]
            .as_array()?
            .iter()
            .find(|profile| profile["sampleCount"] == 512)?;
        let centroid = profile["centroid"].as_array()?;
        let variance = profile["variance"].as_array()?;
        if centroid.len() != features.len() || variance.len() != features.len() {
            continue;
        }
        let mut squared = 0.0;
        let mut mahalanobis_squared = 0.0;
        for index in 0..features.len() {
            let delta = features[index].sqrt() - centroid[index].as_f64()?.sqrt();
            squared += delta * delta;
            mahalanobis_squared += delta * delta / variance[index].as_f64()?.max(1e-8);
        }
        let hellinger = (squared / 2.0).sqrt();
        let mahalanobis = mahalanobis_squared.sqrt();
        if hellinger <= profile["maxHellinger"].as_f64()?
            && mahalanobis <= profile["maxMahalanobis"].as_f64()?
        {
            let probabilities = model["integerProbabilities"].as_array()?;
            let mut log_likelihood = 0.0;
            for value in samples.iter().copied() {
                log_likelihood += probabilities[(value - 1) as usize]
                    .as_f64()?
                    .max(1e-12)
                    .ln();
            }
            accepted.push((
                model["id"].as_str()?.to_string(),
                log_likelihood,
                hellinger,
                mahalanobis,
            ));
        }
    }
    accepted.sort_by(|left, right| right.1.total_cmp(&left.1));
    if accepted.is_empty() {
        return Some(json!({"status":"UNKNOWN_MODEL","model":null,"candidates":[]}));
    }
    let best = &accepted[0];
    let candidates = accepted
        .iter()
        .filter(|candidate| best.1 - candidate.1 < 8.2)
        .map(|candidate| candidate.0.clone())
        .collect::<Vec<_>>();
    let status = if candidates.len() == 1 {
        "IDENTIFIED"
    } else {
        "INCONCLUSIVE"
    };
    Some(json!({
        "status":status,
        "model":if status == "IDENTIFIED" { json!(best.0) } else { Value::Null },
        "candidates":candidates,
        "hellinger":best.2,
        "mahalanobis":best.3
    }))
}

fn summarize_fingerprints(results: &[Value]) -> Value {
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    let mut candidates = std::collections::BTreeSet::<String>::new();
    for result in results {
        if let Some(model) = result["model"].as_str() {
            *counts.entry(model.to_string()).or_default() += 1;
        }
        if let Some(items) = result["candidates"].as_array() {
            for item in items.iter().filter_map(Value::as_str) {
                candidates.insert(item.to_string());
            }
        }
    }
    let winner = counts
        .iter()
        .max_by_key(|(_, count)| *count)
        .map(|(model, count)| (model.clone(), *count));
    let status = if let Some((_, count)) = &winner {
        if *count * 2 > results.len() {
            "IDENTIFIED"
        } else {
            "INCONCLUSIVE"
        }
    } else if results
        .iter()
        .any(|result| result["status"] == "UNKNOWN_MODEL")
    {
        "UNKNOWN_MODEL"
    } else {
        "INCONCLUSIVE"
    };
    json!({"status":status,"model":winner.map(|(model, _)| model),"candidates":candidates.into_iter().collect::<Vec<_>>(),"probes":results})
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
    fn dubias_bank_contains_gpt_6_3_astra() {
        let models = dubias_bank()["models"].as_array().expect("models array");
        assert!(models.iter().any(|model| model["id"] == "gpt-6.3-astra"));
        let samples = (1..=300).map(|value| value as u16).collect::<Vec<_>>();
        assert_eq!(dubias_feature_scores(&samples).map(|scores| scores.len()), Some(models.len()));
    }

    #[test]
    fn ids_are_strictly_validated() {
        assert!(required_record_id(&json!({"recordId": "a".repeat(64)})).is_ok());
        assert!(required_record_id(&json!({"recordId": ""})).is_err());
        assert!(required_record_id(&json!({"recordId": "bad\nvalue"})).is_err());
    }
}
