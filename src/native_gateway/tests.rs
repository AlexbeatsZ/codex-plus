use super::*;
use crate::providers::{ProviderStore, SaveRequest};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

#[test]
fn fixed_prompt_guard_does_not_confuse_history_or_images_with_fixed_tools() {
    let huge = "fixed tool description ".repeat(12000);
    assert!(
        check_fixed_prompt(
            &json!({"tools":[{"type":"function","description":huge}]}),
            32768
        )
        .is_err()
    );
    assert!(check_fixed_prompt(&json!({"instructions":huge}), 32768).is_err());
    assert!(
        check_fixed_prompt(
            &json!({"input":[{"role":"developer","content":huge}]}),
            32768
        )
        .is_err()
    );
    // Large history remains the native client's compaction responsibility.
    assert!(check_fixed_prompt(&json!({"input":[{"role":"user","content":huge}]}), 32768).is_ok());
    assert!(
        check_fixed_prompt(
            &json!({"input":[{"type":"input_image","image_url":huge}]}),
            32768
        )
        .is_ok()
    );
    assert!(check_fixed_prompt(&json!({"instructions":huge}), 128000).is_ok());
    assert!(check_fixed_prompt_at_limit(&json!({"instructions":huge}), 128000, 20000).is_err());
}

#[tokio::test]
async fn oversized_tools_never_reach_any_upstream_including_compaction_and_legacy_routes() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let upstream = MockServer::start().await;
    let mut store = ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"test","baseUrl":upstream.uri(),"apiKey":"fake","protocol":"responses","models":[{"modelId":"unknown","visible":true,"contextWindow":32768,"toolMode":"direct"},{"modelId":"unset","visible":true}]})).unwrap()).unwrap();
    let route = store.catalog()[0].route_id.clone();
    let unset = store.catalog()[1].route_id.clone();
    store.save(&paths).unwrap();
    let mut broker = crate::broker::start_on_port(paths.clone(), 0)
        .await
        .unwrap();
    let mut config = DocumentMut::new();
    Settings::reconcile(&paths, &mut config, broker.port()).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    // The guard budgets against the catalog entry the client received.
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(
        paths.codex_home.join("models_cache.json"),
        json!({"models":[{"slug":"unknown","context_window":32768}]}).to_string(),
    )
    .unwrap();
    fs::write(paths.state_dir.join("subscription.json"), json!({"enabled":true,"accountOrder":["fake"],"models":[{"modelId":"unknown","visible":true}]}).to_string()).unwrap();
    let pool = crate::subscription::route_id("unknown");
    let native = format!("/native/{}/backend-api/codex", settings.capability);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for (endpoint, model) in [
        (format!("{native}/responses"), route.clone()),
        (format!("{native}/responses/compact"), route.clone()),
        ("/v1/responses".into(), route),
        ("/subscription/v1/responses".into(), "unknown".into()),
        (format!("{native}/responses"), pool),
    ] {
        for _ in 0..2 {
            let response = client.post(format!("http://127.0.0.1:{}{endpoint}", broker.port()))
                .bearer_auth(broker.token())
                .json(&json!({"model":model,"input":[],"tools":[{"type":"function","description":"fixed tool description ".repeat(12000)}]}))
                .send().await.unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{endpoint}");
            assert!(response.text().await.unwrap().contains("请求未发送"));
        }
    }
    // Even a tiny request is refused for an unconfigured route: sending it
    // would mean guessing the window and the relay's tool support.
    for endpoint in [format!("{native}/responses"), "/v1/responses".to_string()] {
        let response = client
            .post(format!("http://127.0.0.1:{}{endpoint}", broker.port()))
            .bearer_auth(broker.token())
            .json(&json!({"model":unset,"input":[]}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{endpoint}");
        assert!(response.text().await.unwrap().contains("尚未配置"));
    }
    assert!(upstream.received_requests().await.unwrap().is_empty());
    broker.shutdown().await;
}

#[test]
fn explicit_window_and_chat_protocol_preserve_consistent_capabilities() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let mut store = ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"chat","baseUrl":"https://example.test","apiKey":"fake","protocol":"chatCompletions","models":[{"modelId":"known","visible":true,"contextWindow":64000}]})).unwrap()).unwrap();
    store.save(&paths).unwrap();
    let settings = Settings {
        capability: "test".into(),
        original_base: None,
        original_catalog: None,
    };
    let result = catalog_with(&paths,&ApiIntegrations::new(paths.clone()),&settings,vec![json!({"slug":"known","context_window":500000,"max_context_window":900000,"auto_compact_token_limit":450000,"tool_mode":"code_mode_only","supports_search_tool":true})]).unwrap();
    let model = &result["models"][1];
    assert_eq!(model["context_window"], 64000);
    assert_eq!(model["max_context_window"], 64000);
    assert_eq!(model["auto_compact_token_limit"], 57600);
    assert_eq!(model["tool_mode"], "direct");
    assert_eq!(model["supports_search_tool"], false);
}

fn paths(temp: &tempfile::TempDir) -> AccountPaths {
    AccountPaths {
        codex_home: temp.path().join("home"),
        state_dir: temp.path().join("state"),
        usage_endpoint: String::new(),
    }
}

#[test]
fn simultaneous_catalog_versions_cannot_lose_archived_models() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    std::thread::scope(|scope| {
        for index in 0..8 {
            let paths = &paths;
            let barrier = barrier.clone();
            scope.spawn(move || {
                barrier.wait();
                archive_templates(
                    paths,
                    &[json!({"slug":format!("model-{index}"),"context_window":500000})],
                )
                .unwrap();
            });
        }
    });
    assert_eq!(
        read_entries(&paths.state_dir.join(TEMPLATE_ARCHIVE)).len(),
        8
    );
}

#[test]
fn config_preserves_identity_original_endpoint_and_unknown_settings() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let mut config: DocumentMut =
        "openai_base_url='https://original.example/v1'\nmodel_provider='openai'\nfoo='preserved'\n"
            .parse()
            .unwrap();
    Settings::reconcile(&paths, &mut config, 1234).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    assert_eq!(
        settings.original_base.as_deref(),
        Some("https://original.example/v1")
    );
    assert_eq!(config["model_provider"].as_str(), Some("openai"));
    assert_eq!(config["foo"].as_str(), Some("preserved"));
    Settings::reconcile(&paths, &mut config, 2345).unwrap();
    assert_eq!(
        Settings::load(&paths).unwrap().unwrap().capability,
        settings.capability
    );
    assert!(
        config["openai_base_url"]
            .as_str()
            .unwrap()
            .contains(":2345/")
    );
    config["openai_base_url"] = value("https://external-change.example");
    assert!(Settings::reconcile(&paths, &mut config, 3456).is_err());
    assert!(!paths.live_auth().exists());
}

#[test]
fn catalog_uses_real_capabilities_and_keeps_same_name_channels_distinct() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(paths.codex_home.join("models_cache.json"), json!({"models":[{"slug":"known","context_window":123456,"input_modalities":["text","image"],"use_responses_lite":true},{"slug":"cp-stale"}]}).to_string()).unwrap();
    let mut config = DocumentMut::new();
    Settings::reconcile(&paths, &mut config, 1).unwrap();
    let mut store = ProviderStore::default();
    // "two" leaves its unmatched model unconfigured, so nothing is guessed for it.
    for (name, unknown) in [
        (
            "one",
            json!({"modelId":"unknown","visible":true,"contextWindow":32768,"toolMode":"direct"}),
        ),
        ("two", json!({"modelId":"unknown","visible":true})),
    ] {
        let request: SaveRequest = serde_json::from_value(json!({"name":name,"baseUrl":"https://example.test/v1","apiKey":"PRIVATE","protocol":"responses","enabled":true,"models":[{"modelId":"known","displayName":"alias","visible":true,"toolMode":"direct"},unknown]})).unwrap();
        store.upsert(request).unwrap();
    }
    store.save(&paths).unwrap();
    let apis = ApiIntegrations::new(paths.clone());
    let settings = Settings::load(&paths).unwrap().unwrap();
    let result = catalog(&paths, &apis, &settings).unwrap();
    let models = result["models"].as_array().unwrap();
    assert_eq!(models.len(), 4);
    for name in ["one/alias", "two/alias", "one/unknown"] {
        assert!(models.iter().any(|m| m["display_name"] == name));
    }
    assert!(!result.to_string().contains("PRIVATE"));
    assert!(models.iter().all(|m| m["slug"] != "cp-stale"));
    assert_eq!(
        models
            .iter()
            .filter(|m| m["context_window"] == 123456)
            .count(),
        3
    );
    assert_eq!(
        models
            .iter()
            .filter(|m| m["context_window"] == 32768)
            .count(),
        1
    );
    assert!(models[1..].iter().all(|m| m["use_responses_lite"] == false));
    assert!(
        apis.catalog()
            .iter()
            .all(|m| m.native_provider_id == "openai")
    );
}

#[test]
fn subscription_keeps_deferred_tools_and_routes_never_shrink_to_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    fs::create_dir_all(&paths.codex_home).unwrap();
    let native = |slug: &str, window: u64| json!({"slug":slug,"context_window":window,"max_context_window":window,"input_modalities":["text","image"],"use_responses_lite":true,"tool_mode":"code_mode_only","supports_search_tool":true,"experimental_supported_tools":["clock"]});
    fs::write(
        paths.codex_home.join("models_cache.json"),
        json!({"models":[native("small", 272000), native("big", 500000)]}).to_string(),
    )
    .unwrap();
    let mut config = DocumentMut::new();
    Settings::reconcile(&paths, &mut config, 1).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    fs::write(
        paths.state_dir.join("subscription.json"),
        json!({"enabled":true,"accountOrder":["seat"],"models":[{"modelId":"big","visible":true},{"modelId":"future","visible":true}]}).to_string(),
    )
    .unwrap();
    let mut store = ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"relay","baseUrl":"https://example.test/v1","apiKey":"PRIVATE","protocol":"responses","enabled":true,"models":[{"modelId":"vendor/big","visible":true,"toolMode":"deferred"},{"modelId":"vendor/small","visible":true}]})).unwrap()).unwrap();
    store.save(&paths).unwrap();
    let apis = ApiIntegrations::new(paths.clone());
    let find = |result: &Value, slug: &str| {
        result["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["slug"] == slug)
            .cloned()
            .unwrap()
    };
    let relay = store.catalog()[0].route_id.clone();
    let pool = crate::subscription::route_id("big");
    // A later official refresh omits "big"; archived capabilities still apply.
    archive_templates(&paths, &[native("small", 272000), native("big", 500000)]).unwrap();
    fs::remove_file(paths.codex_home.join("models_cache.json")).unwrap();
    let result = catalog_with(&paths, &apis, &settings, vec![native("small", 272000)]).unwrap();
    let subscription = find(&result, &pool);
    assert_eq!(subscription["display_name"], "Codex/big");
    assert_eq!(subscription["context_window"], 500000);
    assert_eq!(subscription["tool_mode"], "code_mode_only");
    assert_eq!(subscription["supports_search_tool"], true);
    assert_eq!(
        subscription["experimental_supported_tools"],
        json!(["clock"])
    );
    assert_eq!(subscription["use_responses_lite"], false);
    // Neither an unknown subscription model nor a relay whose tool support was
    // never declared is offered with borrowed capabilities.
    let slugs = result.to_string();
    assert!(!slugs.contains(&crate::subscription::route_id("future")));
    assert!(!slugs.contains(&store.catalog()[1].route_id));
    // A matched window is a model fact; deferred tools are the user's declaration.
    let external = find(&result, &relay);
    assert_eq!(external["context_window"], 500000);
    assert_eq!(external["tool_mode"], "code_mode_only");
    assert_eq!(external["supports_search_tool"], true);
    assert_eq!(external["experimental_supported_tools"], json!([]));
    assert!(!result.to_string().contains("PRIVATE"));
}

#[test]
fn zstd_decodes_before_routing_and_original_body_stays_opaque() {
    let raw = br#"{"model":"cp-test","input":[]}"#;
    let bytes = Bytes::from(zstd::stream::encode_all(raw.as_slice(), 1).unwrap());
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_ENCODING, "zstd".parse().unwrap());
    assert_eq!(decode(&headers, &bytes).unwrap()["model"], "cp-test");
    let invalid = decode(&headers, &Bytes::from_static(b"invalid")).unwrap_err();
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
}

#[test]
fn oversized_zstd_body_is_reported_as_too_large_not_malformed() {
    let mut raw = br#"{"model":"cp-test","input":""#.to_vec();
    raw.resize(LIMIT + 16, b'A');
    raw.extend_from_slice(br#""}"#);
    let bytes = Bytes::from(zstd::stream::encode_all(raw.as_slice(), 1).unwrap());
    assert!(bytes.len() < LIMIT);
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_ENCODING, "zstd".parse().unwrap());
    let error = decode(&headers, &bytes).unwrap_err();
    assert!(matches!(error, DecodeError::TooLarge));
    assert_eq!(error.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(!error.to_string().contains("格式无效"));

    headers.insert(header::CONTENT_ENCODING, "br".parse().unwrap());
    let error = decode(&headers, &Bytes::from_static(b"{}")).unwrap_err();
    assert_eq!(error.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
}

#[test]
fn live_login_cannot_be_injected_into_a_third_party_original_endpoint() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let settings = Settings {
        capability: "test".into(),
        original_base: Some("https://external.example/v1".into()),
        original_catalog: None,
    };
    assert!(!settings.may_use_live_login());
    assert!(official_headers(&paths, &settings, &HeaderMap::new()).is_err());
    let mut own = HeaderMap::new();
    own.insert(
        header::AUTHORIZATION,
        "Bearer explicit-own-key".parse().unwrap(),
    );
    assert_eq!(
        official_headers(&paths, &settings, &own).unwrap()[header::AUTHORIZATION],
        "Bearer explicit-own-key"
    );
}

#[test]
fn compaction_route_is_per_thread_persistent_and_reviewer_does_not_replace_it() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let mut a = HeaderMap::new();
    a.insert("thread-id", "a".parse().unwrap());
    let mut b = HeaderMap::new();
    b.insert("thread-id", "b".parse().unwrap());
    assert_eq!(
        remember_route(&paths, &a, "cp-api", false).unwrap(),
        "cp-api"
    );
    assert_eq!(
        remember_route(&paths, &a, "codex-auto-review", false).unwrap(),
        "cp-api"
    );
    assert_eq!(
        remember_route(&paths, &b, "codex-auto-review", false).unwrap(),
        "codex-auto-review"
    );
    let mut guardian = HeaderMap::new();
    guardian.insert("thread-id", "guardian-child".parse().unwrap());
    guardian.insert("session-id", "a".parse().unwrap());
    guardian.insert("x-codex-parent-thread-id", "a".parse().unwrap());
    assert_eq!(
        remember_route(&paths, &guardian, "codex-auto-review", false).unwrap(),
        "cp-api"
    );
    guardian.insert(
        "x-codex-parent-thread-id",
        "unknown-parent".parse().unwrap(),
    );
    assert_eq!(
        remember_route(&paths, &guardian, "codex-auto-review", false).unwrap(),
        "codex-auto-review"
    );
    guardian.remove("x-codex-parent-thread-id");
    assert_eq!(
        remember_route(&paths, &guardian, "codex-auto-review", false).unwrap(),
        "cp-api"
    );
    assert_eq!(remember_route(&paths, &a, "real", true).unwrap(), "cp-api");
    assert_eq!(remember_route(&paths, &b, "real", true).unwrap(), "real");
    remember_route(&paths, &a, "official", false).unwrap();
    assert_eq!(
        remember_route(&paths, &a, "codex-auto-review", false).unwrap(),
        "codex-auto-review"
    );
    assert_eq!(remember_route(&paths, &a, "real", true).unwrap(), "real");
}

#[test]
fn spawned_children_follow_the_parent_managed_channel() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let pool_parent = crate::subscription::route_id("gpt-parent");
    let pool_child = crate::subscription::route_id("gpt-child");
    let headers = |thread: &str, parent: Option<&str>| {
        let mut h = HeaderMap::new();
        h.insert("thread-id", thread.parse().unwrap());
        if let Some(parent) = parent {
            h.insert("x-codex-parent-thread-id", parent.parse().unwrap());
            h.insert("x-openai-subagent", "collab_spawn".parse().unwrap());
        }
        h
    };
    let only_child = |r: &str| r == pool_child;
    remember_route(&paths, &headers("pool", None), &pool_parent, false).unwrap();
    remember_route(&paths, &headers("api", None), "cp-api", false).unwrap();
    remember_route(&paths, &headers("official", None), "gpt-child", false).unwrap();
    // A pool parent keeps the child's chosen model inside the pool.
    assert_eq!(
        remember_route_with(
            &paths,
            &headers("c1", Some("pool")),
            "gpt-child",
            false,
            &only_child
        )
        .unwrap(),
        pool_child
    );
    // The pool does not offer the chosen model: use the parent's pool model.
    assert_eq!(
        remember_route_with(
            &paths,
            &headers("c2", Some("pool")),
            "gpt-other",
            false,
            &only_child
        )
        .unwrap(),
        pool_parent
    );
    assert_eq!(
        remember_route(&paths, &headers("c3", Some("api")), "gpt-child", false).unwrap(),
        "cp-api"
    );
    // Official parents and unknown parents keep official ownership.
    assert_eq!(
        remember_route(&paths, &headers("c4", Some("official")), "gpt-child", false).unwrap(),
        "gpt-child"
    );
    assert_eq!(
        remember_route(&paths, &headers("c5", Some("missing")), "gpt-child", false).unwrap(),
        "gpt-child"
    );
    // Only spawn_agent children inherit; other subagent kinds do not.
    let mut memory = headers("c6", Some("pool"));
    memory.insert("x-openai-subagent", "memory_consolidation".parse().unwrap());
    assert_eq!(
        remember_route(&paths, &memory, "gpt-child", false).unwrap(),
        "gpt-child"
    );
    // Grandchildren inherit through the recorded child, and compaction stays.
    assert_eq!(
        remember_route_with(
            &paths,
            &headers("g1", Some("c1")),
            "gpt-child",
            false,
            &only_child
        )
        .unwrap(),
        pool_child
    );
    assert_eq!(
        remember_route(&paths, &headers("c1", None), "gpt-child", true).unwrap(),
        pool_child
    );
    // The client mirrors the identity into client_metadata.
    let body = json!({"client_metadata":{"x-codex-parent-thread-id":"api","x-openai-subagent":"collab_spawn"}});
    let mirrored = routing_headers(&headers("c7", None), &body);
    assert!(is_spawned_child(&mirrored));
    assert_eq!(
        remember_route(&paths, &mirrored, "gpt-child", false).unwrap(),
        "cp-api"
    );
}

#[tokio::test]
async fn native_gateway_auth_routing_and_official_credentials_are_separate() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let official = MockServer::start().await;
    let external = MockServer::start().await;
    for server in [&official, &external] {
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"output":[],"marker":"passed"})),
            )
            .mount(server)
            .await;
    }
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(
        paths.codex_home.join("models_cache.json"),
        json!({"models":[{"slug":"same","context_window":500000,"tool_mode":"direct"}]})
            .to_string(),
    )
    .unwrap();
    fs::write(
        paths.codex_config(),
        format!("openai_base_url='{}'\n", official.uri()),
    )
    .unwrap();
    let mut store = ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"external","baseUrl":external.uri(),"apiKey":"external-secret","protocol":"responses","enabled":true,"models":[{"modelId":"same","visible":true,"toolMode":"direct"}]})).unwrap()).unwrap();
    let route = store.catalog()[0].route_id.clone();
    store.save(&paths).unwrap();
    let mut broker = crate::broker::start_on_port(paths.clone(), 0)
        .await
        .unwrap();
    crate::config::reconcile_codex_config(&paths, broker.port()).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    let base = format!(
        "http://127.0.0.1:{}/native/{}/backend-api/codex",
        broker.port(),
        settings.capability
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let send = |model: String| {
        let thread = "00000000-0000-4000-8000-000000000001";
        let metadata = client_metadata::fixture(&paths, thread, &model, 475000, None);
        client
            .post(format!("{base}/responses"))
            .bearer_auth("official-secret")
            .header("thread-id", thread)
            .json(&json!({"model":model,"stream":false,"input":[],"client_metadata":metadata}))
            .send()
    };
    assert_eq!(send("same".into()).await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        send("codex-auto-review".into()).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(send(route.clone()).await.unwrap().status(), StatusCode::OK);
    // A request lacking the current turn must not move the review to the official account.
    let missing = client
        .post(format!("{base}/responses"))
        .header("thread-id", "00000000-0000-4000-8000-000000000001")
        .json(&json!({"model":"same","input":[]}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    // This managed-parent reviewer must not silently consume the logged-in
    // account, nor be sent to the external provider. The pool is disabled here.
    let review = send("codex-auto-review".into()).await.unwrap();
    assert_eq!(review.status(), StatusCode::NOT_FOUND);
    assert!(
        review
            .text()
            .await
            .unwrap()
            .contains("pool_review_unavailable")
    );
    assert_eq!(
        send("cp-deleted".into()).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let bad = base.replace(&settings.capability, "wrong");
    assert_eq!(
        client
            .post(format!("{bad}/responses"))
            .json(&json!({"model":"same"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let official_requests = official.received_requests().await.unwrap();
    assert_eq!(official_requests.len(), 2);
    assert!(
        official_requests
            .iter()
            .all(|r| r.headers["authorization"] == "Bearer official-secret")
    );
    let external_requests = external.received_requests().await.unwrap();
    assert_eq!(external_requests.len(), 1);
    assert_eq!(
        external_requests[0].headers["authorization"],
        "Bearer external-secret"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&external_requests[0].body).unwrap()["model"],
        "same"
    );
    // web.run's search endpoint keeps official ownership; local routes cannot borrow it.
    let search = |model: &str| {
        client
            .post(format!("{base}/alpha/search?probe=1"))
            .bearer_auth("official-secret")
            .json(&json!({"model":model,"commands":{"search_query":[{"q":"fixture"}]}}))
            .send()
    };
    assert_eq!(search("same").await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        search(&route).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let searches: Vec<_> = official
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.url.path() == "/alpha/search")
        .collect();
    assert_eq!(searches.len(), 1);
    assert_eq!(searches[0].url.query(), Some("probe=1"));
    assert_eq!(
        searches[0].headers["authorization"],
        "Bearer official-secret"
    );
    assert_eq!(external.received_requests().await.unwrap().len(), 1);
    assert_eq!(
        client
            .get(format!("{base}/responses"))
            .bearer_auth("official-secret")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UPGRADE_REQUIRED
    );
    // Native catalog preserves aliases for HTTP clients independently of renderer injection.
    Mock::given(method("GET"))
        .and(path("/models"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"models":[{"slug":"same","context_window":100000}]})),
        )
        .mount(&official)
        .await;
    let catalog: Value = client
        .get(format!("{base}/models"))
        .bearer_auth("official-secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["slug"] == route)
    );
    broker.shutdown().await;
}

#[test]
fn thread_routes_accept_the_legacy_format_and_survive_corruption() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    std::fs::create_dir_all(&paths.state_dir).unwrap();
    let file = paths.state_dir.join("native-thread-routes.json");
    std::fs::write(&file, json!({"old": "cp-legacy"}).to_string()).unwrap();
    let mut old = HeaderMap::new();
    old.insert("thread-id", "old".parse().unwrap());
    // Pre-0.3.14 entries still recover their channel for compaction.
    assert_eq!(
        remember_route(&paths, &old, "gpt-real", true).unwrap(),
        "cp-legacy"
    );
    // A damaged file is moved aside and treated like a missing record (the
    // same as a thread never seen before) instead of failing every request.
    std::fs::write(&file, "{broken").unwrap();
    assert_eq!(
        remember_route(&paths, &old, "gpt-real", false).unwrap(),
        "gpt-real"
    );
    let stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(stored["old"]["route"], "gpt-real");
    // An unchanged turn does not rewrite the file.
    let before = std::fs::metadata(&file).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    remember_route(&paths, &old, "gpt-real", false).unwrap();
    assert_eq!(
        std::fs::metadata(&file).unwrap().modified().unwrap(),
        before
    );
}

#[test]
fn thread_routes_are_pruned_by_age_and_count() {
    let mut routes = HashMap::new();
    let now = 10_000_000_u64;
    routes.insert(
        "stale".to_string(),
        ThreadRoute::Timed {
            route: "cp-a".into(),
            at: now - THREAD_ROUTE_TTL_SECS - 1,
        },
    );
    for index in 0..(THREAD_ROUTE_LIMIT + 10) {
        routes.insert(
            format!("t{index}"),
            ThreadRoute::Timed {
                route: "cp-a".into(),
                at: now - 1000 + index as u64,
            },
        );
    }
    prune_thread_routes(&mut routes, now);
    assert!(!routes.contains_key("stale"));
    assert!(routes.len() <= THREAD_ROUTE_LIMIT);
    assert!(routes.contains_key(&format!("t{}", THREAD_ROUTE_LIMIT + 9)));
}

#[test]
fn newest_client_version_wins_regardless_of_refresh_order() {
    assert!(newer_version(None, "0.162.1"));
    assert!(newer_version(Some("0.162.1"), "0.169.0"));
    assert!(!newer_version(Some("0.169.0"), "0.162.1"));
    assert!(newer_version(Some("0.99.0"), "0.169.0"));
    assert!(!newer_version(Some("0.169.0"), "0.169.0-alpha.11"));
    assert_eq!(
        client_version_from_query("a=1&client_version=0.169.0"),
        Some("0.169.0")
    );
    assert_eq!(client_version_from_query("client_version=../x"), None);
    assert_eq!(client_version_from_query("client_version=a/b"), None);
}

#[tokio::test]
async fn failed_refresh_serves_the_same_versions_last_list_not_another_clients() {
    use wiremock::matchers::query_param;
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let official = MockServer::start().await;
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(
        paths.codex_config(),
        format!("openai_base_url='{}'\n", official.uri()),
    )
    .unwrap();
    let mut broker = crate::broker::start_on_port(paths.clone(), 0)
        .await
        .unwrap();
    crate::config::reconcile_codex_config(&paths, broker.port()).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    let base = format!(
        "http://127.0.0.1:{}/native/{}/backend-api/codex",
        broker.port(),
        settings.capability
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let new = json!({"models":[{"slug":"gpt-new","context_window":500000},{"slug":"gpt-old","context_window":272000}]});
    let old = json!({"models":[{"slug":"gpt-old","context_window":272000}]});
    for (version, body) in [("9.169.0", &new), ("9.162.1", &old)] {
        Mock::given(method("GET"))
            .and(path("/models"))
            .and(query_param("client_version", version))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&official)
            .await;
    }
    let slugs = |version: &'static str| {
        let request = client
            .get(format!("{base}/models?client_version={version}"))
            .bearer_auth("official-secret")
            .send();
        async move {
            let doc: Value = request.await.unwrap().json().await.unwrap();
            doc["models"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|m| m["slug"].as_str().map(str::to_string))
                .collect::<Vec<_>>()
        }
    };
    // The newer desktop refreshes first, then an older client overwrites the
    // shared snapshot, exactly the order that dropped gpt-new in production.
    assert!(slugs("9.169.0").await.contains(&"gpt-new".to_string()));
    assert!(!slugs("9.162.1").await.contains(&"gpt-new".to_string()));
    assert_eq!(native_client_version(), "9.169.0");

    official.reset().await;
    Mock::given(method("GET"))
        .and(path("/models"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&official)
        .await;
    assert!(slugs("9.169.0").await.contains(&"gpt-new".to_string()));
    assert!(!slugs("9.162.1").await.contains(&"gpt-new".to_string()));
    let log = fs::read_to_string(paths.log_path()).unwrap_or_default();
    assert!(log.contains("native.models.refresh_failed"));
    assert!(log.contains("version_snapshot"));
    broker.shutdown().await;
}

fn catalog_model(tool_mode: Option<ToolMode>) -> crate::providers::CatalogModel {
    crate::providers::CatalogModel {
        route_id: "cp-pool-x".into(),
        model_id: "gpt-x".into(),
        display_name: "gpt-x".into(),
        provider_id: crate::integrations::SUBSCRIPTION_ID.into(),
        provider_name: "ChatGPT".into(),
        native_provider_id: "openai".into(),
        context_window: None,
        tool_mode,
        protocol: None,
    }
}

#[test]
fn fallback_metadata_requests_are_refused_before_inlining_every_tool() {
    let entry = catalog_model(None);
    let code_mode = json!({"slug":"cp-pool-x","tool_mode":"code_mode_only"});
    let exec = json!({"type":"custom","name":"exec","format":{"type":"grammar"}});
    let inlined = json!({"type":"function","name":"mcp__docs__read","parameters":{}});
    // The fallback client sends direct tools without exec: refused locally.
    let error = check_client_metadata(&entry, &code_mode, &json!({"tools":[inlined.clone()]}))
        .unwrap_err()
        .to_string();
    assert!(error.contains("请求未发送") && error.contains("原任务重试"));
    // A real code-mode turn always carries exec, possibly beside other tools.
    assert!(
        check_client_metadata(
            &entry,
            &code_mode,
            &json!({"tools":[exec, inlined.clone()]})
        )
        .is_ok()
    );
    // Tool-less requests (compaction, titles) cost nothing extra.
    assert!(check_client_metadata(&entry, &code_mode, &json!({"tools":[]})).is_ok());
    assert!(check_client_metadata(&entry, &code_mode, &json!({"input":[]})).is_ok());
    // Direct routes legitimately inline tools.
    let direct = json!({"slug":"cp-pool-x","tool_mode":"direct"});
    assert!(check_client_metadata(&entry, &direct, &json!({"tools":[inlined]})).is_ok());
}

#[test]
fn compressed_model_lists_decode_and_unknown_encodings_fail() {
    use std::io::Write as _;
    let raw = br#"{"models":[{"slug":"gpt-x"}]}"#;
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(raw).unwrap();
    let gzip = gzip.finish().unwrap();
    let mut br = Vec::new();
    brotli::BrotliCompress(&mut &raw[..], &mut br, &Default::default()).unwrap();
    for (encoding, body) in [
        ("", raw.to_vec()),
        ("identity", raw.to_vec()),
        ("gzip", gzip),
        ("br", br),
    ] {
        let decoded = decode_models_body(encoding, Bytes::from(body)).unwrap();
        assert_eq!(decoded.as_ref(), raw, "{encoding}");
    }
    assert!(decode_models_body("zstd", Bytes::from_static(b"x")).is_err());
    assert!(decode_models_body("br", Bytes::from_static(b"not brotli")).is_err());
}

#[tokio::test]
async fn model_refresh_replaces_client_encoding_and_decodes_compressed_lists() {
    use std::io::Write as _;
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let official = MockServer::start().await;
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(
        paths.codex_config(),
        format!("openai_base_url='{}'\n", official.uri()),
    )
    .unwrap();
    let mut broker = crate::broker::start_on_port(paths.clone(), 0)
        .await
        .unwrap();
    crate::config::reconcile_codex_config(&paths, broker.port()).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    let base = format!(
        "http://127.0.0.1:{}/native/{}/backend-api/codex",
        broker.port(),
        settings.capability
    );
    let list = json!({"models":[{"slug":"gpt-compressed","context_window":500000}]});
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(&serde_json::to_vec(&list).unwrap()).unwrap();
    Mock::given(method("GET"))
        .and(path("/models"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "application/json")
                .insert_header("content-encoding", "gzip")
                .set_body_bytes(gzip.finish().unwrap()),
        )
        .mount(&official)
        .await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    // The official client advertises encodings this gateway cannot decode. A
    // low version keeps the process-wide newest version other tests assert.
    let response = client
        .get(format!("{base}/models?client_version=0.0.1"))
        .bearer_auth("official-secret")
        .header(header::ACCEPT_ENCODING, "gzip, deflate, br, zstd")
        .send()
        .await
        .unwrap();
    assert!(response.headers().get(header::CONTENT_ENCODING).is_none());
    let doc: Value = response.json().await.unwrap();
    assert!(
        doc["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["slug"] == "gpt-compressed")
    );
    let requests = official.received_requests().await.unwrap();
    let sent: Vec<_> = requests[0]
        .headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .map(|v| v.to_str().unwrap().to_string())
        .collect();
    assert_eq!(sent, vec![MODELS_ACCEPT_ENCODING.to_string()]);
    // The stored snapshot is plain JSON for later fallbacks.
    let stored = fs::read(paths.state_dir.join("official-models.json")).unwrap();
    assert!(serde_json::from_slice::<Value>(&stored).is_ok());
    let log = fs::read_to_string(paths.log_path()).unwrap_or_default();
    assert!(!log.contains("native.models.refresh_failed"));
    broker.shutdown().await;
}

#[tokio::test]
async fn fallback_shaped_pool_requests_never_leave_the_broker() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let upstream = MockServer::start().await;
    let mut broker = crate::broker::start_on_port(paths.clone(), 0)
        .await
        .unwrap();
    let mut config = DocumentMut::new();
    Settings::reconcile(&paths, &mut config, broker.port()).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(
        paths.codex_home.join("models_cache.json"),
        json!({"models":[{"slug":"gpt-x","context_window":500000,"tool_mode":"code_mode_only","supports_search_tool":true}]}).to_string(),
    )
    .unwrap();
    fs::write(paths.state_dir.join("subscription.json"), json!({"enabled":true,"accountOrder":["fake"],"models":[{"modelId":"gpt-x","visible":true}]}).to_string()).unwrap();
    let pool = crate::subscription::route_id("gpt-x");
    let native = format!("/native/{}/backend-api/codex", settings.capability);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for (endpoint, model) in [
        (format!("{native}/responses"), pool),
        ("/subscription/v1/responses".into(), "gpt-x".into()),
    ] {
        let response = client
            .post(format!("http://127.0.0.1:{}{endpoint}", broker.port()))
            .bearer_auth(broker.token())
            .json(&json!({"model":model,"input":[],"tools":[{"type":"function","name":"mcp__docs__read","parameters":{}}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{endpoint}");
        assert!(response.text().await.unwrap().contains("原任务重试"));
    }
    assert!(upstream.received_requests().await.unwrap().is_empty());
    broker.shutdown().await;
}

#[tokio::test]
async fn unknown_client_capabilities_are_refused_even_with_exec_or_without_tools() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let upstream = MockServer::start().await;
    let mut store = ProviderStore::default();
    store.upsert(serde_json::from_value(json!({"name":"fixture","baseUrl":upstream.uri(),"apiKey":"fake","protocol":"responses","models":[{"modelId":"gpt-x","visible":true,"toolMode":"deferred"}]})).unwrap()).unwrap();
    let external = store.catalog()[0].route_id.clone();
    store.save(&paths).unwrap();
    fs::create_dir_all(&paths.codex_home).unwrap();
    fs::write(paths.codex_home.join("models_cache.json"), json!({"models":[{"slug":"gpt-x","context_window":500000,"comp_hash":"3000","tool_mode":"code_mode_only"}]}).to_string()).unwrap();
    fs::write(paths.state_dir.join("subscription.json"), json!({"enabled":true,"accountOrder":["fake"],"models":[{"modelId":"gpt-x","visible":true}]}).to_string()).unwrap();
    let mut broker = crate::broker::start_on_port(paths.clone(), 0)
        .await
        .unwrap();
    let mut config = DocumentMut::new();
    config["openai_base_url"] = value(upstream.uri());
    Settings::reconcile(&paths, &mut config, broker.port()).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    let native = format!("/native/{}/backend-api/codex", settings.capability);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let thread = "00000000-0000-4000-8000-000000000001";
    for (endpoint, model) in [
        (format!("{native}/responses"), external.clone()),
        ("/v1/responses".into(), external),
        ("/subscription/v1/responses".into(), "gpt-x".into()),
        (format!("{native}/responses"), "gpt-x".into()),
        (format!("{native}/responses/compact"), "gpt-x".into()),
    ] {
        for tools in [json!([]), json!([{"type":"custom","name":"exec"}])] {
            let metadata = client_metadata::fixture(&paths, thread, &model, 258400, None);
            let response = client
                .post(format!("http://127.0.0.1:{}{endpoint}", broker.port()))
                .bearer_auth(broker.token())
                .json(&json!({"model":model,"input":[],"tools":tools,"client_metadata":metadata}))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{endpoint}");
            assert!(response.text().await.unwrap().contains("请求未发送"));
        }
    }
    assert!(upstream.received_requests().await.unwrap().is_empty());
    // A lost catalog is also a hard failure, not permission to send.
    fs::remove_file(paths.codex_home.join("models_cache.json")).unwrap();
    let response = client
        .post(format!(
            "http://127.0.0.1:{}/subscription/v1/responses",
            broker.port()
        ))
        .bearer_auth(broker.token())
        .json(&json!({"model":"gpt-x","input":[]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(response.text().await.unwrap().contains("目录尚未就绪"));
    assert!(upstream.received_requests().await.unwrap().is_empty());
    broker.shutdown().await;
}

#[test]
fn client_evidence_distinguishes_real_astra_window_from_fallback_and_stale_turns() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let models = vec![json!({"slug":"gpt-astra","context_window":272000,"comp_hash":"3000"})];
    let thread = "00000000-0000-4000-8000-000000000001";
    let metadata = client_metadata::fixture(&paths, thread, "gpt-astra", 258400, Some("3000"));
    let body = json!({"model":"gpt-astra","client_metadata":metadata});
    let verify = |body: &Value| {
        client_metadata::verify(&paths, &models, &HeaderMap::new(), body, &["gpt-astra"])
    };
    assert!(
        verify(&body).is_ok(),
        "official 272k with matching capabilities is legitimate"
    );
    let mut stale = body.clone();
    stale["client_metadata"]["turn_id"] = json!(uuid::Uuid::new_v4().to_string());
    assert!(
        verify(&stale).is_err(),
        "another turn cannot borrow prior evidence"
    );
    assert!(verify(&json!({"model":"gpt-astra","tools":[{"name":"exec"}]})).is_err());
    let wrong = client_metadata::fixture(&paths, thread, "gpt-astra", 258400, None);
    assert!(
        verify(&json!({"client_metadata":wrong})).is_err(),
        "matching window alone cannot prove recognition"
    );
    let wrong = client_metadata::fixture(&paths, thread, "gpt-astra", 475000, Some("3000"));
    assert!(verify(&json!({"client_metadata":wrong})).is_err());
    let wrong = client_metadata::fixture(&paths, thread, "another-model", 258400, Some("3000"));
    assert!(verify(&json!({"client_metadata":wrong})).is_err());
}

#[test]
fn split_identity_needs_consistent_current_turn_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let thread = uuid::Uuid::new_v4().to_string();
    let meta = client_metadata::fixture(&paths, &thread, "astra", 258400, Some("3000"));
    let models = vec![json!({"slug":"astra","context_window":272000,"comp_hash":"3000"})];
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-codex-turn-metadata",
        json!({"thread_id":thread}).to_string().parse().unwrap(),
    );
    let mut body = json!({"model":"astra","client_metadata":{"x-codex-turn-metadata":json!({"turn_id":meta["turn_id"]}).to_string()}});
    let check = |headers: &HeaderMap, body: &Value| {
        client_metadata::verify(&paths, &models, headers, body, &["astra"])
    };
    check(&headers, &body).unwrap();
    assert!(check(&headers, &json!({"model":"astra"})).is_err());
    headers.insert(
        "thread-id",
        uuid::Uuid::new_v4().to_string().parse().unwrap(),
    );
    assert!(check(&headers, &body).is_err());
    headers.remove("thread-id");
    body["client_metadata"]["turn_id"] = json!(uuid::Uuid::new_v4().to_string());
    assert!(check(&headers, &body).is_err());
}

#[test]
fn client_evidence_skips_large_image_records_and_rechecks_changed_catalogs() {
    use std::io::Write;
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let thread = "00000000-0000-4000-8000-000000000001";
    let metadata = client_metadata::fixture(&paths, thread, "gpt-x", 475000, Some("3000"));
    let file = paths
        .codex_home
        .join(format!("sessions/fixture/rollout-fixture-{thread}.jsonl"));
    let mut log = fs::OpenOptions::new().append(true).open(file).unwrap();
    // The evidence sits before a single multi-megabyte input/image JSON line.
    write!(
        log,
        "{{\"type\":\"response_item\",\"payload\":{{\"image\":\"{}\"}}}}\n",
        "a".repeat(5 * 1024 * 1024)
    )
    .unwrap();
    let body = json!({"model":"gpt-x","client_metadata":metadata});
    let mut models = vec![json!({"slug":"gpt-x","context_window":500000,"comp_hash":"3000"})];
    assert!(client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["gpt-x"]).is_ok());
    models[0]["comp_hash"] = json!("changed");
    assert!(
        client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["gpt-x"]).is_err(),
        "cached client evidence cannot bypass a changed catalog"
    );
}

#[test]
fn subscription_metadata_precedes_activation_without_shadowing_visible_routes() {
    let id = crate::subscription::route_id("gpt-6.3-astra");
    let mut client = json!({"models":[
        {"slug":"gpt-6.3-astra","visibility":"list","tool_mode":"code_mode_only","comp_hash":"3000","context_window":272000,"use_responses_lite":true},
        {"slug":"private","visibility":"hide","tool_mode":"code_mode_only"}
    ]});
    assert_eq!(official_entries(&client).len(), 2);
    preload_subscription_metadata(&mut client);
    let alias = &client["models"][2];
    assert_eq!(alias["slug"], id);
    assert_eq!(alias["display_name"], "Codex/GPT-6.3 Astra");
    assert_eq!(alias["visibility"], "hide");
    assert_eq!(alias["comp_hash"], "3000");
    assert_eq!(alias["context_window"], 272000);
    assert_eq!(alias["tool_mode"], "code_mode_only");
    assert_eq!(alias["use_responses_lite"], false);
    assert_eq!(official_entries(&client).len(), 2);
    client["models"][2]["visibility"] = json!("list");
    preload_subscription_metadata(&mut client);
    assert_eq!(client["models"].as_array().unwrap().len(), 3);
    assert_eq!(client["models"][2]["visibility"], "list");
}

#[test]
fn subscription_preload_uses_saved_model_display_name() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    fs::create_dir_all(&paths.state_dir).unwrap();
    fs::write(
        paths.state_dir.join("subscription.json"),
        json!({
            "enabled": true,
            "models": [{"modelId":"gpt-6.3-astra","displayName":"我的 Astra","visible":true}]
        })
        .to_string(),
    )
    .unwrap();
    let mut client = json!({"models":[
        {"slug":"gpt-6.3-astra","visibility":"list","tool_mode":"code_mode_only","comp_hash":"3000","context_window":272000}
    ]});
    preload_subscription_metadata_for_paths(&paths, &mut client);
    assert_eq!(client["models"][1]["display_name"], "Codex/我的 Astra");
}

#[test]
fn subscription_requires_real_tool_and_window_metadata_even_before_activation() {
    for invalid in [
        json!({"slug":"astra"}),
        json!({"slug":"astra","context_window":500000}),
        json!({"slug":"astra","tool_mode":"code_mode_only"}),
        json!({"slug":"astra","context_window":272000,"tool_mode":"code_mode_only"}),
        json!({"slug":"astra","context_window":500000,"tool_mode":"unexpected"}),
    ] {
        let mut client = json!({"models":[invalid.clone()]});
        client["models"][0]["visibility"] = json!("list");
        preload_subscription_metadata(&mut client);
        assert_eq!(client["models"].as_array().unwrap().len(), 1);
        assert!(!missing_configuration(&[invalid], true, "astra", None, None, None).is_empty());
    }
    let known = [
        json!({"slug":"astra","context_window":272000,"tool_mode":"code_mode_only","comp_hash":"3000"}),
    ];
    assert!(subscription_template_ready(&known, "astra"));
    assert!(!subscription_template_ready(&known, "vendor/astra"));
}

#[test]
fn standalone_compaction_cannot_reuse_a_stale_or_unverified_turn() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let thread = uuid::Uuid::new_v4().to_string();
    let models = vec![
        json!({"slug":"astra","context_window":272000,"comp_hash":"3000","tool_mode":"code_mode_only"}),
    ];
    let unverified = client_metadata::fixture(&paths, &thread, "astra", 258400, None);
    let trace = paths
        .codex_home
        .join(format!("sessions/fixture/rollout-fixture-{thread}.jsonl"));
    let bad_initial = fs::read_to_string(&trace).unwrap();
    let turn = uuid::Uuid::new_v4().to_string();
    let bad_complete = json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":unverified["turn_id"]}});
    let started = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":turn,"model_context_window":258400}});
    fs::write(&trace, format!("{bad_initial}{bad_complete}\n{started}\n")).unwrap();
    let verify = |body: Value, catalog: &[Value]| {
        client_metadata::verify(&paths, catalog, &HeaderMap::new(), &body, &["astra"])
    };
    let compact = |trigger: &str| json!({"model":"astra","tools":[{"type":"custom","name":"exec"}],"client_metadata":{"x-codex-turn-metadata":json!({"request_kind":"compaction","compaction":{"trigger":trigger,"phase":"standalone_turn"},"thread_id":thread,"turn_id":turn}).to_string()}});
    assert!(
        verify(compact("manual"), &models).is_err(),
        "prior turn without comp_hash must not authorize compaction"
    );
    let first = client_metadata::fixture(&paths, &thread, "astra", 258400, Some("3000"));
    let initial = fs::read_to_string(&trace).unwrap();
    let complete =
        json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":first["turn_id"]}});
    fs::write(&trace, format!("{initial}{complete}\n{started}\n")).unwrap();
    // Cold-cache continuity reads the verified prior turn from the rollout on disk.
    verify(compact("manual"), &models).unwrap();
    let changed_catalog = vec![
        json!({"slug":"astra","context_window":272000,"comp_hash":"4000","tool_mode":"code_mode_only"}),
    ];
    assert!(
        verify(compact("manual"), &changed_catalog).is_err(),
        "prior turn comp_hash must still match the current catalog"
    );
    assert!(verify(compact("auto"), &models).is_err());
    let mut no_tools = compact("manual");
    no_tools["tools"] = json!([]);
    assert!(verify(no_tools, &models).is_err());
    let changed = json!({"type":"event_msg","payload":{"type":"thread_settings_applied"}});
    fs::write(
        &trace,
        format!("{initial}{complete}\n{changed}\n{started}\n"),
    )
    .unwrap();
    assert!(verify(compact("manual"), &models).is_err());
}

#[test]
fn pre_turn_auto_compaction_reuses_same_model_continuity_and_rejects_drift() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let thread = uuid::Uuid::new_v4().to_string();
    let models = vec![
        json!({"slug":"astra","context_window":272000,"comp_hash":"3000","tool_mode":"code_mode_only"}),
    ];
    let first = client_metadata::fixture(&paths, &thread, "astra", 258400, Some("3000"));
    let trace = paths
        .codex_home
        .join(format!("sessions/fixture/rollout-fixture-{thread}.jsonl"));
    let initial = fs::read_to_string(&trace).unwrap();
    let complete =
        json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":first["turn_id"]}});
    let same_settings = json!({"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"astra","collaboration_mode":{"mode":"default","settings":{"model":"astra"}}}}});
    let turn = uuid::Uuid::new_v4().to_string();
    let started = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":turn,"model_context_window":258400}});
    let failed_turn = uuid::Uuid::new_v4().to_string();
    let failed_started = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":failed_turn,"model_context_window":258400}});
    let failed_complete = json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":failed_turn,"error":{"message":"Error running remote compact task"}}});
    let verify = |body: Value| {
        client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["astra"])
    };
    let pre_turn = |reason: &str| json!({"model":"astra","tools":[{"type":"custom","name":"exec"}],"client_metadata":{"x-codex-turn-metadata":json!({"request_kind":"compaction","compaction":{"trigger":"auto","reason":reason,"phase":"pre_turn"},"thread_id":thread,"turn_id":turn}).to_string()}});

    // Normal PreTurn auto-compaction across thread_settings_applied with matching model.
    fs::write(
        &trace,
        format!("{initial}{complete}\n{same_settings}\n{started}\n"),
    )
    .unwrap();
    verify(pre_turn("context_limit")).unwrap();
    // Desktop v2 can omit the entire tools field. Only a terminal trigger,
    // matching current selection and confirmed previous capabilities suffice.
    let desktop = |reason: &str| {
        let mut body = pre_turn(reason);
        body.as_object_mut().unwrap().remove("tools");
        body["input"] = json!([{"type":"compaction_trigger"}]);
        body
    };
    verify(desktop("context_limit")).unwrap();
    let mut empty = desktop("context_limit");
    empty["tools"] = json!([]);
    verify(empty.clone()).unwrap();
    empty["tools"] = json!([{"type":"function","name":"exec"}]);
    assert!(verify(empty).is_err());
    let mut stale = desktop("context_limit");
    stale["input"] = json!([{"type":"compaction_trigger"},{"type":"message"}]);
    assert!(verify(stale).is_err());
    for reason in ["comp_hash_changed", "model_downshift", "unknown"] {
        assert!(verify(desktop(reason)).is_err());
    }
    fs::write(&trace, format!("{initial}{complete}\n{started}\n")).unwrap();
    assert!(verify(desktop("context_limit")).is_err());
    fs::write(
        &trace,
        format!("{initial}{complete}\n{same_settings}\n{started}\n"),
    )
    .unwrap();
    assert!(verify(pre_turn("model_downshift")).is_err());
    assert!(verify(pre_turn("comp_hash_changed")).is_err());
    // Ordinary turn without its own turn_context must still be rejected.
    let ordinary = json!({"model":"astra","tools":[{"type":"custom","name":"exec"}],"client_metadata":{"x-codex-turn-metadata":json!({"request_kind":"turn","thread_id":thread,"turn_id":turn}).to_string()}});
    assert!(verify(ordinary).is_err());

    // Retry after a previously failed PreTurn compaction recovers cleanly.
    fs::write(
        &trace,
        format!("{initial}{complete}\n{same_settings}\n{failed_started}\n{failed_complete}\n{same_settings}\n{started}\n"),
    )
    .unwrap();
    verify(pre_turn("context_limit")).unwrap();

    let drift = json!({"type":"turn_context","payload":{"turn_id":failed_turn,"model":"astra","comp_hash":"old"}});
    fs::write(
        &trace,
        format!("{initial}{complete}\n{failed_started}\n{drift}\n{failed_complete}\n{started}\n"),
    )
    .unwrap();
    assert!(verify(pre_turn("context_limit")).is_err());

    // Switching model in thread_settings_applied breaks continuity.
    let switched_settings = json!({"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"other"}}});
    fs::write(
        &trace,
        format!("{initial}{complete}\n{switched_settings}\n{started}\n"),
    )
    .unwrap();
    assert!(verify(pre_turn("context_limit")).is_err());

    // An intermediate failed turn that recorded an unverified turn_context breaks continuity.
    let bad_tc = json!({"type":"turn_context","payload":{"turn_id":failed_turn,"model":"astra","comp_hash":null}});
    fs::write(
        &trace,
        format!("{initial}{complete}\n{same_settings}\n{failed_started}\n{bad_tc}\n{failed_complete}\n{same_settings}\n{started}\n"),
    )
    .unwrap();
    assert!(verify(pre_turn("context_limit")).is_err());
}

#[test]
fn fork_pre_turn_auto_compaction_verifies_same_model_parent_and_rejects_cross_model() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let parent = uuid::Uuid::new_v4().to_string();
    let child = uuid::Uuid::new_v4().to_string();
    let models = vec![
        json!({"slug":"astra","context_window":272000,"comp_hash":"3000","tool_mode":"code_mode_only"}),
        json!({"slug":"other","context_window":500000,"comp_hash":"3000","tool_mode":"code_mode_only"}),
    ];
    let parent_turn = client_metadata::fixture(&paths, &parent, "astra", 258400, Some("3000"));
    let parent_trace = paths
        .codex_home
        .join(format!("sessions/fixture/rollout-fixture-{parent}.jsonl"));
    let parent_initial = fs::read_to_string(&parent_trace).unwrap();
    let parent_complete = json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":parent_turn["turn_id"]}});
    let same_settings = json!({"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"astra"}}});
    let parent_failed_turn = uuid::Uuid::new_v4().to_string();
    let parent_failed = format!(
        "{same_settings}\n{}\n{}\n",
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":parent_failed_turn,"model_context_window":258400}}),
        json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":parent_failed_turn,"error":{"message":"compact failed"}}}),
    );
    fs::write(
        &parent_trace,
        format!("{parent_initial}{parent_complete}\n{parent_failed}"),
    )
    .unwrap();

    let child_trace = paths
        .codex_home
        .join(format!("sessions/fixture/rollout-fixture-{child}.jsonl"));
    let meta = json!({"type":"session_meta","payload":{"id":child,"forked_from_id":parent}});
    let child_turn = uuid::Uuid::new_v4().to_string();
    let child_started = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":child_turn,"model_context_window":258400}});
    fs::write(
        &child_trace,
        format!("{meta}\n{same_settings}\n{child_started}\n"),
    )
    .unwrap();
    let body = json!({"model":"astra","tools":[{"type":"custom","name":"exec"}],"client_metadata":{"x-codex-turn-metadata":json!({"request_kind":"compaction","compaction":{"trigger":"auto","reason":"context_limit","phase":"pre_turn"},"thread_id":child,"turn_id":child_turn}).to_string()}});
    client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["astra"]).unwrap();

    let mut paginated = meta.clone();
    paginated["payload"]["history_base"] = json!({"thread_id":parent});
    fs::write(
        &child_trace,
        format!("{paginated}\n{same_settings}\n{child_started}\n"),
    )
    .unwrap();
    client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["astra"]).unwrap();
    paginated["payload"]["history_base"] = json!({"thread_id":child});
    fs::write(
        &child_trace,
        format!("{paginated}\n{same_settings}\n{child_started}\n"),
    )
    .unwrap();
    assert!(
        client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["astra"]).is_err()
    );

    // Retry on the forked child after a failed first turn also recovers cleanly.
    let retry_turn = uuid::Uuid::new_v4().to_string();
    let child_failed = json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":child_turn,"error":{"message":"compact failed"}}});
    let retry_started = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":retry_turn,"model_context_window":258400}});
    fs::write(
        &child_trace,
        format!("{meta}\n{same_settings}\n{child_started}\n{child_failed}\n{same_settings}\n{retry_started}\n"),
    )
    .unwrap();
    let retry_body = json!({"model":"astra","tools":[{"type":"custom","name":"exec"}],"client_metadata":{"x-codex-turn-metadata":json!({"request_kind":"compaction","compaction":{"trigger":"auto","reason":"context_limit","phase":"pre_turn"},"thread_id":child,"turn_id":retry_turn}).to_string()}});
    client_metadata::verify(&paths, &models, &HeaderMap::new(), &retry_body, &["astra"]).unwrap();

    // Cross-model fork (parent ran a different model/window) must still be rejected.
    let cross_parent = uuid::Uuid::new_v4().to_string();
    let cross_turn = client_metadata::fixture(&paths, &cross_parent, "other", 475000, Some("3000"));
    let cross_trace = paths.codex_home.join(format!(
        "sessions/fixture/rollout-fixture-{cross_parent}.jsonl"
    ));
    let cross_initial = fs::read_to_string(&cross_trace).unwrap();
    let cross_complete = json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":cross_turn["turn_id"]}});
    fs::write(&cross_trace, format!("{cross_initial}{cross_complete}\n")).unwrap();
    let cross_meta =
        json!({"type":"session_meta","payload":{"id":child,"forked_from_id":cross_parent}});
    fs::write(
        &child_trace,
        format!("{cross_meta}\n{same_settings}\n{child_started}\n"),
    )
    .unwrap();
    assert!(
        client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["astra"]).is_err()
    );
}

#[test]
fn picker_names_keep_versions_and_custom_spelling() {
    use crate::providers::model_label;
    for (raw, label) in [
        ("gpt-6.3-astra", "GPT-6.3 Astra"),
        ("GPT-6.2-Sol", "GPT-6.2 Sol"),
        ("gpt-6.1 terra", "GPT-6.1 Terra"),
        ("gpt-6-luna", "GPT-6 Luna"),
        ("GPT-4o", "GPT-4o"),
        ("My Alias", "My Alias"),
        ("vendor/GLM-5.3-Flash", "vendor/GLM-5.3-Flash"),
        ("gpt-reserve", "gpt-reserve"),
    ] {
        assert_eq!(model_label(raw), label);
    }
}

#[test]
fn subscription_alias_is_shared_by_settings_and_catalogs_without_rewriting_disk() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    fs::create_dir_all(&paths.codex_home).unwrap();
    let mut config = DocumentMut::new();
    Settings::reconcile(&paths, &mut config, 1).unwrap();
    let settings = Settings::load(&paths).unwrap().unwrap();
    let slug = "gpt-6.3-astra";
    let official = json!({"slug":slug,"display_name":"GPT-6.3-Astra","context_window":272000,
        "tool_mode":"code_mode_only","comp_hash":"3000","visibility":"list"});
    fs::write(
        paths.state_dir.join("subscription.json"),
        json!({"enabled":true,"accountOrder":["seat"],"models":[
            {"modelId":slug,"displayName":slug,"visible":true}
        ]})
        .to_string(),
    )
    .unwrap();
    let apis = ApiIntegrations::new(paths.clone());
    let mut result = catalog_with(&paths, &apis, &settings, vec![official]).unwrap();
    preload_subscription_metadata(&mut result);
    let desktop = apis.catalog_checked().unwrap();
    assert_eq!(result["models"].as_array().unwrap().len(), 2);
    assert_eq!(result["models"][0]["display_name"], "GPT-6.3 Astra");
    assert_eq!(result["models"][1]["display_name"], "Codex/GPT-6.3 Astra");
    assert_eq!(result["models"][1]["display_name"], desktop[0].display_name);
    assert_eq!(result["models"][1]["slug"], desktop[0].route_id);
    assert_eq!(
        apis.list().unwrap()[0]["models"][0]["displayName"],
        "GPT-6.3 Astra"
    );
    assert_eq!(
        apis.subscription.view().unwrap()["config"]["models"][0]["displayName"],
        "GPT-6.3 Astra"
    );
    let file = paths.state_dir.join("subscription.json");
    let mut stored: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(stored["models"][0]["displayName"], slug);
    stored["models"][0]["displayName"] = json!("gpt-6-MYname");
    fs::write(&file, stored.to_string()).unwrap();
    assert_eq!(
        apis.catalog_checked().unwrap()[0].display_name,
        "Codex/gpt-6-MYname"
    );
    let mut hidden = json!({"models":[result["models"][0].clone()]});
    preload_subscription_metadata_for_paths(&paths, &mut hidden);
    assert_eq!(hidden["models"][1]["display_name"], "Codex/gpt-6-MYname");
}

#[test]
fn paginated_rollout_follows_turn_after_a_cached_original_and_checks_identity() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let thread = uuid::Uuid::new_v4().to_string();
    let models = [json!({"slug":"astra","context_window":272000,"comp_hash":"3000"})];
    let verify = |metadata: Value| {
        client_metadata::verify(
            &paths,
            &models,
            &HeaderMap::new(),
            &json!({"model":"astra","client_metadata":metadata}),
            &["astra"],
        )
    };
    let first = client_metadata::fixture(&paths, &thread, "astra", 258400, Some("3000"));
    verify(first).unwrap();
    let dir = paths.codex_home.join("sessions/fixture");
    let segment = uuid::Uuid::new_v4().to_string();
    let file = dir.join(format!("rollout-new-{thread}_{segment}.jsonl"));
    let turn = uuid::Uuid::new_v4().to_string();
    let meta = json!({"thread_id":thread,"turn_id":turn});
    let write_segment = |path: &std::path::Path, id: &str, hash: &str| {
        let header = json!({"type":"session_meta","payload":{"id":id,"history_mode":"paginated","history_base":{"thread_id":id}}});
        let start = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":turn,"model_context_window":258400}});
        let context = json!({"type":"turn_context","payload":{"turn_id":turn,"model":"astra","comp_hash":hash}});
        fs::write(path, format!("{header}\n{start}\n{context}\n")).unwrap();
    };
    write_segment(&file, &segment, "3000");
    assert!(verify(meta.clone()).is_err());
    write_segment(&file, &thread, "wrong");
    assert!(verify(meta.clone()).is_err());
    write_segment(&file, &thread, "3000");
    assert!(verify(json!({"thread_id":segment,"turn_id":turn})).is_err());
    let newer = dir.join(format!(
        "rollout-other-{thread}_{}.jsonl",
        uuid::Uuid::new_v4()
    ));
    fs::write(
        newer,
        format!(
            "{}\n",
            json!({"type":"session_meta","payload":{"id":thread}})
        ),
    )
    .unwrap();
    verify(meta).unwrap();
}

#[test]
fn paginated_rollout_never_joins_partial_records_from_separate_files() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let thread = uuid::Uuid::new_v4().to_string();
    let metadata = client_metadata::fixture(&paths, &thread, "astra", 258400, Some("3000"));
    let dir = paths.codex_home.join("sessions/fixture");
    let original = dir.join(format!("rollout-fixture-{thread}.jsonl"));
    let records = fs::read_to_string(&original).unwrap();
    let (start, context) = records.split_once('\n').unwrap();
    fs::write(original, format!("{start}\n")).unwrap();
    let header = json!({"type":"session_meta","payload":{"id":thread}});
    let segment = dir.join(format!(
        "rollout-next-{thread}_{}.jsonl",
        uuid::Uuid::new_v4()
    ));
    fs::write(segment, format!("{header}\n{context}")).unwrap();
    let body = json!({"model":"astra","client_metadata":metadata});
    let models = [json!({"slug":"astra","context_window":272000,"comp_hash":"3000"})];
    assert!(
        client_metadata::verify(&paths, &models, &HeaderMap::new(), &body, &["astra"]).is_err()
    );
}

#[test]
fn paginated_pre_turn_follows_exact_prefix_and_verified_subscription_alias() {
    let temp = tempfile::tempdir().unwrap();
    let paths = paths(&temp);
    let dir = paths.codex_home.join("sessions/fixture");
    fs::create_dir_all(&dir).unwrap();
    let uuid = || uuid::Uuid::new_v4().to_string();
    let (thread, first, retry, active, turn) = (uuid(), uuid(), uuid(), uuid(), uuid());
    let file = |id: &str| dir.join(format!("rollout-fixture-{thread}_{id}.jsonl"));
    let header = |n: u64, base: Value| {
        json!({"ordinal":n,"type":"session_meta","payload":{
            "id":thread,"history_mode":"paginated","history_base":base
        }})
    };
    let settings = |n: u64, slug: &str| {
        json!({"ordinal":n,"type":"event_msg","payload":{
            "type":"thread_settings_applied","thread_settings":{"model":slug,"collaboration_mode":{"settings":{"model":slug}}}
        }})
    };
    let rows = |records: &[Value]| records.iter().map(|r| format!("{r}\n")).collect::<String>();
    let pool = crate::subscription::route_id("astra");
    let native = json!({"slug":"astra","context_window":272000,"comp_hash":"3000","tool_mode":"code_mode_only"});
    let mut alias = native.clone();
    alias["slug"] = json!(pool);
    let models = [native, alias];
    let original = rows(&[
        header(0, Value::Null),
        json!({"ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"old","model_context_window":258400}}),
        json!({"ordinal":2,"type":"turn_context","payload":{"turn_id":"old","model":"astra","comp_hash":"3000"}}),
        json!({"ordinal":3,"type":"event_msg","payload":{"type":"task_complete","turn_id":"old"}}),
        settings(4, "astra"),
    ]);
    // A discarded branch has conflicting settings. Never consult that suffix.
    fs::write(
        file(&first),
        format!("{original}{}\n", settings(5, "other")),
    )
    .unwrap();
    let base = |id: &str, n: u64, size: usize| json!({"thread_id":id,"end_ordinal_exclusive":n,"end_byte_offset":size});
    let middle = rows(&[
        header(5, base(&first, 5, original.len())),
        settings(6, "astra"),
    ]);
    fs::write(file(&retry), &middle).unwrap();
    let start = json!({"ordinal":9,"type":"event_msg","payload":{"type":"task_started","turn_id":turn,"model_context_window":258400}});
    let write = |link: Value, selection: &str| {
        fs::write(
            file(&active),
            rows(&[header(7, link), settings(8, selection), start.clone()]),
        )
        .unwrap();
    };
    let verify = |catalog: &[Value], slug: &str, kind: &str| {
        let meta = json!({"thread_id":thread,"turn_id":turn,"model":slug,"request_kind":kind,
            "compaction":{"trigger":"auto","phase":"pre_turn","reason":"context_limit"}});
        let body = json!({"model":slug,"tools":[{"type":"custom","name":"exec"}],
            "client_metadata":{"x-codex-turn-metadata":meta.to_string()}});
        let check = |request: &Value| {
            client_metadata::verify(&paths, catalog, &HeaderMap::new(), request, &[slug])
        };
        let result = check(&body);
        let desktop = json!({"model":slug,"input":[{"type":"compaction_trigger"}],"tools":[],
            "client_metadata":body["client_metadata"]});
        assert_eq!(result.is_ok(), check(&desktop).is_ok());
        result
    };
    let link = base(&retry, 7, middle.len());
    write(link.clone(), "astra");
    verify(&models, "astra", "compaction").unwrap();
    assert!(verify(&models, &pool, "compaction").is_err());
    write(link.clone(), &pool);
    verify(&models, &pool, "compaction").unwrap();
    assert!(verify(&models, &pool, "turn").is_err());
    for (key, value) in [
        ("comp_hash", json!("old")),
        ("context_window", json!(500000)),
        ("tool_mode", json!("direct")),
        ("slug", json!("other")),
    ] {
        let mut changed = models.clone();
        changed[0][key] = value;
        assert!(verify(&changed, &pool, "compaction").is_err(), "{key}");
    }
    for bad in [
        base(&retry, 7, middle.len() - 1),
        base(&retry, 7, middle.len() + 1),
        base(&retry, 8, middle.len()),
        base(&retry, 7, middle.find('\n').unwrap() + 1),
        base(&active, 7, middle.len()),
        base(&uuid(), 7, middle.len()),
    ] {
        write(bad, &pool);
        assert!(verify(&models, &pool, "compaction").is_err());
    }
    write(link, &pool);
    fs::write(file(&first), original.replace(&thread, &uuid())).unwrap();
    assert!(verify(&models, &pool, "compaction").is_err());
}
