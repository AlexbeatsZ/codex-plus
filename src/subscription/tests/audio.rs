use super::*;

fn audio_request() -> Value {
    let mut body = request();
    body["input"] = json!([
        {"type":"custom_tool_call","name":"exec","call_id":"call1","input":"listen()"},
        {"type":"custom_tool_call_output","call_id":"call1","output":[
            {"type":"input_text","text":"recording"},
            {"type":"input_audio","audio_url":"data:audio/wav;base64,AAAA"}
        ]},
        {"role":"user","content":"continue"}
    ]);
    body
}

fn audio_error() -> Value {
    json!({"type":"invalid_request_error","code":"invalid_value","param":"input",
           "message":"Audio input is not supported by this model."})
}

#[tokio::test]
async fn audio_rejection_returns_upstream_error_without_retry_or_rebinding() {
    let mut message = request();
    message["input"][0]["content"] =
        json!([{"type":"input_audio","audio_url":"data:audio/wav;base64,AAAA"}]);
    for (status, reply, body, expected, code) in [
        (
            400,
            json!({"error": audio_error()}).to_string(),
            audio_request(),
            StatusCode::BAD_REQUEST,
            "pool_upstream_rejected",
        ),
        (
            200,
            event(json!({"type":"response.failed","response":{"error":audio_error()}})),
            message,
            StatusCode::BAD_GATEWAY,
            "pool_upstream_failed",
        ),
    ] {
        let f = fixture().await;
        mount(&f, "a", status, reply).await;
        mount(&f, "b", 200, success()).await;
        let mut headers = HeaderMap::new();
        headers.insert("thread-id", "audio-thread".parse().unwrap());
        f.router
            .bind_session(Some("thread-id:audio-thread"), &f.ids[0]);
        let r = f.router.responses(headers, body, false).await;
        assert_eq!(r.status(), expected);
        assert_eq!(r.headers()["x-codex-plus-subscription-error"], code);
        let sent = upstream_requests(&f).await;
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].headers["chatgpt-account-id"], "a");
        assert_eq!(
            f.router.account_for_thread("audio-thread").as_ref(),
            Some(&f.ids[0])
        );
        assert!(!f.router.cooling(&f.ids[0], "gpt-test"));
    }
}
