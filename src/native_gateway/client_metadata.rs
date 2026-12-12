//! Verify what the native client actually loaded, rather than what our catalog
//! would offer now. Core flushes task_started and turn_context before inference.
use super::*;
use std::io::{Seek, SeekFrom};
use std::path::Path;

const TRACE_CHUNK: u64 = 1024 * 1024;
const TRACE_LIMIT: u64 = LIMIT as u64 + TRACE_CHUNK;
type RolloutPaths = HashMap<(PathBuf, String), PathBuf>;
static ROLLOUT_PATHS: OnceLock<Mutex<RolloutPaths>> = OnceLock::new();
type Evidence = (Option<Value>, Option<u64>);
type EvidenceCache = HashMap<(PathBuf, String, String), Evidence>;
static EVIDENCE: OnceLock<Mutex<EvidenceCache>> = OnceLock::new();

fn locate(root: &Path, thread: &str, depth: usize, remaining: &mut usize) -> Option<PathBuf> {
    if depth > 4 || *remaining == 0 {
        return None;
    }
    let mut entries: Vec<_> = fs::read_dir(root).ok()?.filter_map(Result::ok).collect();
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.file_name()));
    for entry in entries {
        if *remaining == 0 {
            break;
        }
        *remaining -= 1;
        let kind = entry.file_type().ok()?;
        if kind.is_file()
            && entry.file_name().to_str().is_some_and(|name| {
                name.starts_with("rollout-") && name.ends_with(&format!("-{thread}.jsonl"))
            })
        {
            return Some(entry.path());
        }
        if kind.is_dir()
            && let Some(path) = locate(&entry.path(), thread, depth + 1, remaining)
        {
            return Some(path);
        }
    }
    None
}

fn rollout(paths: &AccountPaths, thread: &str) -> anyhow::Result<PathBuf> {
    // IDs are used only as exact filename suffixes; never as arbitrary paths.
    uuid::Uuid::parse_str(thread).context("请求没有可核对的原生任务身份")?;
    let key = (paths.codex_home.clone(), thread.to_string());
    let cache = ROLLOUT_PATHS.get_or_init(Mutex::default);
    if let Some(path) = cache.lock().unwrap().get(&key).filter(|p| p.is_file()) {
        return Ok(path.clone());
    }
    let path = locate(&paths.codex_home.join("sessions"), thread, 0, &mut 30000)
        .context("找不到本任务的原生能力记录")?;
    let mut cache = cache.lock().unwrap();
    if cache.len() >= THREAD_ROUTE_LIMIT {
        cache.clear();
    }
    cache.insert(key, path.clone());
    Ok(path)
}

fn metadata(headers: &HeaderMap, body: &Value) -> Value {
    headers
        .get("x-codex-turn-metadata")
        .and_then(|v| v.to_str().ok())
        .or_else(|| body["client_metadata"]["x-codex-turn-metadata"].as_str())
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or(Value::Null)
}

fn read_evidence(
    paths: &AccountPaths,
    thread: &str,
    turn: &str,
    previous: &mut Option<String>,
) -> anyhow::Result<Evidence> {
    let mut file = fs::File::open(rollout(paths, thread)?)?;
    let mut end = file.metadata()?.len();
    let earliest = end.saturating_sub(TRACE_LIMIT);
    let mut context = None;
    let mut window = None;
    let mut carry = Vec::new();
    // Skip large image/tool records without holding or deserializing them. Only
    // short task_started/turn_context records crossing a boundary need a carry.
    while end > earliest {
        let start = end.saturating_sub(TRACE_CHUNK).max(earliest);
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        (&mut file).take(end - start).read_to_end(&mut bytes)?;
        bytes.extend_from_slice(&carry);
        let first_line_end = bytes.iter().position(|b| *b == b'\n');
        let complete = if start == 0 {
            &bytes[..]
        } else {
            &bytes[first_line_end.map_or(bytes.len(), |i| i + 1)..]
        };
        let text = String::from_utf8_lossy(complete);
        for line in text.lines().rev() {
            // Standalone manual compaction writes task_started without a
            // turn_context. Only an immediately adjacent successful completion
            // can establish continuity. A settings change breaks the chain.
            if window.is_some() {
                if let Ok(record) = serde_json::from_str::<Value>(line)
                    && record["type"] == "event_msg"
                    && record["payload"]["type"] == "task_complete"
                    && record["payload"]["error"].is_null()
                {
                    *previous = record["payload"]["turn_id"].as_str().map(str::to_owned);
                }
                return Ok((context, window));
            }
            if !line.contains("\"turn_context\"") && !line.contains("\"task_started\"") {
                continue;
            }
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let payload = &record["payload"];
            if record["type"] == "turn_context" && context.is_none() && payload["turn_id"] == turn {
                context = Some(json!({"model":payload["model"],"comp_hash":payload["comp_hash"]}));
            }
            if record["type"] == "event_msg"
                && payload["type"] == "task_started"
                && payload["turn_id"] == turn
            {
                window = payload["model_context_window"].as_u64();
            }
            if context.is_some() && window.is_some() {
                return Ok((context, window));
            }
        }
        carry = first_line_end
            .filter(|end| *end < 65536)
            .map(|end| bytes[..=end].to_vec())
            .unwrap_or_default();
        end = start;
    }
    Ok((context, window))
}

pub(super) fn verify(
    paths: &AccountPaths,
    models: &[Value],
    headers: &HeaderMap,
    body: &Value,
    allowed: &[&str],
) -> anyhow::Result<()> {
    let meta = metadata(headers, body);
    let thread = meta["thread_id"]
        .as_str()
        .or_else(|| body["client_metadata"]["thread_id"].as_str())
        .or_else(|| headers.get("thread-id").and_then(|v| v.to_str().ok()))
        .context("请求缺少原生任务身份")?;
    let turn = meta["turn_id"]
        .as_str()
        .or_else(|| body["client_metadata"]["turn_id"].as_str())
        .context("请求缺少本轮身份")?;
    uuid::Uuid::parse_str(turn).context("本轮身份无效")?;
    let compact = meta["request_kind"] == "compaction";
    let mut previous = None;
    let cache = EVIDENCE.get_or_init(Mutex::default);
    let key = (
        paths.codex_home.clone(),
        thread.to_string(),
        turn.to_string(),
    );
    let cached = cache.lock().unwrap().get(&key).cloned();
    let evidence = match cached {
        Some(evidence) => evidence,
        None => read_evidence(paths, thread, turn, &mut previous)?,
    };
    let (context, window) = evidence.clone();
    let actual_window = window.context("尚未取得本轮上下文窗口")?;
    let current_context = context.is_some();
    let mut context = context;
    if !current_context
        && actual_window == 258400
        && compact
        && meta["compaction"]["trigger"] == "manual"
        && meta["compaction"]["phase"] == "standalone_turn"
        && body["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|t| t["name"] == CODE_MODE_TOOL && t["type"] == "custom")
        })
        && let Some(id) = previous
        && let Some((Some(verified), prior_window)) = cache
            .lock()
            .unwrap()
            .get(&(key.0.clone(), key.1.clone(), id))
            .cloned()
        && prior_window == window
        && verified["model"] == body["model"]
    {
        context = Some(verified);
    }
    let has_context = context.is_some();
    // Core can compact inherited history before persisting its first turn
    // context. A non-default task_started window plus the checked tool policy
    // proves it did not take the 272k fallback. The ambiguous 258k case must wait
    // for the actual capability version, including for legitimate Astra models.
    let context = context
        .or_else(|| (compact && actual_window != 258400).then(|| json!({"model":body["model"]})))
        .context("尚未取得本轮模型能力记录")?;
    let actual_model = context["model"].as_str().context("本轮模型身份未知")?;
    anyhow::ensure!(
        allowed.contains(&actual_model),
        "能力记录不属于本次请求的模型"
    );
    if let Some(model) = meta["model"].as_str() {
        anyhow::ensure!(model == actual_model, "请求与本轮模型记录不一致");
    }
    let model = models
        .iter()
        .find(|m| m["slug"] == actual_model)
        .context("本轮模型不在已确认的能力目录中")?;
    let window = model["context_window"]
        .as_u64()
        .filter(|w| *w > 0)
        .context("模型目录缺少上下文窗口")?;
    let percent = model["effective_context_window_percent"]
        .as_u64()
        .unwrap_or(95);
    anyhow::ensure!((1..=100).contains(&percent), "模型目录的有效窗口比例无效");
    let effective = |window: u64| window.saturating_mul(percent) / 100;
    anyhow::ensure!(
        actual_window == effective(window)
            || model["max_context_window"]
                .as_u64()
                .is_some_and(|w| actual_window == effective(w)),
        "客户端实际窗口 {actual_window} 与已确认的模型能力不一致"
    );
    if !has_context {
        anyhow::ensure!(
            compact && actual_window != 258400,
            "首轮压缩缺少可确认的模型能力"
        );
    } else if let Some(hash) = model["comp_hash"].as_str().filter(|h| !h.is_empty()) {
        anyhow::ensure!(
            context["comp_hash"] == hash,
            "客户端未加载已确认的模型能力版本"
        );
    } else {
        // A genuine 272k model with an official comp_hash is allowed. Without
        // that evidence this exact value is indistinguishable from fallback.
        anyhow::ensure!(actual_window != 258400, "258k 窗口缺少可确认的模型能力版本");
    }
    if current_context {
        let mut cache = cache.lock().unwrap();
        if cache.len() >= THREAD_ROUTE_LIMIT {
            cache.clear();
        }
        cache.insert(key, evidence);
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn fixture(
    paths: &AccountPaths,
    thread: &str,
    model: &str,
    window: u64,
    hash: Option<&str>,
) -> Value {
    let turn = uuid::Uuid::new_v4().to_string();
    let dir = paths.codex_home.join("sessions/fixture");
    fs::create_dir_all(&dir).unwrap();
    let rows = [
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":turn,"model_context_window":window}}),
        json!({"type":"turn_context","payload":{"turn_id":turn,"model":model,"comp_hash":hash}}),
    ];
    fs::write(
        dir.join(format!("rollout-fixture-{thread}.jsonl")),
        rows.iter().map(|r| format!("{r}\n")).collect::<String>(),
    )
    .unwrap();
    json!({"thread_id":thread,"turn_id":turn})
}
