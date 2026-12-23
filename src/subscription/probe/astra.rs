// These measurements are observations of the requested route, never a model identity check.
use super::*;

const MODEL: &str = "gpt-6.3-astra";

fn silence() -> String {
    // One second of mono 16 kHz PCM, 16 bits per sample, in a RIFF/WAVE container.
    let mut wav = Vec::with_capacity(32044);
    wav.extend(b"RIFF");
    wav.extend(32036u32.to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(16000u32.to_le_bytes());
    wav.extend(32000u32.to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend(32000u32.to_le_bytes());
    wav.resize(32044, 0);
    format!(
        "data:audio/wav;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(wav)
    )
}

fn request(audio: bool) -> Value {
    let mut content = vec![json!({"type":"input_text","text":"Reply only with OK."})];
    if audio {
        content.push(json!({"type":"input_audio","audio_url":silence()}));
    }
    json!({
        "model":MODEL, "stream":true, "store":false, "tools":[],
        "instructions":"Reply only with OK.", "reasoning":{"effort":"high"},
        "input":[{"role":"user","content":content}]
    })
}

fn rejects_audio(event: &Value) -> bool {
    let error = event
        .pointer("/response/error")
        .or_else(|| event.get("error"))
        .unwrap_or(event);
    let message = error["message"].as_str().unwrap_or("").to_ascii_lowercase();
    message.contains("audio input is not supported by this model")
        || message.contains("this model does not support audio input")
        || error["code"] == "unsupported_audio_input"
}

async fn measure(response: reqwest::Response, audio: bool) -> anyhow::Result<Value> {
    let status = response.status();
    if !status.is_success() {
        if audio
            && matches!(
                status,
                StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
            )
        {
            let bytes = transport::read_bounded(response, 65536)
                .await
                .map_err(|_| anyhow::anyhow!("HTTP {}，无法读取错误信息", status.as_u16()))?;
            if serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| rejects_audio(&v)) {
                return Ok(json!({"status":"rejected","http":status.as_u16(),"stream":false}));
            }
        }
        bail!("HTTP {}", status.as_u16());
    }

    // Read only complete SSE data lines. A created event can precede an audio failure.
    let mut stream = response.bytes_stream();
    let mut line = Vec::new();
    let mut total = 0;
    loop {
        let chunk = stream
            .next()
            .await
            .transpose()
            .map_err(|_| anyhow::anyhow!("HTTP {}，响应中断", status.as_u16()))?;
        let bytes = chunk.as_deref().unwrap_or(b"\n");
        total += bytes.len();
        anyhow::ensure!(total <= PRELUDE_LIMIT, "快测响应过大");
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            line.extend_from_slice(part);
            if !line.ends_with(b"\n") {
                continue;
            }
            let event = line
                .strip_prefix(b"data:")
                .and_then(|s| serde_json::from_slice::<Value>(s).ok());
            line.clear();
            let Some(event) = event else { continue };
            let kind = event["type"].as_str().unwrap_or("");
            if matches!(kind, "error" | "response.failed" | "response.incomplete") {
                if audio && rejects_audio(&event) {
                    return Ok(json!({"status":"rejected","http":status.as_u16(),"stream":true}));
                }
                bail!("HTTP {}，流内错误 {kind}", status.as_u16());
            }
            if !audio
                && matches!(
                    kind,
                    "response.created" | "response.in_progress" | "response.completed"
                )
                && let Some(p) = event["response"]["top_p"]
                    .as_f64()
                    .filter(|p| (0.0..=1.0).contains(p))
            {
                return Ok(json!({"status":"ok","value":p}));
            }
            if kind == "response.completed" {
                anyhow::ensure!(audio, "未返回 top_p");
                return Ok(json!({"status":"ok","http":status.as_u16()}));
            }
        }
        anyhow::ensure!(chunk.is_some(), "HTTP {}，未收到完整响应", status.as_u16());
    }
}

impl SubscriptionApi {
    pub(crate) async fn astra_check(&self, id: &str, _batch: bool) -> anyhow::Result<Value> {
        let mut result = json!({"status":"ok","model":MODEL});
        for (key, audio) in [("topP", false), ("audio", true)] {
            // Astra observation is intentionally independent of pool membership
            // and the Astra model-assignment checkbox.
            let probe = tokio::time::timeout(
                Duration::from_secs(30),
                self.start_probe(id, &request(audio), true),
            )
            .await
            .context("快测请求超时")
            .and_then(|v| v);
            let (response, _guard) = match probe {
                Ok(pair) => pair,
                Err(err) if audio => {
                    result[key] = json!({"status":"error","message":err.to_string()});
                    break;
                }
                Err(err) => return Err(err),
            };
            if !audio
                && matches!(
                    response.status(),
                    StatusCode::TOO_MANY_REQUESTS | StatusCode::FORBIDDEN
                )
            {
                bail!(
                    "文本快测被拒绝（HTTP {}），未发送音频",
                    response.status().as_u16()
                );
            }
            let measured = tokio::time::timeout(Duration::from_secs(15), measure(response, audio))
                .await
                .context("快测响应超时")
                .and_then(|v| v);
            result[key] =
                measured.unwrap_or_else(|e| json!({"status":"error","message":e.to_string()}));
        }
        Ok(result)
    }
}
