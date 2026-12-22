// Each source runs sequentially. A job shares its randomized questions across
// all sources and is the only active job for this bridge.
mod cli;
mod engine;
#[cfg(test)]
mod tests;
use super::{BridgeService, MODEL_TEST_HISTORY_LIMIT, required_provider_id, required_record_id};
use crate::providers::ProviderStore;
use anyhow::{Context as _, bail, ensure};
use engine::Engine;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

fn now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

struct Plan {
    sources: Vec<Vec<(usize, Value)>>,
    rounds: usize,
    effort: String,
    count: usize,
}

impl Plan {
    fn parse(payload: &Value) -> anyhow::Result<Self> {
        let targets = payload["targets"]
            .as_array()
            .context("请选择账户或 API 和模型")?;
        let rounds = payload
            .get("rounds")
            .map_or(Some(1), Value::as_u64)
            .context("测试轮数无效")?;
        ensure!(
            (1..=10).contains(&rounds)
                && !targets.is_empty()
                && targets.len() * rounds as usize <= 64,
            "每次最多 64 个来源 × 模型 × 轮次组合"
        );
        ensure!(
            payload.get("probeCount").is_none_or(|v| v == 3),
            "Dubias 每轮需要 3 条探针"
        );
        let effort = payload
            .get("effort")
            .map_or(Some("high"), Value::as_str)
            .context("推理强度无效")?;
        ensure!(matches!(effort, "low" | "high"), "推理强度无效");
        let mut groups = std::collections::BTreeMap::<_, Vec<_>>::new();
        let mut unique = std::collections::HashSet::new();
        for (i, t) in targets.iter().enumerate() {
            let id = match t["kind"].as_str() {
                Some("account") => required_record_id(t)?,
                Some("api") => required_provider_id(t)?,
                _ => bail!("测试来源无效"),
            };
            let model = t["modelId"]
                .as_str()
                .filter(|s| !s.is_empty() && !s.starts_with('-') && s.len() <= 256)
                .context("模型 ID 无效")?;
            let key = format!("{}:{id}", t["kind"]);
            ensure!(unique.insert((key.clone(), model)), "测试目标重复");
            groups.entry(key).or_default().push((i, t.clone()));
        }
        Ok(Self {
            sources: groups.into_values().collect(),
            rounds: rounds as usize,
            effort: effort.into(),
            count: targets.len(),
        })
    }
}

impl BridgeService {
    fn reserve_job(&self, plan: &Plan) -> anyhow::Result<Value> {
        let mut slot = self.model_test_jobs.lock().unwrap();
        ensure!(
            !slot.as_ref().is_some_and(|j| j["state"] == "running"),
            "已有模型测试正在进行"
        );
        let job = json!({"jobId":uuid::Uuid::new_v4().to_string(),"state":"running","createdAt":now(),
            "targetCount":plan.count,"total":plan.count*3*plan.rounds,"done":0});
        *slot = Some(job.clone());
        Ok(job)
    }
    pub(super) async fn model_test_start(&self, payload: Value) -> anyhow::Result<Value> {
        let plan = Plan::parse(&payload)?;
        let job = self.reserve_job(&plan)?;
        let reply = json!({"status":"accepted","jobId":job["jobId"]});
        let service = self.clone();
        tokio::spawn(async move {
            service.finish_job(plan, job).await;
        });
        Ok(reply)
    }
    pub(super) async fn model_test(&self, payload: Value) -> anyhow::Result<Value> {
        let plan = Plan::parse(&payload)?;
        let job = self.reserve_job(&plan)?;
        let service = self.clone();
        // Keep running if an older synchronous client disconnects.
        Ok(tokio::spawn(async move { service.finish_job(plan, job).await }).await?)
    }
    async fn finish_job(&self, plan: Plan, mut job: Value) -> Value {
        let service = self.clone();
        let tested = tokio::spawn(async move { service.collect_samples(plan).await }).await;
        let result = match tested.context("后台采样任务中断").and_then(|r| r) {
            Ok(value) => value,
            Err(e) => json!({"status":"failed","message":e.to_string()}),
        };
        job["result"] = result.clone();
        job["state"] = json!(if result["status"] == "ok" {
            "completed"
        } else {
            "failed"
        });
        job["completedAt"] = json!(now());
        job["done"] = job["total"].clone();
        if result["status"] == "ok" {
            let mut history = self.model_test_history.lock().unwrap();
            history.insert(0, job.clone());
            history.truncate(MODEL_TEST_HISTORY_LIMIT);
            if crate::store::save(
                &self.paths.state_dir.join("model-test-history.json"),
                &*history,
            )
            .is_err()
            {
                job["warning"] = json!("历史写入磁盘失败，结果仅在本次运行中可用");
            }
        }
        *self.model_test_jobs.lock().unwrap() = Some(job);
        result
    }
    pub(super) fn model_test_detail(&self, payload: Value) -> anyhow::Result<Value> {
        let id = payload["jobId"].as_str().context("缺少任务 ID")?;
        self.model_test_history
            .lock()
            .unwrap()
            .iter()
            .find(|j| j["jobId"] == id)
            .cloned()
            .context("找不到测试记录")
    }
    pub(super) fn model_test_status(&self, payload: Value) -> anyhow::Result<Value> {
        if let Some(job) = self
            .model_test_jobs
            .lock()
            .unwrap()
            .as_ref()
            .filter(|j| j["jobId"] == payload["jobId"])
        {
            return Ok(job.clone());
        }
        self.model_test_detail(payload)
    }
    pub(super) fn model_test_history(&self) -> anyhow::Result<Value> {
        let running = self
            .model_test_jobs
            .lock()
            .unwrap()
            .iter()
            .filter(|j| j["state"] == "running")
            .cloned()
            .collect::<Vec<_>>();
        let history = self
            .model_test_history
            .lock()
            .unwrap()
            .iter()
            .map(|j| {
                let result = &j["result"];
                json!({
                    "jobId": j["jobId"], "completedAt": j["completedAt"],
                    "targetCount": j["targetCount"], "canRescore": result["questions"].is_array(),
                    "rounds": result["rounds"], "effort": result["effort"]
                })
            })
            .collect::<Vec<_>>();
        Ok(json!({"status":"ok","running":running,"history":history}))
    }
    pub(super) async fn model_test_rescore(&self, payload: Value) -> anyhow::Result<Value> {
        let mut entry = self.model_test_detail(payload)?;
        ensure!(
            entry["result"]["questions"].is_array(),
            "旧记录只有回答预览，无法重算"
        );
        Engine::new()?.score(&mut entry["result"]).await?;
        entry["result"]
            .as_object_mut()
            .unwrap()
            .remove("scoreError");
        Ok(entry)
    }
    async fn collect_samples(&self, plan: Plan) -> anyhow::Result<Value> {
        let engine = Engine::new()?;
        let questions = engine.run(json!({"generate":plan.rounds})).await?;
        let prompts: Vec<&str> = questions
            .as_array()
            .context("无效的探针组")?
            .iter()
            .filter_map(Value::as_array)
            .flatten()
            .filter_map(|q| q["prompt"].as_str())
            .collect();
        ensure!(prompts.len() == plan.rounds * 3, "探针生成失败");
        let templates = crate::native_gateway::known_templates(self.paths());
        let exe = cli::executable().ok();
        let ctx = Context {
            root: engine.0.path(),
            templates: &templates,
            exe: exe.as_deref(),
            effort: &plan.effort,
            prompts: &prompts,
        };
        let ctx = &ctx;
        let mut results = stream::iter(plan.sources)
            .map(|group| async move {
                let mut rows = Vec::new();
                for (i, t) in group {
                    rows.push((i, self.test_target(t, ctx).await));
                }
                rows
            })
            .buffer_unordered(4)
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        results.sort_by_key(|r| r.0);
        let mut result = json!({"status":"ok","probeCount":3,"questions":questions,"effort":plan.effort,
            "rounds":plan.rounds,"results":results.into_iter().map(|(_,r)|r).collect::<Vec<_>>()});
        if let Err(e) = engine.score(&mut result).await {
            result["scoreError"] = json!(e.to_string());
        }
        Ok(result)
    }
    async fn test_target(&self, t: Value, ctx: &Context<'_>) -> Value {
        let started = Instant::now();
        let mut probes = Vec::new();
        let mut status = "ok";
        let model = t["modelId"].as_str().unwrap();
        let account = t["kind"] == "account";
        let mut message = None;
        for (k, prompt) in ctx.prompts.iter().enumerate() {
            let start = Instant::now();
            let task = async {
                if account {
                    let id = required_record_id(&t)?;
                    ensure!(
                        crate::native_gateway::subscription_template_ready(ctx.templates, model),
                        "缺少完整的官方模型目录，未发送探针"
                    );
                    let template = crate::native_gateway::find_template(ctx.templates, model)
                        .context("模型不可用")?;
                    let body = cli::build(
                        ctx.root,
                        ctx.exe.context("缺少配套的桌面 Codex CLI")?,
                        template,
                        prompt,
                        ctx.effort,
                    )
                    .await?;
                    let bytes = self
                        .apis
                        .subscription
                        .model_test_account(&id, &body)
                        .await?;
                    parse_stream(&bytes)
                } else {
                    self.external_probe(&required_provider_id(&t)?, model, prompt)
                        .await
                }
            };
            let response = tokio::time::timeout(Duration::from_secs(240), task)
                .await
                .context("本条探针超过 240 秒")
                .and_then(|v| v);
            let elapsed = start.elapsed().as_millis();
            match response {
                Ok((text, reported)) => probes.push(
                    json!({"status":"ok","text":text,"reportedModel":reported,"latencyMs":elapsed}),
                ),
                Err(err) => {
                    let reason = err.to_string();
                    status = if k > 0 {
                        "partial"
                    } else if err.is::<crate::subscription::ProbeSkipped>() {
                        "skipped"
                    } else {
                        "failed"
                    };
                    message = Some(reason.clone());
                    probes.push(json!({"status":status,"message":reason,"latencyMs":elapsed}));
                }
            }
            if let Some(j) = self.model_test_jobs.lock().unwrap().as_mut() {
                let step = if message.is_some() {
                    ctx.prompts.len() - k
                } else {
                    1
                };
                j["done"] = json!(j["done"].as_u64().unwrap_or(0) + step as u64);
            }
            if message.is_some() {
                break;
            }
        }
        json!({"status":status,"key":t["key"],"kind":t["kind"],"label":t["label"],"modelId":model,"message":message,
        "probes":probes,"latencyMs":started.elapsed().as_millis(),"effort":if account{Some(ctx.effort)}else{None}})
    }
    async fn external_probe(
        &self,
        id: &str,
        model: &str,
        prompt: &str,
    ) -> anyhow::Result<(String, Option<String>)> {
        let profile = ProviderStore::load(self.paths())?
            .providers
            .into_iter()
            .find(|p| {
                p.id == id && p.enabled && p.models.iter().any(|m| m.visible && m.model_id == model)
            })
            .context("外接 API 或模型不可用")?;
        let client = crate::net::external_client()?;
        let request = json!({"model":model,"input":[{"role":"user","content":prompt}],"stream":false,"max_output_tokens":4096});
        let proxy = crate::protocol_proxy::open_provider_responses_request(
            &client,
            &profile,
            request.clone(),
            None,
            "/v1/responses",
        )
        .await
        .context("外接 API 连接失败")?
        .upstream;
        ensure!(
            (200..300).contains(&proxy.status_code),
            "外接 API 请求失败 HTTP {}",
            proxy.status_code
        );
        let mut stream = proxy.response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.context("外接 API 响应读取失败")?;
            ensure!(
                bytes.len() + chunk.len() <= 8 * 1024 * 1024,
                "外接 API 回答过大"
            );
            bytes.extend_from_slice(&chunk);
        }
        let (_, normalized) = crate::protocol_proxy::provider_non_stream_response(
            proxy.wire_api,
            proxy.status_code,
            &proxy.content_type,
            &bytes,
            &request,
        )?;
        parse_answer(&serde_json::from_slice(&normalized)?)
    }
}
struct Context<'a> {
    root: &'a Path,
    templates: &'a [Value],
    exe: Option<&'a Path>,
    effort: &'a str,
    prompts: &'a [&'a str],
}

fn parse_stream(bytes: &[u8]) -> anyhow::Result<(String, Option<String>)> {
    let mut completed = None;
    let mut done = String::new();
    for data in std::str::from_utf8(bytes)?
        .lines()
        .filter_map(|l| l.trim().strip_prefix("data:").map(str::trim))
    {
        if data == "[DONE]" || data.is_empty() {
            continue;
        }
        let event: Value = serde_json::from_str(data)?;
        match event["type"].as_str() {
            Some("response.completed") => completed = Some(event["response"].clone()),
            Some("response.output_text.done") => {
                done.push_str(event["text"].as_str().unwrap_or_default())
            }
            Some("error" | "response.failed" | "response.incomplete") => bail!("上游未完成探针"),
            Some("response.output_item.added" | "response.output_item.done") => ensure!(
                matches!(
                    event["item"]["type"].as_str(),
                    Some("reasoning" | "message")
                ),
                "探针包含工具调用"
            ),
            _ => {}
        }
    }
    let mut response = completed.context("未收到完整回答")?;
    if !done.is_empty() {
        response["output_text"] = json!(done)
    }
    parse_answer(&response)
}

fn parse_answer(response: &Value) -> anyhow::Result<(String, Option<String>)> {
    ensure!(
        response["status"].is_null() || response["status"] == "completed",
        "回答未完整生成"
    );
    let items = response["output"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    ensure!(
        items
            .iter()
            .all(|i| matches!(i["type"].as_str(), Some("reasoning" | "message"))),
        "探针包含工具调用"
    );
    let text = response["output_text"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| {
            items
                .iter()
                .filter(|i| i["type"] == "message")
                .filter_map(|i| i["content"].as_array())
                .flatten()
                .filter_map(|i| i["text"].as_str())
                .collect::<Vec<_>>()
                .join(" ")
        });
    ensure!(
        !text.trim().is_empty() && text.len() <= 32768,
        "探针为空或超过长度限制"
    );
    Ok((text, response["model"].as_str().map(str::to_owned)))
}
