//! Verify what the native client actually loaded, rather than what our catalog
//! would offer now. Core flushes task_started and turn_context before inference.
use super::*;
use std::io::{Seek, SeekFrom};
use std::ops::ControlFlow;
use std::path::Path;

const TRACE_CHUNK: u64 = 1024 * 1024;
const TRACE_LIMIT: u64 = LIMIT as u64 + TRACE_CHUNK;
const SESSION_META_LIMIT: u64 = 512 * 1024;
const MAX_FORK_DEPTH: usize = 2;
const MAX_HISTORY_LINKS: usize = 32;
type Evidence = (PathBuf, Option<Value>, Option<u64>);
type EvidenceCache = HashMap<(PathBuf, String, String), Evidence>;
static EVIDENCE: OnceLock<Mutex<EvidenceCache>> = OnceLock::new();

// A resumed paginated thread may start a new rollout after any turn. Only
// cache verified evidence per turn, never a single path for the whole thread.
fn locate(
    root: &Path,
    thread: &str,
    depth: usize,
    remaining: &mut usize,
    accept: &mut impl FnMut(&Path) -> bool,
) -> Option<PathBuf> {
    if depth > 4 || *remaining == 0 {
        return None;
    }
    let mut entries: Vec<_> = fs::read_dir(root).ok()?.filter_map(Result::ok).collect();
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.file_name()));
    let suffix = format!("-{thread}");
    for entry in entries {
        if *remaining == 0 {
            break;
        }
        *remaining -= 1;
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_file() {
            let name = entry.file_name();
            let Some(stem) = name
                .to_str()
                .and_then(|n| n.strip_prefix("rollout-"))
                .and_then(|n| n.strip_suffix(".jsonl"))
            else {
                continue;
            };
            let segmented = stem.rsplit_once('_').is_some_and(|(base, id)| {
                base.ends_with(&suffix) && id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()
            });
            let path = entry.path();
            if (stem.ends_with(&suffix)
                || (segmented && session_meta(&path).is_some_and(|m| m["id"] == thread)))
                && accept(&path)
            {
                return Some(path);
            }
        }
        if kind.is_dir()
            && let Some(path) = locate(&entry.path(), thread, depth + 1, remaining, accept)
        {
            return Some(path);
        }
    }
    None
}

fn rollout(
    paths: &AccountPaths,
    thread: &str,
    mut accept: impl FnMut(&Path) -> bool,
) -> anyhow::Result<PathBuf> {
    uuid::Uuid::parse_str(thread).context("请求没有可核对的原生任务身份")?;
    locate(
        &paths.codex_home.join("sessions"),
        thread,
        0,
        &mut 30000,
        &mut accept,
    )
    .context("未找到当前任务本轮的会话记录")
}

// The native client can split metadata between the header and its body mirror.
// Never choose one identity for routing and a different one for the rollout.
pub(crate) fn metadata(headers: &HeaderMap, body: &Value) -> anyhow::Result<Value> {
    let client = &body["client_metadata"];
    let mut merged = json!({});
    let mut merge = |key: &str, value: &Value| -> anyhow::Result<()> {
        if value.is_null() || value.as_str().is_some_and(|s| s.trim().is_empty()) {
            return Ok(());
        }
        anyhow::ensure!(
            merged[key].is_null() || merged[key] == *value,
            "请求的 {key} 标识冲突，请求未发送"
        );
        merged[key] = value.clone();
        Ok(())
    };
    for header in headers.get_all("thread-id") {
        merge("thread_id", &json!(header.to_str()?))?;
    }
    for key in ["thread_id", "turn_id"] {
        merge(key, &client[key])?;
    }
    const KEY: &str = "x-codex-turn-metadata";
    for raw in headers
        .get_all(KEY)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .chain(client[KEY].as_str())
    {
        let Ok(meta) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        for key in [
            "thread_id",
            "turn_id",
            "model",
            "request_kind",
            "compaction",
        ] {
            merge(key, &meta[key])?;
        }
    }
    Ok(merged)
}

fn scan_rollout_tail(
    path: &Path,
    prefix: Option<(u64, u64)>,
    budget: &mut u64,
    mut visitor: impl FnMut(&str) -> ControlFlow<()>,
) -> anyhow::Result<()> {
    let mut file = fs::File::open(path)?;
    let mut end = file.metadata()?.len();
    let mut boundary = None;
    if let Some((offset, ordinal)) = prefix {
        anyhow::ensure!(offset > 0 && offset <= end, "会话历史字节边界无效");
        end = offset;
        boundary = Some(ordinal);
    }
    let earliest = end.saturating_sub(*budget);
    let mut carry = Vec::new();
    // Skip large image/tool records without holding or deserializing them. Only
    // short control records crossing a chunk boundary need a carry.
    while end > earliest {
        let start = end.saturating_sub(TRACE_CHUNK).max(earliest);
        *budget -= end - start;
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        (&mut file).take(end - start).read_to_end(&mut bytes)?;
        if let Some(ordinal) = boundary.take() {
            let tail = bytes.strip_suffix(b"\n").context("会话历史边界不完整")?;
            let last = tail.rsplit(|b| *b == b'\n').next().unwrap_or_default();
            let row: Value = serde_json::from_slice(last).context("会话历史末行无效")?;
            anyhow::ensure!(
                row["ordinal"].as_u64().and_then(|n| n.checked_add(1)) == Some(ordinal),
                "会话历史序号不匹配"
            );
        }
        bytes.extend_from_slice(&carry);
        let first_line_end = bytes.iter().position(|b| *b == b'\n');
        let complete = if start == 0 {
            &bytes[..]
        } else {
            &bytes[first_line_end.map_or(bytes.len(), |i| i + 1)..]
        };
        let text = String::from_utf8_lossy(complete);
        for line in text.lines().rev() {
            if visitor(line).is_break() {
                return Ok(());
            }
        }
        carry = first_line_end
            .filter(|end| *end < 65536)
            .map(|end| bytes[..=end].to_vec())
            .unwrap_or_default();
        end = start;
    }
    Ok(())
}

fn read_evidence(paths: &AccountPaths, thread: &str, turn: &str) -> anyhow::Result<Evidence> {
    let mut context = None;
    let mut window = None;
    let mut failure = None;
    let mut remaining = TRACE_LIMIT;
    let path = rollout(paths, thread, |path| {
        // Never assemble the window and the model from different segments.
        let mut found = false;
        if remaining == 0 {
            failure = Some(anyhow::anyhow!("本轮会话记录超出扫描范围"));
            return true;
        }
        let result = scan_rollout_tail(path, None, &mut remaining, |line| {
            if !line.contains("\"turn_context\"") && !line.contains("\"task_started\"") {
                return ControlFlow::Continue(());
            }
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                return ControlFlow::Continue(());
            };
            let payload = &record["payload"];
            if record["type"] == "turn_context" && context.is_none() && payload["turn_id"] == turn {
                context = Some(json!({"model":payload["model"],"comp_hash":payload["comp_hash"]}));
            }
            if record["type"] == "event_msg"
                && payload["type"] == "task_started"
                && payload["turn_id"] == turn
            {
                found = true;
                window = payload["model_context_window"].as_u64();
                return ControlFlow::Break(());
            }
            ControlFlow::Continue(())
        });
        failure = result.err();
        failure.is_some() || found || context.is_some()
    })?;
    if let Some(error) = failure {
        return Err(error);
    }
    Ok((path, context, window))
}

fn settings_keep_model(payload: &Value, expected_model: &str) -> bool {
    let Some(settings) = payload.get("thread_settings") else {
        return false;
    };
    if settings["model"].as_str() != Some(expected_model) {
        return false;
    }
    if let Some(collab_model) = settings["collaboration_mode"]["settings"]["model"].as_str()
        && collab_model != expected_model
    {
        return false;
    }
    true
}

fn session_header(path: &Path) -> Option<Value> {
    let file = fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(SESSION_META_LIMIT).read_to_end(&mut buf).ok()?;
    let line_end = buf.iter().position(|b| *b == b'\n').unwrap_or(buf.len());
    let record: Value = serde_json::from_slice(&buf[..line_end]).ok()?;
    if record["type"] != "session_meta" {
        return None;
    }
    Some(record)
}

fn session_meta(path: &Path) -> Option<Value> {
    Some(session_header(path)?["payload"].take())
}

// In paginated rollouts history_base.thread_id can identify a physical
// segment, not another conversation. Never read the abandoned suffix of a
// retried turn, or select an arbitrary older file for the logical thread.
fn previous_segment(
    paths: &AccountPaths,
    thread: &str,
    path: &Path,
) -> anyhow::Result<Option<(PathBuf, (u64, u64))>> {
    let Some(header) = session_header(path) else {
        return Ok(None);
    };
    let meta = &header["payload"];
    let base = &meta["history_base"];
    if meta["history_mode"] != "paginated"
        || base.is_null()
        || base["thread_id"] == meta["forked_from_id"] && !meta["forked_from_id"].is_null()
    {
        return Ok(None);
    }
    let id = base["thread_id"].as_str().context("缺少前段身份")?;
    uuid::Uuid::parse_str(id).context("前段身份无效")?;
    let ordinal = base["end_ordinal_exclusive"]
        .as_u64()
        .context("缺少历史序号")?;
    let offset = base["end_byte_offset"].as_u64().context("缺少历史边界")?;
    anyhow::ensure!(
        meta["id"] == thread && header["ordinal"] == ordinal && id != thread,
        "会话历史引用无效"
    );
    let suffix = format!("-{thread}_{id}");
    let prev = rollout(paths, thread, |p| {
        p.file_stem()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.ends_with(&suffix))
    })?;
    let h = session_header(&prev).context("无法读取会话历史头")?;
    anyhow::ensure!(
        h["payload"]["id"] == thread
            && h["payload"]["history_mode"] == "paginated"
            && h["ordinal"].as_u64().is_some_and(|n| n < ordinal),
        "会话历史链不连续"
    );
    Ok(Some((prev, (offset, ordinal))))
}

// Only the official slug and its exact subscription route can be equivalent.
// Do not use labels, shared hashes alone or arbitrary third-party routes.
fn subscription_peer<'a>(models: &'a [Value], model: &Value) -> Option<&'a str> {
    let slug = model["slug"].as_str()?;
    if model["tool_mode"] != "code_mode_only" {
        return None;
    }
    models.iter().find_map(|candidate| {
        let other = candidate["slug"].as_str()?;
        let (official, pool) = if crate::subscription::is_pool_route(slug) {
            (other, slug)
        } else {
            (slug, other)
        };
        (!is_managed_route(official)
            && crate::subscription::route_id(official) == pool
            && [
                "context_window",
                "max_context_window",
                "effective_context_window_percent",
                "comp_hash",
                "tool_mode",
                "supports_search_tool",
                "auto_compact_token_limit",
            ]
            .iter()
            .all(|key| model[*key] == candidate[*key]))
        .then_some(other)
    })
}

fn read_fork_parent(path: &Path) -> Option<String> {
    let meta = session_meta(path)?;
    // Forks point history_base at the parent. A continuation pointing back
    // to the child itself cannot establish the absence of earlier child turns.
    if !meta["history_base"].is_null()
        && meta["history_base"]["thread_id"] != meta["forked_from_id"]
    {
        return None;
    }
    meta["forked_from_id"]
        .as_str()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .map(str::to_owned)
}

/// For 258400-window compactions that run before the current turn persists its
/// `turn_context` (standalone manual compaction or `pre_turn` auto-compaction),
/// verify continuity from the most recent successful turn in the same thread—or
/// the fork parent when this child thread has not completed a turn yet.
/// Any model/window change, conflicting `turn_context`, or unverified settings
/// record breaks continuity.
fn find_continuity_evidence(
    paths: &AccountPaths,
    thread: &str,
    anchor: Option<(&str, &Path)>,
    expected_model: &str,
    peer: Option<&str>,
    expected_window: u64,
    expected_hash: &str,
    require_selection: bool,
    depth: usize,
) -> anyhow::Result<Option<Value>> {
    if depth > MAX_FORK_DEPTH {
        return Ok(None);
    }
    let (skip_after_turn, mut path) = match anchor {
        Some((turn, path)) => (Some(turn), path.to_owned()),
        None => (None, rollout(paths, thread, |_| true)?),
    };
    let mut seen_anchor = skip_after_turn.is_none();
    let mut prior_turn: Option<String> = None;
    let mut prior_context: Option<Value> = None;
    let mut prior_window: Option<u64> = None;
    let mut broken = false;
    let mut selected = false;
    let accepts_model = |slug: &Value, selected: bool| {
        slug == expected_model || (selected && peer.is_some_and(|s| slug == s))
    };

    let mut budget = TRACE_LIMIT;
    let mut prefix = None;
    for hop in 0..=MAX_HISTORY_LINKS {
        let length = prefix.map_or(fs::metadata(&path)?.len(), |(offset, _)| offset);
        let complete_scan = length <= budget;
        scan_rollout_tail(&path, prefix, &mut budget, |line| {
            if !seen_anchor {
                if let Some(cur_turn) = skip_after_turn
                    && line.contains("\"task_started\"")
                    && let Ok(record) = serde_json::from_str::<Value>(line)
                    && record["type"] == "event_msg"
                    && record["payload"]["type"] == "task_started"
                    && record["payload"]["turn_id"] == cur_turn
                {
                    seen_anchor = true;
                }
                return ControlFlow::Continue(());
            }

            if let Some(target) = prior_turn.as_deref() {
                if !line.contains("\"turn_context\"") && !line.contains("\"task_started\"") {
                    return ControlFlow::Continue(());
                }
                let Ok(record) = serde_json::from_str::<Value>(line) else {
                    return ControlFlow::Continue(());
                };
                let payload = &record["payload"];
                if record["type"] == "turn_context"
                    && prior_context.is_none()
                    && payload["turn_id"] == target
                {
                    prior_context =
                        Some(json!({"model":payload["model"],"comp_hash":payload["comp_hash"]}));
                }
                if record["type"] == "event_msg"
                    && payload["type"] == "task_started"
                    && payload["turn_id"] == target
                {
                    prior_window = payload["model_context_window"].as_u64();
                    return ControlFlow::Break(());
                }
                if prior_context.is_some() && prior_window.is_some() {
                    return ControlFlow::Break(());
                }
                return ControlFlow::Continue(());
            }

            if !line.contains("\"task_complete\"")
                && !line.contains("\"thread_settings_applied\"")
                && !line.contains("\"turn_context\"")
                && !line.contains("\"task_started\"")
            {
                return ControlFlow::Continue(());
            }
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                return ControlFlow::Continue(());
            };
            let payload = &record["payload"];
            if record["type"] == "event_msg" {
                match payload["type"].as_str() {
                    Some("thread_settings_applied") => {
                        if settings_keep_model(payload, expected_model) {
                            selected = true;
                        } else if !selected
                            || !peer.is_some_and(|s| settings_keep_model(payload, s))
                        {
                            broken = true;
                            return ControlFlow::Break(());
                        }
                    }
                    Some("task_complete") => {
                        if require_selection && !selected {
                            broken = true;
                            return ControlFlow::Break(());
                        }
                        if payload["error"].is_null() {
                            if let Some(id) = payload["turn_id"].as_str() {
                                prior_turn = Some(id.to_owned());
                            } else {
                                broken = true;
                                return ControlFlow::Break(());
                            }
                        }
                    }
                    Some("task_started") => {
                        if (require_selection && !selected)
                            || payload["model_context_window"].as_u64() != Some(expected_window)
                        {
                            broken = true;
                            return ControlFlow::Break(());
                        }
                    }
                    _ => {}
                }
            } else if record["type"] == "turn_context"
                && (!accepts_model(&payload["model"], selected)
                    || payload["comp_hash"].as_str() != Some(expected_hash))
            {
                broken = true;
                return ControlFlow::Break(());
            }
            ControlFlow::Continue(())
        })?;

        if broken || !seen_anchor {
            return Ok(None);
        }
        if let (Some(mut ctx), Some(win)) = (prior_context.take(), prior_window) {
            if win == expected_window
                && accepts_model(&ctx["model"], selected)
                && ctx["comp_hash"] == expected_hash
            {
                // The most recent settings supply the requested route. Only the
                // capability version is inherited, never the old route binding.
                ctx["model"] = json!(expected_model);
                return Ok(Some(ctx));
            }
            return Ok(None);
        }
        // Never splice a successful turn together across two segments.
        if prior_turn.is_some() || !complete_scan || budget == 0 {
            return Ok(None);
        }
        if let Some((previous, end)) = previous_segment(paths, thread, &path)? {
            if hop == MAX_HISTORY_LINKS {
                return Ok(None);
            }
            path = previous;
            prefix = Some(end);
            continue;
        }
        break;
    }
    if !require_selection
        && let Some(parent_id) = read_fork_parent(&path)
        && parent_id != thread
    {
        return find_continuity_evidence(
            paths,
            &parent_id,
            None,
            expected_model,
            None,
            expected_window,
            expected_hash,
            false,
            depth + 1,
        );
    }
    Ok(None)
}

pub(super) fn verify(
    paths: &AccountPaths,
    models: &[Value],
    headers: &HeaderMap,
    body: &Value,
    allowed: &[&str],
) -> anyhow::Result<()> {
    let meta = metadata(headers, body)?;
    let thread = meta["thread_id"].as_str().context("请求缺少原生任务身份")?;
    let turn = meta["turn_id"].as_str().context("请求缺少本轮身份")?;
    uuid::Uuid::parse_str(turn).context("本轮身份无效")?;
    let compact = meta["request_kind"] == "compaction";
    let cache = EVIDENCE.get_or_init(Mutex::default);
    let key = (
        paths.codex_home.clone(),
        thread.to_string(),
        turn.to_string(),
    );
    let cached = cache.lock().unwrap().get(&key).cloned();
    let evidence = match cached {
        Some(evidence) => evidence,
        None => read_evidence(paths, thread, turn)?,
    };
    let (path, context, window) = evidence.clone();
    let actual_window = window.context("尚未取得本轮上下文窗口")?;
    let current_context = context.is_some();
    let mut context = context;
    let compaction = &meta["compaction"];
    let pre_context_compaction = compact
        && actual_window == 258400
        && ((compaction["trigger"] == "manual" && compaction["phase"] == "standalone_turn")
            || (compaction["trigger"] == "auto"
                && compaction["phase"] == "pre_turn"
                && compaction["reason"] != "model_downshift"
                && compaction["reason"] != "comp_hash_changed"));
    // Desktop can omit tools entirely on a v2 context-limit compaction.
    // Require the terminal wire marker AND the current turn's explicit model
    // selection in that case. Never infer a tool policy for normal inference.
    let tool_free = body["tools"].is_null() || body["tools"].as_array().is_some_and(Vec::is_empty);
    let tool_free_pre_turn = tool_free
        && compaction["trigger"] == "auto"
        && compaction["phase"] == "pre_turn"
        && compaction["reason"] == "context_limit"
        && body["input"]
            .as_array()
            .and_then(|items| items.last())
            .is_some_and(|item| item["type"] == "compaction_trigger");
    if !current_context
        && pre_context_compaction
        && let Some(requested_model) = body["model"].as_str()
        && let Some(requested) = models.iter().find(|m| m["slug"] == requested_model)
        && ((tool_free_pre_turn && requested["tool_mode"] == "code_mode_only")
            || body["tools"].as_array().is_some_and(|tools| {
                tools
                    .iter()
                    .any(|t| t["name"] == CODE_MODE_TOOL && t["type"] == "custom")
            }))
        && let Some(expected_hash) = requested["comp_hash"].as_str().filter(|h| !h.is_empty())
        && let Some(verified) = find_continuity_evidence(
            paths,
            thread,
            Some((turn, &path)),
            requested_model,
            subscription_peer(models, requested),
            actual_window,
            expected_hash,
            tool_free,
            0,
        )?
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
