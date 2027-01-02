use super::*;
use std::fs;
use tempfile::TempDir;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn jwt(value: Value) -> String {
    format!(
        "header.{}.signature",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string())
    )
}
fn auth(id: &str, expired: bool) -> Vec<u8> {
    serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{
            "id_token":jwt(json!({"sub":id,"email":format!("{id}@example.test")})),
            "access_token":jwt(json!({"sub":id,"exp":if expired {1} else {unix_now()+3600},"client_id":"native-client"})),
            "refresh_token":format!("refresh-{id}"),"account_id":id
        }})).unwrap()
}
struct Fixture {
    _temp: TempDir,
    router: SubscriptionApi,
    config: SubscriptionConfig,
    ids: Vec<String>,
    server: MockServer,
}
async fn fixture() -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let server = MockServer::start().await;
    let paths = AccountPaths {
        codex_home: temp.path().join("home"),
        state_dir: temp.path().join("state"),
        usage_endpoint: format!("{}/usage", server.uri()),
    };
    let vault = AccountVault::new(paths.clone());
    let ids = ["a", "b"]
        .map(|id| vault.import_auth(&auth(id, false)).unwrap().record_id)
        .to_vec();
    let config = SubscriptionConfig {
        enabled: true,
        auto_activate: false,
        account_order: ids.clone(),
        models: vec![crate::providers::SaveModel {
            model_id: "gpt-test".into(),
            display_name: String::new(),
            visible: true,
            context_window: None,
            tool_mode: None,
        }],
        proxy_url: String::new(),
        account_reserves: HashMap::new(),
        account_temporary: HashMap::new(),
        ..Default::default()
    };
    config.save(&paths).unwrap();
    Mock::given(method("GET")).and(path("/usage"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"rate_limit":{
            "primary_window":{"used_percent":20,"limit_window_seconds":18000,"reset_at":unix_now()+3600},
            "secondary_window":{"used_percent":20,"limit_window_seconds":604800,"reset_at":unix_now()+86400}
        }}))).with_priority(100).mount(&server).await;
    let mut router = SubscriptionApi::new(paths);
    router.native_base = server.uri();
    router.refresh_url = format!("{}/oauth/token", server.uri());
    Fixture {
        _temp: temp,
        router,
        config,
        ids,
        server,
    }
}
// Transport assertions count model, OAuth and generation requests separately from quota reads.
async fn upstream_requests(f: &Fixture) -> Vec<wiremock::Request> {
    f.server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.url.path() != "/usage")
        .collect()
}
fn event(value: Value) -> String {
    format!("data: {value}\n\n")
}

#[tokio::test]
async fn native_mobile_gateway_uses_three_channels_and_preserves_fork_history() {
    let Some(binary) = std::env::var_os("CODEX_PLUS_NATIVE_BIN") else {
        return;
    };
    let f = fixture().await;
    std::fs::create_dir_all(&f.router.paths.codex_home).unwrap();
    std::fs::write(f.router.paths.live_auth(), auth("live-official", false)).unwrap();
    std::fs::write(
        f.router.paths.codex_config(),
        format!(
            "openai_base_url='{}'\nweb_search='disabled'\ncli_auth_credentials_store='file'\n[features]\nplugins=false\napps=false\n",
            f.server.uri()
        ),
    )
    .unwrap();
    Mock::given(method("POST")).respond_with(|request: &wiremock::Request| {
        let body = crate::native_gateway::decode(&request.headers, &Bytes::copy_from_slice(&request.body)).unwrap_or(Value::Null);
        let compact = body["input"].as_array().is_some_and(|items| items.iter().any(|item| item["type"] == "compaction_trigger"));
        let item = if compact { json!({"type":"compaction","encrypted_content":"offline-fixture"}) } else { json!({"type":"message","id":"fixture-message","role":"assistant","content":[{"type":"output_text","text":"OK"}]}) };
        ResponseTemplate::new(200).insert_header("content-type","text/event-stream").set_body_string(
            event(json!({"type":"response.created","response":{"id":"fixture-response"}}))
            + &event(json!({"type":"response.output_item.done","output_index":0,"item":item}))
            + &event(json!({"type":"response.completed","response":{"id":"fixture-response","status":"completed","output":[item],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}))
        )
    }).mount(&f.server).await;
    let mut store = crate::providers::ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"External fixture","baseUrl":f.server.uri(),"apiKey":"external-only","protocol":"responses","enabled":true,"models":[{"modelId":"gpt-test","visible":true,"toolMode":"deferred"}]})).unwrap()).unwrap();
    let external = store.catalog()[0].route_id.clone();
    store.save(&f.router.paths).unwrap();
    let apis = crate::integrations::ApiIntegrations::with_subscription(
        f.router.paths.clone(),
        f.router.clone(),
    );
    let mut broker = crate::broker::start(0, apis).await.unwrap();
    crate::config::reconcile_codex_config(&f.router.paths, broker.port()).unwrap();
    let output = tokio::process::Command::new("node")
        .env("CODEX_PLUS_NATIVE_TRACE_HOME", &f.router.paths.codex_home)
        .arg(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("scripts/verify-native-mobile-gateway.mjs"),
        )
        .arg(binary)
        .arg(&f.router.paths.codex_home)
        .arg(external)
        .arg(route_id("gpt-test"))
        .output()
        .await
        .unwrap();
    broker.shutdown().await;
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    print!("{}", String::from_utf8_lossy(&output.stdout));
    let requests = upstream_requests(&f).await;
    let posts: Vec<_> = requests.iter().filter(|r| r.method == "POST").collect();
    // Pool and matching native Responses relays both keep deferred tools.
    let code_mode = |r: &&wiremock::Request| {
        let body = crate::native_gateway::decode(&r.headers, &Bytes::copy_from_slice(&r.body))
            .unwrap_or(Value::Null);
        body["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|t| t["name"] == "exec" && t["type"] == "custom")
        })
    };
    let account = |r: &&wiremock::Request, id: &str| {
        r.headers.get("chatgpt-account-id").is_some_and(|h| h == id)
    };
    assert!(posts.iter().filter(|r| account(r, "a")).all(code_mode));
    assert!(
        posts
            .iter()
            .filter(|r| r
                .headers
                .get("authorization")
                .is_some_and(|h| h == "Bearer external-only"))
            .all(code_mode)
    );
    assert!(posts.iter().any(|r| {
        r.headers
            .get("authorization")
            .is_some_and(|h| h.to_str().is_ok_and(|v| v.starts_with("Bearer header.")))
    }));
    assert!(posts.iter().any(|r| {
        r.headers
            .get("authorization")
            .is_some_and(|h| h == "Bearer external-only")
    }));
    assert!(posts.iter().any(|r| {
        r.headers
            .get("chatgpt-account-id")
            .is_some_and(|h| h == "a")
    }));
}
fn success() -> String {
    event(json!({"type":"response.created","response":{"id":"b-response"}}))
        + &event(json!({"type":"response.output_text.delta","delta":"OK"}))
        + &event(
            json!({"type":"response.completed","response":{"id":"b-response","status":"completed"}}),
        )
}
fn request() -> Value {
    json!({"model":route_id("gpt-test"),"stream":true,"input":[{"role":"user","content":"test"}]})
}
async fn send(f: &Fixture) -> (StatusCode, String) {
    let r = f.router.responses(HeaderMap::new(), request(), false).await;
    (
        r.status(),
        String::from_utf8(
            axum::body::to_bytes(r.into_body(), 2 * 1024 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap(),
    )
}
async fn mount(f: &Fixture, id: &str, status: u16, body: String) {
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("ChatGPT-Account-Id", id))
        .respond_with(ResponseTemplate::new(status).set_body_string(body))
        .mount(&f.server)
        .await;
}
#[tokio::test]
async fn native_managed_parent_review_uses_pool_without_changing_reviewer_policy() {
    let f = fixture().await;
    mount(&f, "a", 200, success()).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let mut config = toml_edit::DocumentMut::new();
    crate::native_gateway::Settings::reconcile(&f.router.paths, &mut config, broker.port())
        .unwrap();
    let settings = crate::native_gateway::Settings::load(&f.router.paths)
        .unwrap()
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("thread-id", "managed-review-fixture".parse().unwrap());
    crate::native_gateway::remember_route(&f.router.paths, &headers, &route_id("gpt-test"), false)
        .unwrap();
    let body = json!({
        "model":AUTO_REVIEW_MODEL,"stream":true,
        "instructions":"Preserve the original reviewer policy.",
        "input":[{"role":"user","content":"Review the isolated fixture action."}],
        "text":{"format":{"type":"json_schema","name":"review","schema":{"type":"object"}}}
    });
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(format!(
            "http://127.0.0.1:{}/native/{}/backend-api/codex/responses",
            broker.port(),
            settings.capability
        ))
        .bearer_auth("exhausted-login-must-not-be-used")
        .header("thread-id", "guardian-child-fixture")
        .header("x-codex-parent-thread-id", "managed-review-fixture")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .text()
            .await
            .unwrap()
            .contains("response.completed")
    );
    broker.shutdown().await;
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 1);
    let upstream: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(upstream["model"], AUTO_REVIEW_MODEL);
    assert_eq!(upstream["instructions"], body["instructions"]);
    assert_eq!(upstream["input"], body["input"]);
    assert_eq!(upstream["text"], body["text"]);
    assert_eq!(requests[0].headers["chatgpt-account-id"], "a");
    assert_ne!(
        requests[0].headers["authorization"],
        "Bearer exhausted-login-must-not-be-used"
    );
}

#[tokio::test]
async fn spawned_child_of_pool_parent_uses_pool_not_the_login_account() {
    let f = fixture().await;
    fs::create_dir_all(&f.router.paths.codex_home).unwrap();
    fs::write(
        f.router.paths.codex_home.join("models_cache.json"),
        json!({"models":[
            {"slug":"gpt-test","context_window":500000,"tool_mode":"direct"},
            {"slug":"gpt-absent","context_window":500000,"tool_mode":"direct"}
        ]})
        .to_string(),
    )
    .unwrap();
    mount(&f, "a", 200, success()).await;
    mount(&f, "b", 200, success()).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let mut config = toml_edit::DocumentMut::new();
    crate::native_gateway::Settings::reconcile(&f.router.paths, &mut config, broker.port())
        .unwrap();
    let settings = crate::native_gateway::Settings::load(&f.router.paths)
        .unwrap()
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("thread-id", "pool-parent-fixture".parse().unwrap());
    crate::native_gateway::remember_route(&f.router.paths, &headers, &route_id("gpt-test"), false)
        .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    // The first child names the pool's model; the second names one the pool
    // lacks and therefore runs on the parent's pool model.
    for (thread, model) in [
        ("00000000-0000-4000-8000-000000000001", "gpt-test"),
        ("00000000-0000-4000-8000-000000000002", "gpt-absent"),
    ] {
        let metadata = crate::native_gateway::client_metadata::fixture(
            &f.router.paths,
            thread,
            model,
            475000,
            None,
        );
        let response = client
            .post(format!(
                "http://127.0.0.1:{}/native/{}/backend-api/codex/responses",
                broker.port(),
                settings.capability
            ))
            .bearer_auth("exhausted-login-must-not-be-used")
            .header("thread-id", thread)
            .header("x-codex-parent-thread-id", "pool-parent-fixture")
            .header("x-openai-subagent", "collab_spawn")
            .json(&json!({"model":model,"stream":true,"input":[{"role":"user","content":"child"}],"client_metadata":metadata}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{thread}");
        assert!(
            response
                .text()
                .await
                .unwrap()
                .contains("response.completed")
        );
    }
    broker.shutdown().await;
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    // The parent has a route but no account binding. Spread the two new children.
    for (request, expected) in requests.iter().zip(["a", "b"]) {
        let upstream: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(upstream["model"], "gpt-test");
        assert_eq!(request.headers["chatgpt-account-id"], expected);
        assert_ne!(
            request.headers["authorization"],
            "Bearer exhausted-login-must-not-be-used"
        );
    }
}

#[tokio::test]
async fn auto_review_uses_the_enabled_pool_from_both_broker_endpoints() {
    let f = fixture().await;
    mount(&f, "a", 200, success()).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let body = json!({
        "model":"codex-auto-review", "stream":true,
        "instructions":"Keep the native approval policy.",
        "input":[{"role":"user","content":"Review the isolated fixture action."}],
        "text":{"format":{"type":"json_schema","name":"review","schema":{"type":"object"}}}
    });
    for endpoint in ["/subscription/v1/responses", "/v1/responses"] {
        let response = client
            .post(format!("http://127.0.0.1:{}{endpoint}", broker.port()))
            .bearer_auth(broker.token())
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{endpoint}");
        assert!(
            response
                .text()
                .await
                .unwrap()
                .contains("response.completed")
        );
    }
    broker.shutdown().await;
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    for request in requests {
        let upstream: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(upstream["model"], "codex-auto-review");
        assert_eq!(upstream["instructions"], body["instructions"]);
        assert_eq!(upstream["input"], body["input"]);
        assert_eq!(upstream["text"], body["text"]);
    }
    assert_eq!(f.config.catalog().len(), 1);
    assert_eq!(f.config.catalog()[0].model_id, "gpt-test");
}

#[tokio::test]
async fn auto_review_does_not_enable_a_disabled_pool_or_allow_other_hidden_models() {
    let mut f = fixture().await;
    for model in [
        "gpt-secret",
        "codex-auto-review-other",
        &route_id("codex-auto-review"),
    ] {
        let mut body = request();
        body["model"] = json!(model);
        assert_eq!(
            f.router
                .responses(HeaderMap::new(), body, false)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    f.config.enabled = false;
    f.config.save(&f.router.paths).unwrap();
    let mut body = request();
    body["model"] = json!("codex-auto-review");
    let response = f.router.responses(HeaderMap::new(), body, false).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let error: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(error["error"]["code"], "pool_review_unavailable");
    assert!(upstream_requests(&f).await.is_empty());
}

#[tokio::test]
async fn native_mcp_auto_review_preserves_allow_and_deny_for_pool_and_external_api() {
    let Some(binary) = std::env::var_os("CODEX_PLUS_NATIVE_BIN") else {
        return;
    };
    let mut f = fixture().await;
    // This test asserts a specific seat across independent tasks. Give it
    // explicit priority so active-session balancing cannot rotate the seat.
    f.config.account_priority = vec![f.ids[0].clone()];
    f.config.save(&f.router.paths).unwrap();
    Mock::given(method("POST"))
        .respond_with(|request: &wiremock::Request| {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let deny = body.to_string().contains("fixture-deny");
            let reviewed = body["model"] == "codex-auto-review";
            let mut available_tools = body["tools"].as_array().cloned().unwrap_or_default();
            for item in body["input"].as_array().into_iter().flatten() {
                if let Some(tools) = item["tools"].as_array() {
                    available_tools.extend(tools.iter().cloned());
                }
            }
            let probe_available = available_tools.iter().any(|entry| {
                entry["name"].as_str().is_some_and(|name| name.ends_with("probe"))
                    || entry["tools"].as_array().is_some_and(|tools| tools.iter().any(|child| child["name"] == "probe"))
            });
            let has_result = body["input"].as_array().is_some_and(|items| {
                items.iter().any(|item| item["type"] == "function_call_output")
            });
            let item = if reviewed || has_result {
                let text = if reviewed {
                    json!({"risk_level":if deny {"high"} else {"low"},"user_authorization":"high","outcome":if deny {"deny"} else {"allow"},"rationale":"Isolated fixture decision."}).to_string()
                } else {
                    "FIXTURE_COMPLETE".into()
                };
                json!({"type":"message","id":"fixture-message","role":"assistant","content":[{"type":"output_text","text":text}]})
            } else if !probe_available {
                json!({"type":"tool_search_call","id":"fixture-search","call_id":"fixture-search","execution":"client","arguments":{"query":"fixture probe","limit":1}})
            } else {
                let mut tool = json!({"type":"function_call","id":"fixture-call","call_id":"fixture-call","name":"mcp__fixture__probe","arguments":"{}"});
                for entry in &available_tools {
                    if entry["type"] == "namespace" && entry["tools"].as_array().is_some_and(|tools| tools.iter().any(|child| child["name"] == "probe")) {
                        tool["name"] = json!("probe");
                        tool["namespace"] = entry["name"].clone();
                    }
                }
                tool
            };
            let stream = event(json!({"type":"response.created","response":{"id":"fixture-response"}}))
                + &event(json!({"type":"response.output_item.done","output_index":0,"item":item}))
                + &event(json!({"type":"response.completed","response":{"id":"fixture-response","status":"completed","output":[item],"usage":{"input_tokens":30,"output_tokens":20,"total_tokens":50}}}));
            ResponseTemplate::new(200).insert_header("Content-Type", "text/event-stream").set_body_string(stream)
        })
        .mount(&f.server)
        .await;
    let mut store = crate::providers::ProviderStore::load(&f.router.paths).unwrap();
    store.upsert(
        serde_json::from_value(json!({"name":"fixture-external","baseUrl":f.server.uri(),"apiKey":"fixture-key","protocol":"responses","enabled":true,"models":[{"modelId":"external-test","displayName":"fixture","visible":true,"toolMode":"direct"}]})).unwrap(),
    ).unwrap();
    crate::accounts::atomic_write(
        &f.router.paths.providers_path(),
        &serde_json::to_vec(&store).unwrap(),
    )
    .unwrap();
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    fs::create_dir_all(&f.router.paths.codex_home).unwrap();
    fs::write(
        f.router.paths.codex_config(),
        format!("openai_base_url='{}'\n", f.server.uri()),
    )
    .unwrap();
    crate::config::reconcile_codex_config(&f.router.paths, broker.port()).unwrap();
    let native = crate::native_gateway::Settings::load(&f.router.paths)
        .unwrap()
        .unwrap();
    for (endpoint, route, provider) in [
        (
            "/subscription/v1".to_string(),
            route_id("gpt-test"),
            crate::config::POOL_PROVIDER_ID,
        ),
        (
            "/v1".to_string(),
            store.catalog()[0].route_id.clone(),
            crate::config::BROKER_PROVIDER_ID,
        ),
        (
            format!("/native/{}/backend-api/codex", native.capability),
            route_id("gpt-test"),
            "openai",
        ),
    ] {
        let output = tokio::process::Command::new("node")
            .env("CODEX_PLUS_NATIVE_TRACE_HOME", &f.router.paths.codex_home)
            .env("CODEX_PLUS_BROKER_TOKEN", broker.token())
            .arg(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("scripts/verify-native-auto-review.mjs"),
            )
            .arg(&binary)
            .arg(format!("http://127.0.0.1:{}{endpoint}", broker.port()))
            .arg(route)
            .arg(provider)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        print!("{}", String::from_utf8_lossy(&output.stdout));
    }
    broker.shutdown().await;
    let requests = upstream_requests(&f).await;
    let reviews = requests
        .iter()
        .filter(|request| {
            serde_json::from_slice::<Value>(&request.body).unwrap()["model"] == "codex-auto-review"
        })
        .collect::<Vec<_>>();
    assert_eq!(reviews.len(), 6);
    for request in reviews {
        assert_eq!(request.headers.get("chatgpt-account-id").unwrap(), "a");
    }
}

#[tokio::test]
async fn default_is_off_and_order_roundtrips_without_tokens() {
    let mut f = fixture().await;
    assert!(!SubscriptionConfig::default().enabled);
    f.config.account_order.reverse();
    f.config.save(&f.router.paths).unwrap();
    assert_eq!(
        SubscriptionConfig::load(&f.router.paths)
            .unwrap()
            .account_order,
        f.config.account_order
    );
    let view = f.router.view().unwrap().to_string();
    assert!(!view.contains("access_token"));
    assert!(!view.contains("refresh_token"));
    assert_eq!(f.config.catalog()[0].route_id, route_id("gpt-test"));
    f.config
        .account_order
        .push(f.config.account_order[0].clone());
    assert!(f.config.save(&f.router.paths).is_err());
}
#[tokio::test]
async fn uses_saved_order_and_forwards_full_tool_context() {
    let mut f = fixture().await;
    f.config.account_order.reverse();
    f.config.save(&f.router.paths).unwrap();
    mount(&f, "b", 200, success()).await;
    let mut body = request();
    body["input"] =
        json!([{"type":"function_call_output","call_id":"call-1","output":"previous tool result"}]);
    let r = f.router.responses(HeaderMap::new(), body, false).await;
    assert_eq!(r.status(), StatusCode::OK);
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 1);
    let b: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(b["model"], "gpt-test");
    assert_eq!(b["input"][0]["call_id"], "call-1");
    assert_eq!(b["store"], false);
}
#[tokio::test]
async fn quota_fails_over_and_next_request_skips_cooled_account() {
    let f = fixture().await;
    mount(
        &f,
        "a",
        429,
        json!({"error":{"type":"usage_limit_reached","resets_at":unix_now()+120}}).to_string(),
    )
    .await;
    mount(&f, "b", 200, success()).await;
    assert_eq!(send(&f).await.0, StatusCode::OK);
    assert_eq!(send(&f).await.0, StatusCode::OK);
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 3);
    assert!(f.router.cooling(&f.ids[0], "gpt-test"));
    assert!(!f.router.cooling(&f.ids[0], "other-model"));
}
#[tokio::test]
async fn prelude_stream_failure_cools_account_and_fails_over_before_output() {
    let f = fixture().await;
    mount(&f, "a", 200, String::new()).await;
    mount(&f, "b", 200, success()).await;
    let backoff = StudyBackoff::default();
    let response = f
        .router
        .responses_with_backoff(HeaderMap::new(), request(), Some(&backoff))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-codex-plus-account-record"], f.ids[1]);
    let text = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    assert!(std::str::from_utf8(&text).unwrap().contains("b-response"));
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].headers["chatgpt-account-id"], "a");
    assert_eq!(requests[1].headers["chatgpt-account-id"], "b");
    assert!(backoff.cooling(&f.ids[0], "gpt-test").is_some());
    assert!(backoff.cooling(&f.ids[0], "another-model").is_none());
    assert!(!f.router.cooling(&f.ids[0], "gpt-test"));
}

#[tokio::test]
async fn only_shale_retries_an_empty_stream_and_only_before_content() {
    let f = fixture().await;
    mount(&f, "a", 200, String::new()).await;
    mount(&f, "b", 200, success()).await;
    assert_eq!(send(&f).await.0, StatusCode::BAD_GATEWAY);
    assert_eq!(upstream_requests(&f).await.len(), 1);

    let f = fixture().await;
    mount(
        &f,
        "a",
        200,
        event(json!({"type":"response.output_text.delta","delta":"部分正文"})),
    )
    .await;
    mount(&f, "b", 200, success()).await;
    let backoff = StudyBackoff::default();
    let response = f
        .router
        .responses_with_backoff(HeaderMap::new(), request(), Some(&backoff))
        .await;
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let body = std::str::from_utf8(&bytes).unwrap();
    assert!(body.contains("部分正文") && body.contains("upstream_stream_error"));
    assert_eq!(upstream_requests(&f).await.len(), 1);
}
#[tokio::test]
async fn exhausted_account_without_reserves_is_retried_after_a_bounded_cooldown() {
    let f = fixture().await;
    mount(
        &f,
        "a",
        429,
        json!({"error":{
            "type":"usage_limit_reached","resets_at":unix_now()+18000
        }})
        .to_string(),
    )
    .await;
    mount(&f, "b", 200, success()).await;
    assert_eq!(send(&f).await.0, StatusCode::OK);
    assert!(f.router.cooling(&f.ids[0], "gpt-test"));
    f.server.reset().await;
    f.router
        .state
        .lock()
        .unwrap()
        .get_mut(&(f.ids[0].clone(), "gpt-test".into()))
        .unwrap()
        .retry_at = unix_now() - 1;
    mount(&f, "a", 200, success()).await;
    assert_eq!(send(&f).await.0, StatusCode::OK);
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].headers.get("chatgpt-account-id").unwrap(), "a");
}
#[tokio::test]
async fn http_200_quota_before_output_discards_failed_stream() {
    let f = fixture().await;
    mount(&f,"a",200,event(json!({"type":"response.created","response":{"id":"discard-a"}}))+&event(json!({"type":"response.failed","response":{"error":{"code":"usage_limit_reached"}}}))).await;
    mount(&f, "b", 200, success()).await;
    let (status, text) = send(&f).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!text.contains("discard-a"));
    assert!(text.contains("b-response"));
}
#[tokio::test]
async fn never_replays_after_tool_or_text_output_even_with_same_chunk_failure() {
    let f = fixture().await;
    mount(&f,"a",200,event(json!({"type":"response.output_item.added","item":{"type":"function_call","name":"write_file"}}))+&event(json!({"type":"response.failed","response":{"error":{"code":"usage_limit_reached"}}}))).await;
    mount(&f, "b", 200, success()).await;
    let (_, text) = send(&f).await;
    assert!(text.contains("write_file"));
    assert!(text.contains("response.failed"));
    assert_eq!(upstream_requests(&f).await.len(), 1);
    assert!(f.router.cooling(&f.ids[0], "gpt-test"));
}
#[tokio::test]
async fn unknown_429_or_permission_errors_do_not_rotate_or_leak_body() {
    for status in [429, 403] {
        let f = fixture().await;
        mount(
            &f,
            "a",
            status,
            json!({"error":{"code":"unknown","message":"access-token-secret"}}).to_string(),
        )
        .await;
        mount(&f, "b", 200, success()).await;
        let (actual, text) = send(&f).await;
        assert_eq!(actual.as_u16(), status);
        assert!(!text.contains("access-token-secret"));
        assert_eq!(upstream_requests(&f).await.len(), 1);
    }
}
#[tokio::test]
async fn terminal_line_is_framed_even_when_the_upstream_omits_the_blank_line() {
    for ending in ["", "\n", "\r\n", "\r\n\r", "\n\n", "\r\n\r\n"] {
        let f = fixture().await;
        let body = event(json!({"type":"response.output_text.delta","delta":"正文"}))
            + r#"data: {"type":"response.completed","response":{"status":"completed"}}"#
            + ending;
        mount(&f, "a", 200, body.clone()).await;
        let (_, text) = send(&f).await;
        assert!(text.starts_with(&body));
        assert!(text.replace("\r\n", "\n").ends_with("\n\n"), "{text:?}");
        assert!(!text.contains("response.failed"));
        assert_eq!(text.matches("response.completed").count(), 1);
    }
}

#[test]
fn terminal_padding_handles_all_splits_and_never_completes_truncated_json() {
    for kind in [
        "response.completed",
        "response.failed",
        "response.incomplete",
        "error",
    ] {
        let frame = event(json!({"type":kind})).replace('\n', "\r\n");
        for split in 0..=frame.len() {
            let mut guard = SseGuard::default();
            let (left, right) = frame.as_bytes().split_at(split);
            guard.push(left);
            let mut sent = left.to_vec();
            if !guard.terminal {
                guard.push(right);
                sent.extend_from_slice(right);
            }
            sent.extend_from_slice(guard.finish(true));
            assert!(guard.terminal);
            assert_eq!(
                String::from_utf8(sent).unwrap().replace("\r\n", "\n"),
                frame.replace("\r\n", "\n")
            );
        }
    }
    for (line, eof) in [
        (r#"data: {"type":"response.completed""#, true),
        (r#"data: {"type":"response.completed"}"#, false),
    ] {
        let mut guard = SseGuard::default();
        guard.push(line.as_bytes());
        assert!(guard.finish(eof).is_empty());
        assert!(!guard.terminal);
    }
}

#[tokio::test]
async fn unfinished_stream_gets_explicit_failure_and_is_not_replayed() {
    let f = fixture().await;
    mount(
        &f,
        "a",
        200,
        event(json!({"type":"response.output_text.delta","delta":"partial"})),
    )
    .await;
    let (_, text) = send(&f).await;
    assert!(text.contains("upstream_stream_error"));
    assert_eq!(upstream_requests(&f).await.len(), 1);
}
#[tokio::test]
async fn disabled_deleted_and_stateful_requests_cannot_escape_the_pool() {
    let mut f = fixture().await;
    let mut body = request();
    body["previous_response_id"] = json!("private-a-response");
    assert_eq!(
        f.router
            .responses(HeaderMap::new(), body, false)
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    f.config.enabled = false;
    f.config.save(&f.router.paths).unwrap();
    assert_eq!(send(&f).await.0, StatusCode::NOT_FOUND);
    assert!(upstream_requests(&f).await.is_empty());
    f.config.enabled = true;
    f.config.account_order = vec!["f".repeat(64)];
    assert!(f.config.save(&f.router.paths).is_err());
}
#[tokio::test]
async fn exhausted_accounts_are_bounded_and_report_machine_readable_error() {
    let f = fixture().await;
    for id in ["a", "b"] {
        mount(
            &f,
            id,
            429,
            json!({"error":{"code":"usage_limit_reached"}}).to_string(),
        )
        .await;
    }
    let (status, text) = send(&f).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(text.contains("subscription_exhausted"));
    assert_eq!(upstream_requests(&f).await.len(), 2);
}
#[test]
fn sse_handles_split_utf8_crlf_and_terminal_events() {
    let stream = event(json!({"type":"response.output_text.delta","delta":"你好"}))
        .replace('\n', "\r\n")
        + &event(json!({"type":"response.completed"}));
    let mut guard = SseGuard::default();
    for byte in stream.as_bytes() {
        guard.push(&[*byte]);
    }
    assert!(guard.committed);
    assert!(guard.terminal);
    assert!(guard.failure.is_none());
}
#[tokio::test]
async fn concurrent_expired_credentials_refresh_once_and_preserve_identity() {
    let f = fixture().await;
    let vault = AccountVault::new(f.router.paths.clone());
    let record = vault.import_auth(&auth("a", true)).unwrap();
    Mock::given(method("POST")).and(path("/oauth/token")).respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token":jwt(json!({"sub":"a","exp":unix_now()+3600,"client_id":"native-client"})),"refresh_token":"new-refresh-a"
        }))).expect(1).mount(&f.server).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let (a, b) = tokio::join!(
        vault.credential(&record.record_id, &client, &f.router.refresh_url, None),
        vault.credential(&record.record_id, &client, &f.router.refresh_url, None)
    );
    assert_eq!(a.unwrap().access_token, b.unwrap().access_token);
    let saved: Value = serde_json::from_slice(
        &std::fs::read(
            f.router
                .paths
                .accounts_dir()
                .join(format!("{}.json", record.record_id)),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(saved["tokens"]["refresh_token"], "new-refresh-a");
    assert!(!f.router.paths.live_auth().exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(
                f.router
                    .paths
                    .accounts_dir()
                    .join(format!("{}.json", record.record_id))
            )
            .unwrap()
            .permissions()
            .mode()
                & 0o777,
            0o600
        );
    }
}
#[tokio::test]
async fn current_live_session_is_never_refreshed_or_written() {
    let f = fixture().await;
    let raw = auth("a", true);
    atomic_write(&f.router.paths.live_auth(), &raw).unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert!(
        AccountVault::new(f.router.paths.clone())
            .credential(&f.ids[0], &client, &f.router.refresh_url, None)
            .await
            .is_err()
    );
    assert!(upstream_requests(&f).await.is_empty());
    assert_eq!(std::fs::read(f.router.paths.live_auth()).unwrap(), raw);
}
#[tokio::test]
async fn rejects_legacy_compact_and_exposes_native_pool_catalog_through_broker() {
    let f = fixture().await;
    let r = f.router.responses(HeaderMap::new(), request(), true).await;
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    assert!(upstream_requests(&f).await.is_empty());
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let url = format!("http://127.0.0.1:{}/v1/models", broker.port());
    let response = reqwest::Client::new()
        .get(url)
        .bearer_auth(broker.token())
        .send()
        .await
        .unwrap();
    let catalog: Value = response.json().await.unwrap();
    assert_eq!(catalog["data"][0]["id"], route_id("gpt-test"));
    assert_eq!(catalog["data"][0]["owned_by"], "chatgpt-subscription");
    broker.shutdown().await;
}

#[tokio::test]
async fn previous_model_compaction_is_routed_only_on_the_subscription_endpoint() {
    let mut f = fixture().await;
    mount(&f, "a", 200, success()).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let base = format!("http://127.0.0.1:{}", broker.port());
    let metadata = crate::native_gateway::client_metadata::fixture(
        &f.router.paths,
        "00000000-0000-4000-8000-000000000001",
        "gpt-test",
        258400,
        Some("fixture"),
    );
    std::fs::write(f.router.paths.codex_home.join("models_cache.json"), json!({"models":[{"slug":"gpt-test","context_window":272000,"tool_mode":"direct","comp_hash":"fixture"}]}).to_string()).unwrap();
    let body = json!({"model":"gpt-test","stream":true,"input":[
        {"role":"user","content":"history"},{"type":"compaction_trigger"}
    ],"client_metadata":metadata});
    let compact = client
        .post(format!("{base}/subscription/v1/responses"))
        .bearer_auth(broker.token())
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(compact.status(), StatusCode::OK);
    assert!(compact.text().await.unwrap().contains("response.completed"));
    let requests = upstream_requests(&f).await;
    let sent: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(sent["model"], "gpt-test");
    assert_eq!(sent["input"], body["input"]);
    assert_eq!(requests.len(), 1);

    // No alias guessing on the ordinary API endpoint, and no cross-provider route.
    for (endpoint, model) in [
        ("/v1/responses", "gpt-test"),
        ("/subscription/v1/responses", "cp-external"),
        ("/subscription/v1/responses", "gpt-unknown"),
    ] {
        let r = client
            .post(format!("{base}{endpoint}"))
            .bearer_auth(broker.token())
            .json(&json!({"model":model,"stream":true,"input":body["input"]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::NOT_FOUND, "{endpoint} {model}");
    }
    f.config.models[0].visible = false;
    f.config.enabled = false;
    f.config.save(&f.router.paths).unwrap();
    let r = client
        .post(format!("{base}/subscription/v1/responses"))
        .bearer_auth(broker.token())
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
    assert_eq!(upstream_requests(&f).await.len(), 1);
    broker.shutdown().await;
}

#[tokio::test]
async fn native_model_metadata_refuses_fallback_but_accepts_recognized_272k() {
    let Some(binary) = std::env::var_os("CODEX_PLUS_NATIVE_BIN") else {
        return;
    };
    let f = fixture().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(success()),
        )
        .mount(&f.server)
        .await;
    let mut store = crate::providers::ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"metadata fixture","baseUrl":f.server.uri(),"apiKey":"fake","protocol":"responses","models":[{"modelId":"gpt-test","visible":true,"toolMode":"deferred"}]})).unwrap()).unwrap();
    let route = store.catalog()[0].route_id.clone();
    store.save(&f.router.paths).unwrap();
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let mut config = toml_edit::DocumentMut::new();
    crate::native_gateway::Settings::reconcile(&f.router.paths, &mut config, broker.port())
        .unwrap();
    let settings = crate::native_gateway::Settings::load(&f.router.paths)
        .unwrap()
        .unwrap();
    let output = tokio::process::Command::new("node")
        .env("CODEX_PLUS_NATIVE_TRACE_HOME", &f.router.paths.codex_home)
        .arg(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("scripts/verify-native-model-metadata.mjs"),
        )
        .arg(binary)
        .arg(format!(
            "http://127.0.0.1:{}/native/{}/backend-api/codex",
            broker.port(),
            settings.capability
        ))
        .arg(route)
        .output()
        .await
        .unwrap();
    broker.shutdown().await;
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    print!("{}", String::from_utf8_lossy(&output.stdout));
    assert_eq!(
        upstream_requests(&f).await.len(),
        1,
        "only the recognized 272k model may reach upstream"
    );
}

#[tokio::test]
async fn native_inherited_history_compaction_and_pool_turn() {
    let Some(binary) = std::env::var_os("CODEX_PLUS_NATIVE_BIN") else {
        return;
    };
    let f = fixture().await;
    Mock::given(method("POST")).and(path("/responses"))
        .respond_with(|request: &wiremock::Request| {
            let body: Value=serde_json::from_slice(&request.body).unwrap();
            let compact=body["input"].as_array().unwrap().iter().any(|i|i["type"]=="compaction_trigger");
            let item=if compact { json!({"type":"compaction","encrypted_content":"offline-fixture"}) }
                else { json!({"type":"message","id":"pool-message","role":"assistant","content":[{"type":"output_text","text":"READY"}]}) };
            let stream=event(json!({"type":"response.created","response":{"id":"pool"}}))
                + &event(json!({"type":"response.output_item.done","output_index":0,"item":item}))
                + &event(json!({"type":"response.completed","response":{"id":"pool","status":"completed","output":[item],"usage":{"input_tokens":30,"output_tokens":1,"total_tokens":31}}}));
            ResponseTemplate::new(200).set_body_string(stream)
        }).mount(&f.server).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    for ambiguous in [true, false] {
        let output = tokio::process::Command::new("node")
            .env("CODEX_PLUS_NATIVE_TRACE_HOME", &f.router.paths.codex_home)
            .env("CODEX_PLUS_BROKER_TOKEN", broker.token())
            .arg(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("scripts/verify-native-pool-compaction.mjs"),
            )
            .arg(&binary)
            .arg(format!(
                "http://127.0.0.1:{}/subscription/v1",
                broker.port()
            ))
            .args(ambiguous.then_some("--ambiguous-window"))
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        if ambiguous {
            assert!(upstream_requests(&f).await.is_empty());
        }
    }
    broker.shutdown().await;
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    let compact: Value = serde_json::from_slice(&requests[0].body).unwrap();
    let turn: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert_eq!(compact["model"], "gpt-test");
    assert!(
        compact["input"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["type"] == "compaction_trigger")
    );
    assert!(
        turn["input"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["type"] == "compaction")
    );
}

#[tokio::test]
async fn native_same_model_272k_pre_turn_and_fork_compaction_succeed() {
    let Some(binary) = std::env::var_os("CODEX_PLUS_NATIVE_BIN") else {
        return;
    };
    let f = fixture().await;
    Mock::given(method("POST"))
        .and(path("/responses"))
        .respond_with(|request: &wiremock::Request| {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let compact = body["input"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["type"] == "compaction_trigger");
            let item = if compact {
                json!({"type":"compaction","encrypted_content":"offline-fixture"})
            } else {
                json!({"type":"message","id":"pool-message","role":"assistant","content":[{"type":"output_text","text":"READY"}]})
            };
            let usage = if compact {
                json!({"input_tokens":30,"output_tokens":1,"total_tokens":31})
            } else {
                json!({"input_tokens":255000,"output_tokens":1000,"total_tokens":256000})
            };
            let stream = event(json!({"type":"response.created","response":{"id":"pool"}}))
                + &event(json!({"type":"response.output_item.done","output_index":0,"item":item}))
                + &event(json!({"type":"response.completed","response":{"id":"pool","status":"completed","output":[item],"usage":usage}}));
            ResponseTemplate::new(200).set_body_string(stream)
        })
        .mount(&f.server)
        .await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(
            f.router.paths.clone(),
            f.router.clone(),
        ),
    )
    .await
    .unwrap();
    let output = tokio::process::Command::new("node")
        .env("CODEX_PLUS_NATIVE_TRACE_HOME", &f.router.paths.codex_home)
        .env("CODEX_PLUS_BROKER_TOKEN", broker.token())
        .arg(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("scripts/verify-native-pool-compaction.mjs"),
        )
        .arg(&binary)
        .arg(format!(
            "http://127.0.0.1:{}/subscription/v1",
            broker.port()
        ))
        .arg("--same-model-272k")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    broker.shutdown().await;
    let requests = upstream_requests(&f).await;
    let compactions = requests
        .iter()
        .filter(|request| {
            serde_json::from_slice::<Value>(&request.body)
                .ok()
                .and_then(|body| body["input"].as_array().cloned())
                .is_some_and(|input| input.iter().any(|i| i["type"] == "compaction_trigger"))
        })
        .count();
    assert_eq!(
        compactions, 2,
        "expected both same-thread and forked PreTurn compactions"
    );
}

#[tokio::test]
async fn second_401_skips_account_and_persists_rejection_across_models_and_config_saves() {
    let f = fixture().await;
    mount(
        &f,
        "a",
        401,
        json!({"error":{"code":"invalid_token"}}).to_string(),
    )
    .await;
    mount(&f, "b", 200, success()).await;
    Mock::given(method("POST")).and(path("/oauth/token")).respond_with(ResponseTemplate::new(200).set_body_json(json!({
        "access_token":jwt(json!({"sub":"a","exp":unix_now()+3600,"client_id":"native-client","generation":2})),"refresh_token":"rotated-a"
    }))).expect(1).mount(&f.server).await;
    assert_eq!(send(&f).await.0, StatusCode::OK);
    assert!(f.router.is_rejected_current(&f.ids[0]));
    // "读取模型" archives the account catalog; saving relies on that entry.
    crate::native_gateway::archive_official(
        &f.router.paths,
        &json!({"models":[{"slug":"gpt-test","context_window":272000,"comp_hash":"fixture","tool_mode":"code_mode_only"}]}),
    )
    .unwrap();
    f.router.save(f.config.clone()).unwrap();
    assert_eq!(send(&f).await.0, StatusCode::OK);
    let new_router = SubscriptionApi::new(f.router.paths.clone());
    assert!(new_router.is_rejected_current(&f.ids[0]));
    let requests = upstream_requests(&f).await;
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.path() == "/responses"
                && r.headers
                    .get("ChatGPT-Account-Id")
                    .is_some_and(|v| v == "a"))
            .count(),
        2
    );
    let vault = AccountVault::new(f.router.paths.clone());
    vault.import_auth(&auth("a", false)).unwrap();
    assert!(!f.router.is_rejected_current(&f.ids[0]));
}

#[tokio::test]
async fn terminal_refresh_failure_is_account_wide_and_does_not_repeat() {
    let f = fixture().await;
    AccountVault::new(f.router.paths.clone())
        .import_auth(&auth("a", true))
        .unwrap();
    Mock::given(method("POST"))
        .and(path("/oauth/token"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error":"invalid_grant"})))
        .expect(1)
        .mount(&f.server)
        .await;
    mount(&f, "b", 200, success()).await;
    assert_eq!(send(&f).await.0, StatusCode::OK);
    assert_eq!(send(&f).await.0, StatusCode::OK);
    assert!(f.router.is_rejected_current(&f.ids[0]));
    Mock::given(method("GET"))
        .and(path("/models"))
        .and(header("ChatGPT-Account-Id", "b"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"models":[{"slug":"gpt-test"}]})),
        )
        .expect(2)
        .mount(&f.server)
        .await;
    f.router.discover(f.config.clone()).await.unwrap();
    f.router.discover(f.config.clone()).await.unwrap();
    assert_eq!(
        f.server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path() == "/models"
                && r.headers
                    .get("ChatGPT-Account-Id")
                    .is_some_and(|v| v == "a"))
            .count(),
        0
    );
}

#[tokio::test]
async fn subscription_discovery_and_reset_share_default_aliases() {
    let f = fixture().await;
    Mock::given(method("GET"))
        .and(path("/models"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"models":[
            {"slug":"gpt-6.3-astra"}, {"slug":"gpt-6.2-sol"}, {"slug":"gpt-6-luna"}, {"slug":"other-model"}
        ]})))
        .mount(&f.server)
        .await;
    let mut draft = f.config.clone();
    draft.models.clear();
    let discovered = f.router.discover(draft.clone()).await.unwrap();
    let mut models = discovered["models"].clone();
    for (i, name) in ["GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6 Luna", "other-model"]
        .iter()
        .enumerate()
    {
        assert_eq!(models[i]["displayName"], *name);
        assert_eq!(models[i]["visible"], true);
    }
    models[0]["displayName"] = json!("  ");
    models[1]["displayName"] = json!("我的 Sol");
    models[1]["visible"] = json!(false);
    models[2]["displayName"] = models[2]["modelId"].clone();
    let mut payload = json!(draft);
    payload["enabled"] = json!(false);
    payload["models"] = models;
    let config: SubscriptionConfig = serde_json::from_value(payload).unwrap();
    let saved = f.router.save(config.clone()).unwrap();
    let result = &saved["config"]["models"];
    assert_eq!(result[0]["displayName"], "GPT-6.3 Astra");
    assert_eq!(result[0]["modelId"], "gpt-6.3-astra");
    assert_eq!(result[1]["displayName"], "我的 Sol");
    assert_eq!(result[1]["visible"], false);
    assert_eq!(result[2]["displayName"], "GPT-6 Luna");
    assert_eq!(&f.router.discover(config).await.unwrap()["models"], result);
}

#[tokio::test]
async fn discovery_renews_once_after_401_and_preserves_model_settings() {
    let mut f = fixture().await;
    let token =
        jwt(json!({"sub":"a","exp":unix_now()+3600,"client_id":"native-client","generation":2}));
    Mock::given(method("GET"))
        .and(path("/models"))
        .respond_with(ResponseTemplate::new(401))
        .mount(&f.server)
        .await;
    Mock::given(method("GET"))
        .and(path("/models"))
        .and(header("Authorization", format!("Bearer {token}")))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"models":[{"slug":"gpt-test"}]})),
        )
        .with_priority(1)
        .expect(1)
        .mount(&f.server)
        .await;
    Mock::given(method("POST"))
        .and(path("/oauth/token"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token":token,"refresh_token":"new-a"})),
        )
        .expect(1)
        .mount(&f.server)
        .await;
    f.config.models[0].display_name = "My alias".into();
    f.config.models[0].visible = false;
    let view = f.router.discover(f.config.clone()).await.unwrap();
    assert_eq!(view["models"][0]["displayName"], "My alias");
    assert_eq!(view["models"][0]["visible"], false);
    assert_eq!(upstream_requests(&f).await.len(), 3);
}

#[tokio::test]
async fn cancelling_usage_cannot_discard_a_rotated_credential() {
    let f = fixture().await;
    let vault = AccountVault::new(f.router.paths.clone());
    vault.import_auth(&auth("a", true)).unwrap();
    let token = jwt(json!({"sub":"a","exp":unix_now()+3600,"client_id":"native-client"}));
    let received = std::sync::Arc::new(tokio::sync::Notify::new());
    let notified = received.clone();
    let response = ResponseTemplate::new(200)
        .set_delay(Duration::from_millis(250))
        .set_body_json(json!({"access_token":token,"refresh_token":"rotated-a"}));
    Mock::given(method("POST"))
        .and(path("/oauth/token"))
        .respond_with(move |_: &wiremock::Request| {
            notified.notify_one();
            response.clone()
        })
        .expect(1)
        .mount(&f.server)
        .await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    {
        let fetch = vault.fetch_usage_with_client(&f.ids[0], &client, &f.router.refresh_url);
        tokio::select! {
            _ = received.notified() => {}
            _ = fetch => panic!("usage finished before cancellation"),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("no refresh"),
        }
    }
    // A second lookup must wait for the original commit, never rotate twice.
    let result = vault
        .credential(&f.ids[0], &client, &f.router.refresh_url, None)
        .await
        .unwrap();
    assert!(result.access_token == token);
    assert_eq!(upstream_requests(&f).await.len(), 1);
}

#[tokio::test]
async fn refresh_distinguishes_transient_failures_from_revocation() {
    for (status, code, terminal) in [
        (401, "temporarily_unavailable", false),
        (503, "invalid_grant", false),
        (400, "refresh_token_revoked", true),
        (401, "refresh_token_reused", true),
    ] {
        let f = fixture().await;
        let vault = AccountVault::new(f.router.paths.clone());
        vault.import_auth(&auth("a", true)).unwrap();
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({
                "error":{"code":code,"message":"private-response"}
            })))
            .expect(1)
            .mount(&f.server)
            .await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let error = vault
            .credential(&f.ids[0], &client, &f.router.refresh_url, None)
            .await
            .err()
            .expect("refresh must fail");
        assert!(!error.to_string().contains("private-response"));
        f.router.credential_failed(&f.ids[0], &error);
        assert_eq!(
            f.router.is_rejected_current(&f.ids[0]),
            terminal,
            "{status} {code}"
        );
        assert_eq!(f.router.cooling(&f.ids[0], "*"), !terminal);
    }
}

#[tokio::test]
async fn rejected_old_generation_cannot_block_a_concurrent_new_import() {
    let f = fixture().await;
    let vault = AccountVault::new(f.router.paths.clone());
    vault.import_auth(&auth("a", true)).unwrap();
    Mock::given(method("POST"))
        .and(path("/oauth/token"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error":"invalid_grant"})))
        .expect(1)
        .mount(&f.server)
        .await;
    let result = vault
        .credential(
            &f.ids[0],
            &reqwest::Client::new(),
            &f.router.refresh_url,
            None,
        )
        .await;
    let error = result.err().expect("old refresh rejected");
    vault.import_auth(&auth("a", false)).unwrap();
    f.router.credential_failed(&f.ids[0], &error);
    assert!(!f.router.is_rejected_current(&f.ids[0]));
}

#[tokio::test]
async fn concurrent_401s_reuse_new_generation_instead_of_refreshing_twice() {
    let f = fixture().await;
    let vault = AccountVault::new(f.router.paths.clone());
    let current = vault
        .credential(
            &f.ids[0],
            &reqwest::Client::new(),
            &f.router.refresh_url,
            None,
        )
        .await
        .unwrap();
    Mock::given(method("POST")).and(path("/oauth/token")).respond_with(ResponseTemplate::new(200).set_body_json(json!({
        "access_token":jwt(json!({"sub":"a","exp":unix_now()+3600,"client_id":"native-client","generation":2})),"refresh_token":"new-a"
    })).set_delay(Duration::from_millis(50))).expect(1).mount(&f.server).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let (a, b) = tokio::join!(
        vault.credential(
            &f.ids[0],
            &client,
            &f.router.refresh_url,
            Some(&current.access_token)
        ),
        vault.credential(
            &f.ids[0],
            &client,
            &f.router.refresh_url,
            Some(&current.access_token)
        )
    );
    assert_eq!(a.unwrap().revision, b.unwrap().revision);
}

#[tokio::test]
async fn manual_switch_waits_for_rotating_refresh_and_uses_renewed_credentials() {
    let f = fixture().await;
    let vault = AccountVault::new(f.router.paths.clone());
    vault.import_auth(&auth("a", true)).unwrap();
    Mock::given(method("POST")).and(path("/oauth/token")).respond_with(ResponseTemplate::new(200).set_body_json(json!({
        "access_token":jwt(json!({"sub":"a","exp":unix_now()+3600,"client_id":"native-client"})),"refresh_token":"new-a"
    })).set_delay(Duration::from_millis(150))).expect(1).mount(&f.server).await;
    let paths = f.router.paths.clone();
    let id = f.ids[0].clone();
    let url = f.router.refresh_url.clone();
    let refresh = tokio::spawn(async move {
        AccountVault::new(paths)
            .credential(&id, &reqwest::Client::new(), &url, None)
            .await
    });
    for _ in 0..100 {
        if !upstream_requests(&f).await.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let paths = f.router.paths.clone();
    let id = f.ids[0].clone();
    let switch =
        tokio::task::spawn_blocking(move || AccountVault::new(paths).switch_after_shutdown(&id));
    refresh.await.unwrap().unwrap();
    switch.await.unwrap().unwrap();
    let live: Value =
        serde_json::from_slice(&std::fs::read(f.router.paths.live_auth()).unwrap()).unwrap();
    assert_eq!(live["tokens"]["refresh_token"], "new-a");
}

#[tokio::test]
async fn shale_model_tests_share_jobs_and_keep_seats_private() {
    let f = fixture().await;
    let paths = &f.router.paths;
    let service: crate::BridgeService =
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone())
            .into();
    let mut broker = crate::broker::start(0, service.clone()).await.unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let url = format!("http://127.0.0.1:{}/shale/v1/model-test", broker.port());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert_eq!(
        client
            .post(&url)
            .json(&json!({"action":"overview"}))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let post = |v: Value| {
        client
            .post(&url)
            .bearer_auth(manifest["secret"].as_str().unwrap())
            .json(&v)
    };
    let vault = AccountVault::new(paths.clone());
    vault.rename_account(&f.ids[0], Some("学习主号")).unwrap();
    let quotas = json!(f.router.display_quotas());
    assert_eq!(quotas[0]["label"], "学习主号");
    assert_eq!(quotas[1]["label"], "订阅账号 2");
    let view: Value = post(json!({"action":"overview"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(view["sources"][0]["label"], "学习主号");
    assert!(!view.to_string().contains(&f.ids[0]));
    let id = &view["sources"][0]["id"];
    let start =
        json!({"action":"start","sources":[id],"model":"gpt-test","rounds":1,"effort":"high"});
    for (key, value) in [
        ("model", json!("hidden")),
        ("sources", json!([])),
        ("sources", json!([id, id])),
        ("sources", json!([f.ids[0]])),
        ("recordId", json!(f.ids[1])),
    ] {
        let mut bad = start.clone();
        bad[key] = value;
        assert!(post(bad).send().await.unwrap().status().is_client_error());
    }
    // No template is installed. The real worker must stop before touching the upstream.
    let reply: Value = post(start.clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let job_id = reply["jobId"].as_str().unwrap();
    let payload = json!({"jobId":job_id});
    let job = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let job = service.handle("/model-test/status", payload.clone()).await;
            if job["state"] != "running" {
                break job;
            }
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        job["result"]["results"][0]["key"],
        format!("account:{}:gpt-test", f.ids[0])
    );
    vault.rename_account(&f.ids[0], Some("新别名")).unwrap();
    assert_eq!(post(start).send().await.unwrap().status(), 409);
    for action in ["status", "rescore"] {
        let summary: Value = post(json!({"action":action,"jobId":job_id}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(summary["rows"][0]["label"], "新别名");
        assert_eq!(summary["rows"][0]["state"], "failed");
        for key in [&f.ids[0][..], "questions", "probes", "@example.test"] {
            assert!(!summary.to_string().contains(key));
        }
    }
    assert!(f.server.received_requests().await.unwrap().is_empty());
    broker.shutdown().await;
}

#[tokio::test]
async fn shale_stateless_turn_uses_shared_pool_without_native_rollout() {
    let f = fixture().await;
    let paths = &f.router.paths;
    crate::native_gateway::archive_official(paths,&json!({"models":[{"slug":"gpt-test","context_window":8192,"tool_mode":"direct","support_verbosity":true,"supported_reasoning_levels":[{"effort":"high"}]}]})).unwrap();
    mount(&f, "a", 200, success()).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone()),
    )
    .await
    .unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let secret = manifest["secret"].as_str().unwrap();
    assert_ne!(secret, broker.token());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{}/shale/v1", broker.port());
    let nonce = uuid::Uuid::new_v4().to_string();
    let mac = |side: &str| {
        let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
        ring::hmac::sign(&k, format!("{side}:{nonce}").as_bytes())
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    assert_eq!(
        client
            .get(format!("{url}/models"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    AccountVault::new(paths.clone())
        .import_auth(&auth("outside-pool", false))
        .unwrap();
    let now = unix_now();
    f.router.quota.record(&f.ids[0], Some(serde_json::from_value(json!({"rate_limit":{
        "primary_window":{"used_percent":12.5,"limit_window_seconds":18000,"reset_at":now+4000},
        "secondary_window":{"used_percent":70,"limit_window_seconds":604800,"reset_at":now+7000}
    }})).unwrap()));
    f.router.quota.record(&f.ids[1], Some(serde_json::from_value(json!({"rate_limit":{
        "primary_window":{"used_percent":12.5,"limit_window_seconds":18000,"reset_at":now-1},
        "secondary_window":{"used_percent":101,"limit_window_seconds":604800,"reset_at":now+9000}
    }})).unwrap()));
    let list: Value = client
        .get(format!("{url}/models"))
        .bearer_auth(mac("client"))
        .header("x-shale-nonce", &nonce)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list["proof"], mac("server"));
    assert_eq!(list["imageInput"], true);
    assert_eq!(list["functionTools"], true);
    assert_eq!(list["assistantCommentary"], true);
    assert_eq!(list["developerInput"], true);
    assert_eq!(list["orderedInput"], true);
    assert_eq!(list["turnState"], true);
    let stamp = list["quotas"][0]["updatedAt"].as_u64().unwrap();
    assert!((now * 1000..=unix_now() * 1000).contains(&stamp));
    assert_eq!(
        list["quotas"],
        json!([
            {"label":"订阅账号 1","updatedAt":stamp,"windows":[
                {"name":"5 小时","remaining":87.5,"resetsAt":(now+4000)*1000},
                {"name":"每周","remaining":30.0,"resetsAt":(now+7000)*1000}]},
            {"label":"订阅账号 2","windows":[]},
            {"label":"订阅账号 3","windows":[]}
        ])
    );
    assert!(f.server.received_requests().await.unwrap().is_empty());
    f.router.quota.clear();
    assert_eq!(list["models"][0]["contextWindow"], 7782);
    assert_eq!(list["models"][0]["id"], route_id("gpt-test"));
    assert_eq!(list["models"][0]["verbosity"], true);
    let turn = json!({"page":"a".repeat(64),"model":route_id("gpt-test"),"instructions":"study",
        "input":[{"role":"user","content":"first"},{"role":"assistant","content":"answer"},{"role":"user","content":"next"}],"effort":"high","verbosity":"medium"});
    let post = |t: &Value| {
        client
            .post(format!("{url}/responses"))
            .bearer_auth(secret)
            .json(t)
    };
    let mut bad = turn.clone();
    bad["tools"] = json!([{"type":"shell"}]);
    assert_eq!(post(&bad).send().await.unwrap().status(), 422);
    bad = turn.clone();
    bad["input"][1]["role"] = json!("developer");
    assert_eq!(post(&bad).send().await.unwrap().status(), 400);
    bad = turn.clone();
    bad["model"] = json!("gpt-test");
    assert_eq!(post(&bad).send().await.unwrap().status(), 404);
    bad = turn.clone();
    bad["input"][0]["content"] = json!("hello ".repeat(9000));
    assert_eq!(post(&bad).send().await.unwrap().status(), 413);
    assert_eq!(
        client
            .post(format!("{url}/responses"))
            .bearer_auth(broker.token())
            .json(&turn)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert!(upstream_requests(&f).await.is_empty());
    let res = post(&turn)
        .header("thread-id", "not-native")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert!(res.text().await.unwrap().contains("response.completed"));
    let calls = upstream_requests(&f).await;
    assert_eq!(calls.len(), 1);
    let body: Value = serde_json::from_slice(&calls[0].body).unwrap();
    assert_eq!(body["model"], "gpt-test");
    assert_eq!(body["instructions"], "study");
    assert_eq!(body["input"], turn["input"]);
    assert_eq!(body["text"]["verbosity"], "medium");
    assert_eq!(body["reasoning"]["effort"], "high");
    assert_eq!(body["store"], false);
    assert!(body.get("tools").is_none());
    let key = format!("shale-{}", "a".repeat(64));
    assert!(
        f.router
            .affinity
            .lock()
            .unwrap()
            .contains_key(&format!("session-id:{key}"))
    );
    let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQUFoFAAEiAN3UvgCaAAAAAElFTkSuQmCC";
    for (index, invalid) in [
        (0, "https://example.invalid/a.png"),
        (1, png),
        (0, "data:image/png;base64,ZmFrZQ=="),
    ] {
        let mut bad = turn.clone();
        bad["input"][index]["images"] = json!([invalid]);
        assert_eq!(post(&bad).send().await.unwrap().status(), 400);
    }
    let mut visual = turn.clone();
    visual["input"][2]["images"] = json!([png]);
    let res = post(&visual).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert!(res.text().await.unwrap().contains("response.completed"));
    let calls = upstream_requests(&f).await;
    let body: Value = serde_json::from_slice(&calls[1].body).unwrap();
    assert_eq!(
        body["input"][2]["content"],
        json!([{"type":"input_text","text":"next"},{"type":"input_image","image_url":png}])
    );
    if let Some(script) = std::env::var_os("SHALE_TEST_CLIENT") {
        AccountVault::new(paths.clone())
            .rename_account(&f.ids[0], Some("学习一号"))
            .unwrap();
        AccountVault::new(paths.clone())
            .rename_account(&f.ids[1], Some("学习二号"))
            .unwrap();
        mount(&f, "b", 200, success().replace("OK", "OK (B)")).await;
        let mut store = crate::providers::ProviderStore::default();
        store.upsert(serde_json::from_value(json!({"name":"Study fixture","baseUrl":f.server.uri(),"apiKey":"external-only","protocol":"responses","enabled":true,"models":[{"modelId":"gpt-test","visible":true,"toolMode":"direct"}]})).unwrap()).unwrap();
        store.save(paths).unwrap();
        Mock::given(method("POST"))
            .and(header("Authorization", "Bearer external-only"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(success()),
            )
            .mount(&f.server)
            .await;
        let result = tokio::process::Command::new("node")
            .arg(script)
            .arg(paths.state_dir.join("shale-endpoint.json"))
            .status()
            .await
            .unwrap();
        assert!(result.success());
        let calls = upstream_requests(&f).await;
        assert_eq!(calls.len(), 5);
        let bodies: Vec<Value> = calls
            .iter()
            .skip(2)
            .map(|r| serde_json::from_slice(&r.body).unwrap())
            .collect();
        for (i, b) in bodies.iter().enumerate() {
            assert_eq!(b["input"].as_array().unwrap().len(), 1 + i * 2);
            let first = b["input"][0]["content"].as_str().unwrap();
            assert!(first.contains("![[05 附件/Pasted image "));
            assert!(!b.to_string().contains("base64,"));
            if i > 0 {
                assert!(b["input"][2]["content"].is_string());
            }
            assert!(b["instructions"].as_str().unwrap().contains("Shale"));
            if let Some(tools) = b.get("tools") {
                assert!(
                    tools
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|t| t["type"] == "function")
                );
            }
            assert!(b.get("previous_response_id").is_none());
        }
        assert_eq!(bodies[0]["reasoning"]["effort"], "high");
        assert_eq!(bodies[0]["text"]["verbosity"], "medium");
        assert!(bodies[0]["prompt_cache_key"].is_string());
        assert_eq!(bodies[0]["prompt_cache_key"], bodies[1]["prompt_cache_key"]);
        assert!(bodies[2].get("prompt_cache_key").is_none());
    }
    broker.shutdown().await;
}

#[tokio::test]
async fn shale_function_tools_relay_calls_and_validate_stateless_replay() {
    let f = fixture().await;
    AccountVault::new(f.router.paths.clone())
        .rename_account(&f.ids[0], Some("学习一号"))
        .unwrap();
    let paths = &f.router.paths;
    crate::native_gateway::archive_official(
        paths,
        &json!({"models":[{
            "slug":"gpt-test","context_window":8192,"tool_mode":"direct"
        }]}),
    )
    .unwrap();
    let call =
        json!({"type":"function_call","call_id":"fixture-id","name":"read_file","arguments":"{}"});
    let usage =
        json!({"input_tokens":480,"input_tokens_details":{"cached_tokens":128},"output_tokens":23});
    let stream = event(json!({"type":"response.created","response":{"id":"fixture"}}))
        + &event(json!({"type":"response.output_item.done","output_index":0,"item":call}))
        + &event(
            json!({"type":"response.completed","response":{"id":"fixture","status":"completed","output":[call],"usage":usage}}),
        );
    Mock::given(method("POST"))
        .and(path("/responses"))
        .respond_with(move |req: &wiremock::Request| {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let content = if body["input"].as_array().unwrap().len() == 1 {
                stream.clone()
            } else {
                success()
            };
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(content)
        })
        .mount(&f.server)
        .await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone()),
    )
    .await
    .unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{}/shale/v1/responses", broker.port());
    let post = |t: &Value| {
        client
            .post(&url)
            .bearer_auth(manifest["secret"].as_str().unwrap())
            .json(t)
    };
    let mut turn = json!({"page":"b".repeat(64),"model":route_id("gpt-test"),"instructions":"study",
        "input":[{"role":"user","content":"question"}],
        "tools":[{"type":"function","name":"read_file","description":"read note","parameters":{"type":"object","properties":{}},"strict":false}]});
    let res = post(&turn).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert!(!res.headers().contains_key("x-codex-plus-account-record"));
    let account = res.headers()["x-shale-account"].to_str().unwrap();
    assert!(!account.contains(&f.ids[0]));
    let (_, label) = account.split_once('.').unwrap();
    assert_eq!(
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(label)
            .unwrap(),
        "学习一号".as_bytes()
    );
    let text = res.text().await.unwrap();
    assert!(
        text.contains("response.output_item.done")
            && text.contains("fixture-id")
            && text.contains("response.completed")
    );
    assert!(!text.contains("response.output_text.delta"));
    let completed = text
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line.strip_prefix("data:")?).ok())
        .find(|e| e["type"] == "response.completed")
        .unwrap();
    assert_eq!(completed["response"]["usage"], usage);
    let result = json!({"type":"function_call_output","call_id":"fixture-id","output":"example"});
    for invalid in [
        json!([call]),
        json!([result]),
        json!([call, result, result]),
        json!([call, result, call, result]),
        json!([{"type":"function_call","call_id":"fixture-id","name":"other","arguments":"{}"},result]),
        json!([{"type":"message","role":"user","phase":"commentary","content":"不允许"},call,result]),
        json!([{"type":"reasoning","encrypted_content":"","summary":[]},call,result]),
    ] {
        turn["toolItems"] = invalid;
        assert_eq!(post(&turn).send().await.unwrap().status(), 400);
    }
    turn["toolItems"] = json!([{"type":"item_reference","id":"remote"}]);
    assert_eq!(post(&turn).send().await.unwrap().status(), 422);
    turn["toolItems"] = json!([{"type":"reasoning","encrypted_content":"fixture","summary":[]},{"type":"message","role":"assistant","phase":"commentary","content":"先读取文件。"},call,result,
        {"type":"function_call","call_id":"bad","name":"unknown","arguments":"{}"},
        {"type":"function_call_output","call_id":"bad","output":"{\"error\":\"未知工具\"}"}]);
    let mut too_large = turn.clone();
    too_large["toolItems"][3]["output"] = json!("token ".repeat(8000));
    assert_eq!(post(&too_large).send().await.unwrap().status(), 413);
    let res = post(&turn).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert!(res.text().await.unwrap().contains("OK"));
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    for req in &requests {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        assert_eq!(body["tools"], turn["tools"]);
        assert_eq!(body["include"], json!(["reasoning.encrypted_content"]));
        assert_eq!(body["store"], false);
        assert!(body.get("toolItems").is_none());
    }
    let body: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert_eq!(
        &body["input"].as_array().unwrap()[1..],
        turn["toolItems"].as_array().unwrap()
    );
    assert_eq!(body["input"][2]["content"], "先读取文件。");
    assert_eq!(body["input"][4]["output"], "example");
    broker.shutdown().await;
}

#[tokio::test]
async fn shale_ordered_items_support_developer_interleaved_tools_and_turn_state() {
    let f = fixture().await;
    let paths = &f.router.paths;
    crate::native_gateway::archive_official(
        paths,
        &json!({"models":[{
            "slug":"gpt-test","context_window":8192,"tool_mode":"direct"
        }]}),
    )
    .unwrap();
    let call1 =
        json!({"type":"function_call","call_id":"call-1","name":"read_file","arguments":"{}"});
    let out1 = json!({"type":"function_call_output","call_id":"call-1","output":"{\"ok\":true}"});
    let call2 =
        json!({"type":"function_call","call_id":"call-2","name":"read_file","arguments":"{}"});
    let out2 = json!({"type":"function_call_output","call_id":"call-2","output":"{\"ok\":2}"});
    let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQUFoFAAEiAN3UvgCaAAAAAElFTkSuQmCC";
    Mock::given(method("POST"))
        .and(path("/responses"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .insert_header("x-codex-turn-state", "sticky-token-abc")
                .set_body_string(success()),
        )
        .mount(&f.server)
        .await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone()),
    )
    .await
    .unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{}/shale/v1/responses", broker.port());
    let post = |t: &Value| {
        client
            .post(&url)
            .bearer_auth(manifest["secret"].as_str().unwrap())
            .json(t)
    };
    let turn_id = uuid::Uuid::new_v4().to_string();
    let tools = json!([{"type":"function","name":"read_file","description":"read","parameters":{"type":"object","properties":{}},"strict":false}]);
    let base = json!({
        "page": "c".repeat(64),
        "model": route_id("gpt-test"),
        "instructions": "",
        "turnId": turn_id,
        "tools": tools,
        "items": [
            {"type":"message","role":"developer","content":"static system prompt"},
            {"type":"message","role":"user","content":"turn 1"},
            {"type":"reasoning","encrypted_content":"enc-1","summary":[]},
            {"type":"message","role":"assistant","phase":"commentary","content":"reading"},
            call1,
            out1,
            {"type":"message","role":"user","content":"image result","images":[png]},
            {"type":"message","role":"assistant","content":"turn 1 answer"},
            {"type":"message","role":"developer","content":"delta memory"},
            {"type":"message","role":"user","content":"turn 2"}
        ]
    });
    // Validation checks
    for bad in [
        {
            let mut v = base.clone();
            v["input"] = json!([{"role":"user","content":"dup"}]);
            v
        },
        {
            let mut v = base.clone();
            v["items"][0]["images"] = json!([png]);
            v
        },
        {
            let mut v = base.clone();
            v["items"] = json!([{"type":"message","role":"developer","content":"only dev"}]);
            v
        },
        {
            let mut v = base.clone();
            v["items"] = json!([{"type":"message","role":"developer","content":"dev"}, call1, {"type":"message","role":"user","content":"dangling"}]);
            v
        },
        {
            let mut v = base.clone();
            v["turnId"] = json!("not-a-uuid");
            v
        },
    ] {
        assert_eq!(post(&bad).send().await.unwrap().status(), 400);
    }

    // Step 1 of turn 2: establishes sticky x-codex-turn-state.
    let res1 = post(&base).send().await.unwrap();
    assert_eq!(res1.status(), 200);
    let trace1 = res1.headers()["x-shale-route"].to_str().unwrap().to_owned();
    let sample1 = trace1.strip_suffix(".new.0").unwrap();
    assert_eq!(sample1.len(), 32);
    assert!(uuid::Uuid::parse_str(sample1).is_ok());
    assert!(res1.text().await.unwrap().contains("OK"));

    // Step 2 of same turn 2 (after tool call): replays x-codex-turn-state, preserves interleaved order.
    let mut step2 = base.clone();
    step2["items"].as_array_mut().unwrap().push(call2);
    step2["items"].as_array_mut().unwrap().push(out2);
    let res2 = post(&step2).send().await.unwrap();
    assert_eq!(res2.status(), 200);
    let trace2 = res2.headers()["x-shale-route"].to_str().unwrap();
    assert_ne!(trace2.strip_suffix(".same.1").unwrap(), sample1);
    assert!(res2.text().await.unwrap().contains("OK"));

    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    assert!(
        requests
            .iter()
            .all(|r| !r.headers.contains_key("x-shale-route"))
    );
    assert!(requests[0].headers.get("x-shale-turn-id").is_none());
    assert!(requests[0].headers.get("x-codex-turn-state").is_none());
    assert!(requests[1].headers.get("x-shale-turn-id").is_none());
    assert_eq!(
        requests[1]
            .headers
            .get("x-codex-turn-state")
            .and_then(|v| v.to_str().ok()),
        Some("sticky-token-abc")
    );
    let body2: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert_eq!(body2["instructions"], "");
    assert_eq!(body2["input"][0]["role"], "developer");
    assert_eq!(body2["input"][0]["content"], "static system prompt");
    assert_eq!(body2["input"][6]["role"], "user");
    assert_eq!(body2["input"][6]["content"][1]["type"], "input_image");
    assert_eq!(body2["input"][7]["role"], "assistant");
    assert_eq!(body2["input"][8]["role"], "developer");
    assert_eq!(body2["input"][11]["type"], "function_call_output");

    // A new turn keeps page affinity but must not send an earlier turn's state.
    let mut next = base.clone();
    next["turnId"] = json!(uuid::Uuid::new_v4().to_string());
    let res3 = post(&next).send().await.unwrap();
    assert!(
        res3.headers()["x-shale-route"]
            .to_str()
            .unwrap()
            .ends_with(".same.0")
    );
    assert!(res3.text().await.unwrap().contains("OK"));
    let logs = fs::read_to_string(paths.log_path()).unwrap();
    let routes = logs
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|row| row["event"] == "subscription.shale.route")
        .collect::<Vec<_>>();
    assert_eq!(routes.len(), 3);
    assert_eq!(routes[0]["details"]["sample"], sample1);
    assert_eq!(routes[1]["details"]["turnStateSent"], true);
    assert!(!logs.contains("sticky-token-abc"));
    assert!(!logs.contains("static system prompt"));
    let key = Some("session-id:shale-isolated");
    assert_eq!(f.router.bind_session(key, &f.ids[0]), "new");
    assert_eq!(f.router.bind_session(key, &f.ids[1]), "changed");
    broker.shutdown().await;
}

mod astra_pool;
mod audio;

#[tokio::test]
async fn model_assignment_never_fails_over_to_an_unassigned_seat() {
    let mut f = fixture().await;
    f.config
        .model_accounts
        .insert("gpt-test".into(), vec![f.ids[0].clone()]);
    f.config.save(&f.router.paths).unwrap();
    mount(
        &f,
        "a",
        429,
        json!({"error":{"type":"usage_limit_reached","resets_at":unix_now()+120}}).to_string(),
    )
    .await;
    mount(&f, "b", 200, success()).await;
    assert!(!send(&f).await.0.is_success());
    assert!(!send(&f).await.0.is_success());
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].headers["chatgpt-account-id"], "a");
}

#[tokio::test]
async fn shale_astra_check_covers_all_accounts_and_sanitizes_results() {
    let mut f = fixture().await;
    // Remove seat 1 from model assignment and accountOrder to verify Astra check still covers it.
    f.config.account_order = vec![f.ids[0].clone()];
    f.config
        .model_accounts
        .insert("gpt-test".into(), vec![f.ids[0].clone()]);
    f.config.save(&f.router.paths).unwrap();
    let paths = &f.router.paths;
    let service: crate::BridgeService =
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone())
            .into();
    let mut broker = crate::broker::start(0, service.clone()).await.unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let secret = manifest["secret"].as_str().unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let nonce = uuid::Uuid::new_v4().to_string();
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let client_mac: String = ring::hmac::sign(&key, format!("client:{nonce}").as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let models: Value = client
        .get(format!(
            "http://127.0.0.1:{}/shale/v1/models",
            broker.port()
        ))
        .bearer_auth(client_mac)
        .header("x-shale-nonce", &nonce)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(models["astraCheck"], true);

    let url = format!("http://127.0.0.1:{}/shale/v1/model-test", broker.port());
    let post = |v: Value| client.post(&url).bearer_auth(secret).json(&v);
    let view: Value = post(json!({"action":"overview"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let astra_accounts = view["astraAccounts"].as_array().unwrap();
    assert_eq!(astra_accounts.len(), 2);
    assert!(!view.to_string().contains(&f.ids[0]));
    assert!(!view.to_string().contains(&f.ids[1]));

    // Reject unknown/raw account id with 409.
    assert_eq!(
        post(json!({"action":"astraCheck","account":f.ids[1]}))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );

    // Mount text (top_p=1.0) and audio (stream rejection) on seat 1 ("b").
    let text_sse = format!(
        "event: response.created\ndata: {}\n\nevent: response.completed\ndata: {}\n\n",
        json!({"type":"response.created","response":{"id":"r1","top_p":1.0}}),
        json!({"type":"response.completed","response":{"id":"r1","top_p":1.0,"status":"completed"}})
    );
    let audio_sse = format!(
        "event: response.failed\ndata: {}\n\n",
        json!({"type":"response.failed","response":{"error":{"code":"unsupported_audio_input","message":"Audio input is not supported by this model"}}})
    );
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "b"))
        .and(wiremock::matchers::body_string_contains("input_audio"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(audio_sse),
        )
        .mount(&f.server)
        .await;
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "b"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(text_sse),
        )
        .mount(&f.server)
        .await;

    let seat1_handle = astra_accounts[1]["id"].as_str().unwrap();
    let reply: Value = post(json!({"action":"astraCheck","account":seat1_handle,"batch":true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reply["status"], "ok");
    assert_eq!(reply["model"], "gpt-6.3-astra");
    assert_eq!(reply["topP"], json!({"status":"ok","value":1.0}));
    assert_eq!(
        reply["audio"],
        json!({"status":"rejected","http":200,"stream":true})
    );
    broker.shutdown().await;
}

#[tokio::test]
async fn shale_accounts_bridge_manages_pool_and_blocks_restart_actions() {
    let f = fixture().await;
    let paths = &f.router.paths;
    let service: crate::BridgeService =
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone())
            .into();
    let mut broker = crate::broker::start(0, service.clone()).await.unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let secret = manifest["secret"].as_str().unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let nonce = uuid::Uuid::new_v4().to_string();
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let client_mac: String = ring::hmac::sign(&key, format!("client:{nonce}").as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let models: Value = client
        .get(format!(
            "http://127.0.0.1:{}/shale/v1/models",
            broker.port()
        ))
        .bearer_auth(client_mac)
        .header("x-shale-nonce", &nonce)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(models["accountManagement"], true);

    let url = format!("http://127.0.0.1:{}/shale/v1/accounts", broker.port());
    // Reject unauthorized requests
    assert_eq!(
        client
            .post(&url)
            .json(&json!({"action":"list"}))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    // Reject Codex-restarting switch/webLogin actions
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(secret)
            .json(&json!({"action":"switch","recordId":f.ids[0]}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    let listed: Value = client
        .post(&url)
        .bearer_auth(secret)
        .json(&json!({"action":"list"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["status"], "ok");
    assert_eq!(listed["accounts"].as_array().unwrap().len(), 2);
    assert!(listed["subscription"]["config"].is_object());

    let renamed: Value = client
        .post(&url)
        .bearer_auth(secret)
        .json(&json!({"action":"rename","recordId":f.ids[0],"alias":"主力号"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(renamed["status"], "ok");
    assert_eq!(renamed["account"]["alias"], "主力号");

    let mut cfg = listed["subscription"]["config"].clone();
    cfg["enabled"] = json!(false);
    cfg["forcePriority"] = json!(true);
    let saved: Value = client
        .post(&url)
        .bearer_auth(secret)
        .json(&json!({"action":"saveSubscription","config":cfg}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["status"], "ok", "{saved}");
    assert_eq!(saved["config"]["forcePriority"], true);
    broker.shutdown().await;
}
