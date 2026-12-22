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
async fn audio_rejection_preserves_history_and_moves_only_the_successful_binding() {
    let f = fixture().await;
    mount(&f, "a", 400, json!({"error":audio_error()}).to_string()).await;
    mount(&f, "b", 200, success()).await;
    let mut headers = HeaderMap::new();
    headers.insert("thread-id", "audio-thread".parse().unwrap());
    f.router
        .bind_session(Some("thread-id:audio-thread"), &f.ids[0]);
    let r = f
        .router
        .responses(headers.clone(), audio_request(), false)
        .await;
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.headers()["x-codex-plus-account-record"], f.ids[1]);
    drop(r);
    assert_eq!(
        f.router.account_for_thread("audio-thread").as_ref(),
        Some(&f.ids[1])
    );
    assert!(!f.router.cooling(&f.ids[0], "gpt-test"));
    assert_eq!(
        f.router
            .responses(headers, audio_request(), false)
            .await
            .status(),
        StatusCode::OK
    );
    let sent = upstream_requests(&f).await;
    assert_eq!(sent.len(), 3);
    assert_eq!(sent[0].headers["chatgpt-account-id"], "a");
    assert_eq!(sent[1].headers["chatgpt-account-id"], "b");
    assert_eq!(sent[2].headers["chatgpt-account-id"], "b");
    assert_eq!(sent[0].body, sent[1].body);
    assert_eq!(
        sent[1].body_json::<Value>().unwrap()["input"],
        audio_request()["input"]
    );
}

#[tokio::test]
async fn audio_in_message_reports_specific_error_if_pool_cannot_handle_it() {
    let f = fixture().await;
    mount(
        &f,
        "a",
        200,
        event(json!({"type":"response.failed","response":{"error":audio_error()}})),
    )
    .await;
    mount(&f, "b", 400, json!({"error":audio_error()}).to_string()).await;
    let mut body = request();
    body["input"][0]["content"] =
        json!([{"type":"input_audio","audio_url":"data:audio/wav;base64,AAAA"}]);
    let r = f.router.responses(HeaderMap::new(), body, false).await;
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        r.headers()["x-codex-plus-subscription-error"],
        "pool_audio_unsupported"
    );
    assert_eq!(upstream_requests(&f).await.len(), 2);
    assert!(f.router.state.lock().unwrap().is_empty());
}

#[tokio::test]
async fn audio_fallback_requires_actual_audio_and_a_specific_error_before_output() {
    let mut bad = audio_error();
    bad["message"] = json!("Invalid audio encoding");
    let reject = json!({"error":audio_error()}).to_string();
    let late = event(json!({"type":"response.output_text.delta","delta":"started"}))
        + &event(json!({"type":"response.failed","response":{"error":audio_error()}}));
    for (status, response, body) in [
        (400, reject.clone(), request()),
        (400, json!({"error":bad}).to_string(), audio_request()),
        (403, reject, audio_request()),
        (200, late, audio_request()),
    ] {
        let f = fixture().await;
        mount(&f, "a", status, response).await;
        mount(&f, "b", 200, success()).await;
        let r = f.router.responses(HeaderMap::new(), body, false).await;
        assert_eq!(r.status().as_u16(), status);
        let _ = axum::body::to_bytes(r.into_body(), 4096).await.unwrap();
        assert_eq!(upstream_requests(&f).await.len(), 1);
    }
}

#[tokio::test]
async fn audio_fallback_never_uses_an_unselected_account() {
    let mut f = fixture().await;
    f.config.account_order.truncate(1);
    f.config.save(&f.router.paths).unwrap();
    mount(&f, "a", 400, json!({"error":audio_error()}).to_string()).await;
    mount(&f, "b", 200, success()).await;
    let r = f
        .router
        .responses(HeaderMap::new(), audio_request(), false)
        .await;
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        r.headers()["x-codex-plus-subscription-error"],
        "pool_audio_unsupported"
    );
    let bytes = axum::body::to_bytes(r.into_body(), 4096).await.unwrap();
    let text = std::str::from_utf8(&bytes).unwrap();
    assert!(text.contains("音频") && !text.contains("data:audio"));
    assert_eq!(upstream_requests(&f).await.len(), 1);
}
