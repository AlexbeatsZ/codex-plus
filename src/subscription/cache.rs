//! Per-broker cache hints. None of these grant account access or persist to disk.
use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;
use tokio::sync::watch;

pub(super) const TURN_STATE: &str = "x-codex-turn-state";
const TTL: Duration = Duration::from_secs(1800);
const MAX_WAIT: Duration = Duration::from_secs(12);
const MAX_ENTRIES: usize = 256;
const INPUT_SAMPLE: usize = 512;

#[derive(Default)]
pub(super) struct Cache {
    samples: AtomicU64,
    turns: Mutex<HashMap<String, Turn>>,
    prefixes: Mutex<HashMap<String, Prefix>>,
    flights: Mutex<HashMap<Batch, watch::Receiver<()>>>,
}

struct Turn {
    owner: String,
    turn: String,
    state: HeaderValue,
    seen: Instant,
}

fn fingerprint(value: impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    h.finish()
}

// Compare the outgoing JSON, never retain the original instructions, tool schemas,
// inputs or keys. Only known field names, counts and comparisons go to the log.
const FIELDS: &[&str] = &[
    "model",
    "instructions",
    "tools",
    "prompt_cache_key",
    "reasoning",
    "text",
    "include",
    "tool_choice",
    "parallel_tool_calls",
    "service_tier",
    "client_metadata",
    "store",
    "stream",
    "truncation",
    "prompt_cache_retention",
];

struct Prefix {
    seen: Instant,
    owner: String,
    fields: Vec<u64>,
    other: u64,
    input: Vec<u64>,
    tool_count: usize,
    tool_set: u64,
}

impl Prefix {
    fn new(owner: &str, body: &Value) -> Self {
        let other = body
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(k, _)| k.as_str() != "input" && !FIELDS.contains(&k.as_str()))
            .map(fingerprint)
            .collect::<Vec<_>>();
        let mut tools: Vec<_> = body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .map(fingerprint)
            .collect();
        tools.sort_unstable();
        Self {
            seen: Instant::now(),
            owner: owner.into(),
            fields: FIELDS
                .iter()
                .map(|&key| fingerprint(body.get(key)))
                .collect(),
            other: fingerprint(other),
            input: body["input"]
                .as_array()
                .into_iter()
                .flatten()
                .take(INPUT_SAMPLE)
                .map(|item| {
                    // Native fork regenerates message ids even for identical content.
                    if item["type"] == "message" {
                        let mut h = DefaultHasher::new();
                        for (key, value) in item.as_object().unwrap() {
                            if key != "id" {
                                (key, value).hash(&mut h);
                            }
                        }
                        h.finish()
                    } else {
                        fingerprint(item)
                    }
                })
                .collect(),
            tool_count: tools.len(),
            tool_set: fingerprint(tools),
        }
    }

    fn compare(&self, child: &Self) -> Value {
        let changed: Vec<_> = FIELDS
            .iter()
            .zip(self.fields.iter().zip(&child.fields))
            .filter_map(|(name, (a, b))| (a != b).then_some(name))
            .collect();
        let common = self
            .input
            .iter()
            .zip(&child.input)
            .take_while(|(a, b)| a == b)
            .count();
        json!({"sameAccount": self.owner == child.owner, "changed": changed,
            "otherChanged": self.other != child.other, "commonInputItems": common,
            "parentSample":self.input.len(), "childSample":child.input.len(),
            "parentTools": self.tool_count, "childTools":child.tool_count,
            "sameToolSet": self.tool_set == child.tool_set })
    }
}

#[derive(PartialEq, Eq, Hash)]
struct Batch {
    parent: String,
    turn: Option<String>,
    model: String,
    prefix: u64,
}

pub(super) struct Request {
    pub key: Option<String>,
    pub turn: Option<String>,
    parent: Option<String>,
    pub child_sample: Option<u64>,
    pub wait_ms: Option<u64>,
    // Dropping the sender wakes every sibling, including on error or cancellation.
    leader: Option<watch::Sender<()>>,
}

impl Request {
    pub fn new(api: &SubscriptionApi, headers: &HeaderMap, body: &Value) -> Self {
        let identity = crate::native_gateway::routing_headers(headers, body);
        let meta = crate::native_gateway::client_metadata::metadata(headers, body).ok();
        let thread = meta
            .as_ref()
            .and_then(|m| m["thread_id"].as_str())
            .filter(|v| !v.is_empty() && v.len() <= 512);
        let key = thread
            .map(|t| format!("thread-id:{t}"))
            .or_else(|| scheduling::session_key(headers));
        let turn = meta
            .as_ref()
            .and_then(|m| m["turn_id"].as_str())
            .filter(|v| {
                uuid::Uuid::parse_str(v).is_ok()
                    && thread.is_some_and(|t| uuid::Uuid::parse_str(t).is_ok())
            })
            .or_else(|| {
                headers
                    .get("x-shale-turn-id")
                    .and_then(|v| v.to_str().ok())
                    .filter(|v| {
                        uuid::Uuid::parse_str(v).is_ok()
                            && key
                                .as_deref()
                                .is_some_and(|k| k.starts_with("session-id:shale-"))
                    })
            })
            .map(str::to_owned);
        let parent = thread.and_then(|child| {
            if !crate::native_gateway::is_spawned_child(&identity)
                || body["model"] == AUTO_REVIEW_MODEL
            {
                return None;
            }
            let name = "x-codex-parent-thread-id";
            let parent = identity.get(name)?.to_str().ok()?;
            if identity.get_all("x-openai-subagent").iter().count() != 1
                || body["client_metadata"]["x-openai-subagent"]
                    .as_str()
                    .is_some_and(|v| v != "collab_spawn")
                || parent.is_empty()
                || parent.len() > 512
                || parent == child
                || identity.get_all(name).iter().count() != 1
                || body["client_metadata"][name]
                    .as_str()
                    .is_some_and(|v| v != parent)
            {
                return None;
            }
            Some(format!("thread-id:{parent}"))
        });
        let first = parent.is_some() && api.bound_account(key.as_deref()).is_none();
        Self {
            key,
            turn,
            parent,
            child_sample: first.then(|| api.cache.samples.fetch_add(1, Ordering::Relaxed)),
            wait_ms: None,
            leader: None,
        }
    }

    pub fn parent_account(&self, api: &SubscriptionApi) -> Option<String> {
        api.bound_account(self.parent.as_deref())
    }

    pub async fn stagger(&mut self, cache: &Cache, body: &Value) {
        let Some(parent) = self.parent.as_ref().filter(|_| self.child_sample.is_some()) else {
            return;
        };
        let batch = Batch {
            parent: parent.clone(),
            turn: body["client_metadata"]["parent_turn_id"]
                .as_str()
                .filter(|v| v.len() <= 512)
                .map(str::to_owned),
            model: body["model"].as_str().unwrap_or_default().to_owned(),
            prefix: fingerprint((
                &body["instructions"],
                &body["tools"],
                &body["prompt_cache_key"],
            )),
        };
        let mut receiver = {
            let mut flights = cache.flights.lock().unwrap();
            flights.retain(|_, rx| rx.has_changed().is_ok());
            if let Some(rx) = flights.get(&batch) {
                rx.clone()
            } else {
                if flights.len() < MAX_ENTRIES {
                    let (tx, rx) = watch::channel(());
                    flights.insert(batch, rx);
                    self.leader = Some(tx);
                }
                return;
            }
        };
        let started = Instant::now();
        let _ = tokio::time::timeout(MAX_WAIT, receiver.changed()).await;
        self.wait_ms = Some(started.elapsed().as_millis() as u64);
    }

    // Keep the opaque upstream token inside this broker. Never trust a token from
    // the caller or let the official route replay a pool account's state.
    pub fn headers(&self, cache: &Cache, account: &str, headers: &HeaderMap) -> HeaderMap {
        let mut out = HeaderMap::new();
        for name in ["session-id", "thread-id"] {
            if let Some(value) = headers.get(name) {
                out.insert(name, value.clone());
            }
        }
        if let (Some(key), Some(turn)) = (&self.key, &self.turn) {
            let mut turns = cache.turns.lock().unwrap();
            turns.retain(|_, t| t.seen.elapsed() < TTL);
            if let Some(t) = turns.get(key)
                && t.owner == account
                && t.turn == *turn
            {
                out.insert(TURN_STATE, t.state.clone());
            } else {
                turns.remove(key);
            }
        }
        out
    }

    pub fn accepted(
        &mut self,
        api: &SubscriptionApi,
        account: &str,
        state: Option<HeaderValue>,
        body: &Value,
    ) {
        drop(self.leader.take());
        let Some(key) = &self.key else { return };
        if let (Some(turn), Some(mut state)) = (&self.turn, state)
            && !state.is_empty()
            && state.len() <= 8192
        {
            let mut turns = api.cache.turns.lock().unwrap();
            if turns.len() >= MAX_ENTRIES && !turns.contains_key(key) {
                turns.retain(|_, t| t.seen.elapsed() < TTL);
            }
            if turns.len() < MAX_ENTRIES {
                state.set_sensitive(true);
                turns.entry(key.clone()).or_insert_with(|| Turn {
                    owner: account.into(),
                    turn: turn.clone(),
                    state,
                    seen: Instant::now(),
                });
            }
        }
        if self.turn.is_none() || body["model"] == AUTO_REVIEW_MODEL {
            return;
        }
        let sample = Prefix::new(account, body);
        let diff = {
            let mut prefixes = api.cache.prefixes.lock().unwrap();
            prefixes.retain(|_, p| p.seen.elapsed() < TTL);
            let base = if self.child_sample.is_some() {
                self.parent.as_ref()
            } else if self.parent.is_some() {
                Some(key)
            } else {
                None
            };
            let diff = base
                .and_then(|k| prefixes.get(k))
                .map(|p| p.compare(&sample));
            if prefixes.len() >= MAX_ENTRIES
                && !prefixes.contains_key(key)
                && let Some(oldest) = prefixes
                    .iter()
                    .min_by_key(|(_, p)| p.seen)
                    .map(|(k, _)| k.clone())
            {
                prefixes.remove(&oldest);
            }
            prefixes.insert(key.clone(), sample);
            diff
        };
        if self.child_sample.is_some()
            || diff.as_ref().is_some_and(|d| {
                d["changed"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "tools"))
            })
        {
            crate::runtime::append_log(
                &api.paths,
                "subscription.cache.prefix",
                json!({"sample":self.child_sample,"waitMs":self.wait_ms,"diff":diff}),
            );
        }
    }
}
