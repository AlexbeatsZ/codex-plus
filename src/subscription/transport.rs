use super::*;

pub(super) fn native_request(
    client: &reqwest::Client,
    credential: &AccountCredential,
    url: &str,
    post: bool,
) -> reqwest::RequestBuilder {
    let request = if post {
        client.post(url)
    } else {
        client.get(url)
    };
    request
        .bearer_auth(&credential.access_token)
        .header("ChatGPT-Account-Id", &credential.account_id)
        .header("originator", "codex_cli_rs")
        .header(
            "Accept",
            if post {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
}

pub(super) async fn read_bounded(
    response: reqwest::Response,
    limit: usize,
) -> anyhow::Result<Vec<u8>> {
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = tokio::time::timeout(IDLE_TIMEOUT, stream.next()).await? {
        let chunk = chunk?;
        if bytes.len() + chunk.len() > limit {
            bail!("upstream body too large");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(super) fn recoverable(value: &Value, retry_after: Option<u64>) -> Option<(CoolReason, u64)> {
    let e = value
        .get("error")
        .or_else(|| value.pointer("/response/error"))
        .unwrap_or(value);
    let code = e["code"]
        .as_str()
        .or_else(|| e["type"].as_str())
        .unwrap_or("");
    let reason = match code {
        "usage_limit_reached"
        | "usage_limit_exceeded"
        | "insufficient_quota"
        | "subscription_sharing_usage_limit_exceeded" => CoolReason::Quota,
        "rate_limit_exceeded" => CoolReason::RateLimit,
        "model_not_found" | "model_not_available" | "unsupported_model" => {
            CoolReason::ModelUnavailable
        }
        _ => return None,
    };
    let reset = e["resets_at"]
        .as_u64()
        .or_else(|| e["reset_at"].as_u64())
        .or_else(|| value["resets_at"].as_u64());
    let until = reset
        .filter(|t| *t > unix_now())
        .unwrap_or_else(|| unix_now() + retry_after.unwrap_or(60).clamp(1, 300));
    Some((reason, until))
}

type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;
pub(super) enum Prepared {
    AstraMismatch(f64, Vec<crate::accounts::Usage>),
    Retry(Value),
    Stream {
        prefix: Vec<u8>,
        tail: ByteStream,
        guard: SseGuard,
    },
}

#[derive(Default)]
pub(super) struct SseGuard {
    monitor_astra: bool,
    pub(super) anomaly: Option<f64>,
    before_output: bool,
    token_counts: Option<(u64, u64)>,
    pub(super) buffer: Vec<u8>,
    pub(super) committed: bool,
    pub(super) terminal: bool,
    terminal_padding: &'static [u8],
    pub(super) failure: Option<Value>,
    pub(super) quota_updates: Vec<crate::accounts::Usage>,
}
impl SseGuard {
    pub(super) fn log_cache_usage(&mut self, paths: &AccountPaths, sample: u64) {
        if let Some((input, cached)) = self.token_counts.take() {
            crate::runtime::append_log(
                paths,
                "subscription.cache.child_usage",
                json!({"sample":sample,"inputTokens":input,"cachedTokens":cached,"uncachedTokens":input.saturating_sub(cached)}),
            );
        }
    }

    // A terminal data line can end at a transport boundary. The relay stops
    // reading there, so supply any missing SSE delimiter before closing.
    pub(super) fn finish(&mut self, clean_eof: bool) -> &'static [u8] {
        if clean_eof && !self.terminal && !self.buffer.is_empty() {
            self.push(b"\n");
            if self.terminal {
                return b"\n\n";
            }
        }
        self.terminal_padding
    }

    pub(super) fn push(&mut self, bytes: &[u8]) {
        self.buffer.extend_from_slice(bytes);
        while let Some(end) = self.buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<_> = self.buffer.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim_end().strip_prefix("data:").map(str::trim_start) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let kind = value["type"].as_str().unwrap_or("");
            if self.monitor_astra
                && matches!(
                    kind,
                    "response.created"
                        | "response.in_progress"
                        | "response.completed"
                        | "response.incomplete"
                        | "response.failed"
                )
                && let Some(p) = astra::reported_top_p(&value)
                && p != 1.0
            {
                // Decide in SSE order, even when a single TCP read includes multiple events.
                self.before_output = !self.committed;
                self.anomaly = Some(p);
                self.monitor_astra = false;
            }
            if kind == "codex.rate_limits"
                && let Some(usage) = quota::usage_event(&value)
            {
                self.quota_updates.push(usage);
            }
            if matches!(kind, "response.failed" | "error") {
                self.failure = Some(value);
                self.terminal = true;
            } else if matches!(kind, "response.completed" | "response.incomplete") {
                let usage = &value["response"]["usage"];
                self.token_counts = usage["input_tokens"]
                    .as_u64()
                    .zip(usage["input_tokens_details"]["cached_tokens"].as_u64())
                    .filter(|(input, cached)| cached <= input);
                self.terminal = true;
            } else if kind.starts_with("response.output_item.") || kind.ends_with(".delta") {
                self.committed = true;
            }
            if self.terminal {
                if !self.buffer.starts_with(b"\n") && !self.buffer.starts_with(b"\r\n") {
                    self.terminal_padding = b"\n";
                }
                break;
            }
        }
        if self.buffer.len() > PRELUDE_LIMIT {
            self.committed = true;
            self.buffer.clear();
        }
    }
}

// Shale foreground reasoning may be silent indefinitely. Dropping the
// downstream request still drops the HTTP future, including before first output.
#[derive(Clone, Copy)]
pub(super) enum StreamWait {
    Timed(Duration),
    UntilClosed,
}

impl StreamWait {
    pub(super) fn for_request(study: bool) -> Self {
        if study {
            Self::UntilClosed
        } else {
            Self::Timed(IDLE_TIMEOUT)
        }
    }

    pub(super) fn deadline(self) -> Option<tokio::time::Instant> {
        match self {
            Self::Timed(duration) => Some(tokio::time::Instant::now() + duration),
            Self::UntilClosed => None,
        }
    }

    pub(super) async fn run<F: std::future::Future>(
        self,
        future: F,
    ) -> Result<F::Output, tokio::time::error::Elapsed> {
        Self::until(self.deadline(), future).await
    }

    async fn until<F: std::future::Future>(
        deadline: Option<tokio::time::Instant>,
        future: F,
    ) -> Result<F::Output, tokio::time::error::Elapsed> {
        match deadline {
            Some(at) => tokio::time::timeout_at(at, future).await,
            None => Ok(future.await),
        }
    }
}

pub(super) async fn prepare_stream(
    response: reqwest::Response,
    monitor_astra: bool,
    wait: StreamWait,
) -> anyhow::Result<Prepared> {
    let mut tail: ByteStream = Box::pin(response.bytes_stream());
    let mut prefix = Vec::new();
    let mut guard = SseGuard {
        monitor_astra,
        ..Default::default()
    };
    let deadline = wait.deadline();
    while let Some(bytes) = StreamWait::until(deadline, tail.next()).await? {
        let bytes = bytes?;
        prefix.extend_from_slice(&bytes);
        guard.push(&bytes);
        if guard.before_output
            && let Some(p) = guard.anomaly
        {
            return Ok(Prepared::AstraMismatch(p, guard.quota_updates));
        }
        // Commitment wins if a chunk contains both output and a later failure.
        if guard.committed || prefix.len() >= PRELUDE_LIMIT {
            return Ok(Prepared::Stream {
                prefix,
                tail,
                guard,
            });
        }
        if let Some(failure) = guard.failure {
            return Ok(Prepared::Retry(failure));
        }
        if guard.terminal {
            return Ok(Prepared::Stream {
                prefix,
                tail,
                guard,
            });
        }
    }
    // A clean EOF may delimit a complete JSON object without a final newline.
    if monitor_astra && !guard.buffer.is_empty() {
        guard.finish(true);
        if guard.before_output
            && let Some(p) = guard.anomaly
        {
            return Ok(Prepared::AstraMismatch(p, guard.quota_updates));
        }
    }
    bail!("upstream stream ended without terminal event")
}

pub(super) fn error(status: StatusCode, code: &str, message: &str) -> Response<Body> {
    let mut response =
        crate::http::error(status, "codex_plus_subscription_error", Some(code), message);
    if let Ok(value) = HeaderValue::from_str(code) {
        response
            .headers_mut()
            .insert("x-codex-plus-subscription-error", value);
    }
    response
}

#[cfg(test)]
#[tokio::test(start_paused = true)]
async fn shale_silence_is_not_a_disconnect() {
    let slow = || tokio::time::sleep(Duration::from_secs(3600));
    let study = StreamWait::for_request(true);
    study.run(slow()).await.unwrap(); // response headers
    let first_output = study.deadline();
    for _ in 0..2 {
        StreamWait::until(first_output, slow()).await.unwrap();
    }
    study.run(slow()).await.unwrap(); // gap between committed chunks
    let ordinary = StreamWait::for_request(false);
    assert!(ordinary.run(slow()).await.is_err());
    let closed = study.run(async { None::<Bytes> }).await.unwrap();
    assert!(closed.is_none());
}

#[cfg(test)]
mod astra_stream_tests {
    use super::*;

    #[test]
    fn detects_fragmented_reports_once_and_respects_the_output_boundary() {
        for late in [false, true] {
            let mut guard = SseGuard {
                monitor_astra: true,
                ..Default::default()
            };
            if late {
                guard.push(
                    b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"text\"}\r\n\r\n",
                );
            }
            for byte in
                b"data: {\"type\":\"response.in_progress\",\"response\":{\"top_p\":0.95}}\r\n\r\n"
            {
                guard.push(&[*byte]);
            }
            assert_eq!(guard.anomaly.take(), Some(0.95));
            assert_eq!(guard.before_output, !late);
            guard.push(b"data: {\"type\":\"response.completed\",\"response\":{\"top_p\":0.98}}");
            guard.finish(true);
            assert!(guard.anomaly.is_none() && guard.terminal);
        }
    }
}
