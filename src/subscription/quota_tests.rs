use super::*;
use crate::subscription::route_id;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn usage(short: f64, long: f64) -> Usage {
    serde_json::from_value(json!({"rate_limit": {
        "primary_window":{"used_percent":short,"limit_window_seconds":18000,"reset_at":unix_now()+3600},
        "secondary_window":{"used_percent":long,"limit_window_seconds":604800,"reset_at":unix_now()+86400}
    }})).unwrap()
}

struct Fixture {
    _temp: tempfile::TempDir,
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
    // "读取模型" archives the account catalog; saving relies on that entry.
    crate::native_gateway::archive_official(
        &paths,
        &json!({"models":[{"slug":"gpt-test","context_window":272000,"comp_hash":"fixture","tool_mode":"code_mode_only"}]}),
    )
    .unwrap();
    let vault = AccountVault::new(paths.clone());
    let mut ids = Vec::new();
    for id in ["a", "b"] {
        let jwt = |value: Value| {
            format!(
                "header.{}.signature",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string())
            )
        };
        ids.push(
            vault
                .import_auth(
                    &serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{
                        "id_token":jwt(json!({"sub":id,"email":format!("{id}@example.test")})),
                        "access_token":jwt(json!({"sub":id,"exp":unix_now()+3600})),
                        "refresh_token":format!("refresh-{id}"),"account_id":id
                    }}))
                    .unwrap(),
                )
                .unwrap()
                .record_id,
        );
    }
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
        account_reserves: HashMap::from([(
            ids[0].clone(),
            AccountReserve {
                short_term_percent: Some(21),
                long_term_percent: Some(30),
            },
        )]),
        account_temporary: HashMap::new(),
        ..Default::default()
    };
    config.save(&paths).unwrap();
    Mock::given(method("GET"))
        .and(path("/usage"))
        .and(header("chatgpt-account-id", "b"))
        .respond_with(ResponseTemplate::new(200).set_body_json(usage(20.0, 80.0)))
        .mount(&server)
        .await;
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

async fn mount_usage(f: &Fixture, status: u16, value: Value) {
    Mock::given(method("GET"))
        .and(path("/usage"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(status).set_body_json(value))
        .mount(&f.server)
        .await;
}

fn success() -> String {
    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\"}\n\n".into()
}

async fn mount_response(f: &Fixture, id: &str, body: String) {
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", id))
        .respond_with(ResponseTemplate::new(200).set_body_string(body))
        .mount(&f.server)
        .await;
}

async fn send(f: &Fixture) -> (StatusCode, String, String) {
    let response = f
        .router
        .responses(
            HeaderMap::new(),
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    let status = response.status();
    let id = response
        .headers()
        .get("x-codex-plus-account-record")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    (status, id, String::from_utf8(body.to_vec()).unwrap())
}

#[test]
fn thresholds_use_remaining_percent_and_actual_window_duration() {
    let reserve = AccountReserve {
        short_term_percent: Some(21),
        long_term_percent: Some(30),
    };
    assert_eq!(evaluate(&usage(78.9, 69.9), &reserve), ReserveStatus::Ready);
    assert!(matches!(
        evaluate(&usage(79.0, 0.0), &reserve),
        ReserveStatus::Reserved(_)
    ));
    assert!(matches!(
        evaluate(&usage(0.0, 70.0), &reserve),
        ReserveStatus::Reserved(_)
    ));
    let mut weekly_primary = usage(0.0, 70.0);
    let rate = weekly_primary.rate_limit.as_mut().unwrap();
    rate.primary_window = rate.secondary_window.take();
    assert!(matches!(
        evaluate(&weekly_primary, &reserve),
        ReserveStatus::Reserved(_)
    ));
    let zero = AccountReserve {
        short_term_percent: Some(0),
        long_term_percent: None,
    };
    assert_eq!(evaluate(&usage(99.9, 100.0), &zero), ReserveStatus::Ready);
    assert!(matches!(
        evaluate(&usage(100.0, 0.0), &zero),
        ReserveStatus::Reserved(_)
    ));
    for value in [
        json!({}),
        json!({"rate_limit":{"primary_window":{"used_percent":5}}}),
        json!({"rate_limit":{"primary_window":{"used_percent":null,"limit_window_seconds":18000}}}),
    ] {
        assert_eq!(
            evaluate(&serde_json::from_value(value).unwrap(), &reserve),
            ReserveStatus::Unknown
        );
    }
}

#[tokio::test]
async fn config_is_backward_compatible_and_validates_each_account() {
    let mut f = fixture().await;
    let old: SubscriptionConfig = serde_json::from_value(
        json!({"enabled":false,"accountOrder":[],"models":[],"proxyUrl":""}),
    )
    .unwrap();
    assert!(old.account_reserves.is_empty());
    assert_eq!(SubscriptionConfig::load(&f.router.paths).unwrap(), f.config);
    f.config
        .account_reserves
        .get_mut(&f.ids[0])
        .unwrap()
        .short_term_percent = Some(101);
    assert!(f.config.save(&f.router.paths).is_err());
    for value in [json!(-1), json!(20.5), json!(256)] {
        assert!(
            serde_json::from_value::<AccountReserve>(json!({"shortTermPercent":value})).is_err()
        );
    }
    f.config.account_reserves = HashMap::from([("deleted".into(), AccountReserve::default())]);
    assert!(f.config.save(&f.router.paths).is_err());
}

#[tokio::test]
async fn reserve_boundary_skips_account_and_all_availability_reads_are_cached() {
    let f = fixture().await;
    mount_usage(&f, 200, serde_json::to_value(usage(79.0, 0.0)).unwrap()).await;
    mount_response(&f, "b", success()).await;
    for _ in 0..2 {
        let response = send(&f).await;
        assert_eq!(response.0, StatusCode::OK);
        assert_eq!(response.1, f.ids[1]);
    }
    let requests = f.server.received_requests().await.unwrap();
    assert_eq!(requests.iter().filter(|r| r.method == "GET").count(), 2);
    assert_eq!(requests.iter().filter(|r| r.method == "POST").count(), 2);
    assert_eq!(
        f.router.view().unwrap()["quotaStates"][0]["status"],
        "reserved"
    );
    let live = f.router.paths.live_auth();
    assert!(
        !live.exists(),
        "reserve checks must not switch the live login"
    );
}

#[tokio::test]
async fn all_reserved_and_unknown_have_distinct_errors_without_upstream_text() {
    for (status, body, expected) in [
        (
            200,
            serde_json::to_value(usage(0.0, 70.0)).unwrap(),
            "subscription_reserve_reached",
        ),
        (
            403,
            json!({"secret":"sensitive upstream body"}),
            "subscription_quota_unknown",
        ),
        (200, json!({}), "subscription_quota_unknown"),
    ] {
        let mut f = fixture().await;
        f.config.account_order.truncate(1);
        f.config.save(&f.router.paths).unwrap();
        mount_usage(&f, status, body).await;
        let response = send(&f).await;
        assert!(response.2.contains(expected));
        assert!(!response.2.contains("sensitive"));
        assert!(
            f.server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .all(|r| r.method == "GET")
        );
    }
}

#[tokio::test]
async fn unknown_quota_skips_account_and_coalesces_concurrent_queries() {
    let f = fixture().await;
    mount_usage(&f, 403, json!({})).await;
    mount_response(&f, "b", success()).await;
    let (a, b) = tokio::join!(send(&f), send(&f));
    assert_eq!(a.1, f.ids[1]);
    assert_eq!(b.1, f.ids[1]);
    assert_eq!(
        f.server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method == "GET")
            .count(),
        2
    );
}

#[tokio::test]
async fn reset_requeries_and_saved_threshold_changes_take_effect_without_cooldown() {
    let mut f = fixture().await;
    let mut expired = usage(90.0, 0.0);
    expired
        .rate_limit
        .as_mut()
        .unwrap()
        .primary_window
        .as_mut()
        .unwrap()
        .reset_at = Some(unix_now() as i64 - 1);
    f.router.quota.record(&f.ids[0], Some(expired));
    mount_usage(&f, 200, serde_json::to_value(usage(0.0, 0.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    assert_eq!(send(&f).await.1, f.ids[0]);
    f.config
        .account_reserves
        .get_mut(&f.ids[0])
        .unwrap()
        .short_term_percent = Some(100);
    f.router.save(f.config.clone()).unwrap();
    mount_response(&f, "b", success()).await;
    assert_eq!(send(&f).await.1, f.ids[1]);
    f.config.account_reserves.clear();
    f.router.save(f.config.clone()).unwrap();
    assert_eq!(send(&f).await.1, f.ids[0]);
}

#[tokio::test]
async fn disabled_or_unselected_reserves_never_query_or_consume_unselected_accounts() {
    let mut f = fixture().await;
    f.config.account_order = vec![f.ids[1].clone()];
    f.config.save(&f.router.paths).unwrap();
    mount_response(&f, "b", success()).await;
    assert_eq!(send(&f).await.1, f.ids[1]);
    assert_eq!(f.server.received_requests().await.unwrap().len(), 2);
    assert!(f.server.received_requests().await.unwrap().iter().all(|r| {
        r.headers
            .get("chatgpt-account-id")
            .is_some_and(|h| h == "b")
    }));
    f.config.enabled = false;
    f.config.save(&f.router.paths).unwrap();
    assert_eq!(send(&f).await.0, StatusCode::NOT_FOUND);
    assert_eq!(f.server.received_requests().await.unwrap().len(), 2);
}

#[tokio::test]
async fn quota_events_stop_future_requests_without_replaying_delivered_output() {
    let f = fixture().await;
    mount_usage(&f, 200, serde_json::to_value(usage(10.0, 10.0)).unwrap()).await;
    let event = json!({"type":"codex.rate_limits","rate_limits":{"primary":{"used_percent":79,"window_minutes":300,"reset_at":unix_now()+3600}}});
    let body = format!(
        "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"FIRST\"}}\n\ndata: {event}\n\ndata: {{\"type\":\"response.completed\"}}\n\n"
    );
    mount_response(&f, "a", body).await;
    mount_response(&f, "b", success()).await;
    let first = send(&f).await;
    assert_eq!(first.1, f.ids[0]);
    assert!(first.2.contains("FIRST"));
    assert!(!first.2.contains("OK"));
    assert_eq!(send(&f).await.1, f.ids[1]);
    assert_eq!(
        f.server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        2
    );
}

#[test]
fn partial_headers_keep_other_window_and_old_concurrent_updates_do_not_reopen_account() {
    let tracker = QuotaTracker::default();
    let previous = usage(10.0, 80.0);
    let reset = previous
        .rate_limit
        .as_ref()
        .unwrap()
        .primary_window
        .as_ref()
        .unwrap()
        .reset_at
        .unwrap();
    tracker.record("a", Some(previous.clone()));
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-codex-primary-used-percent",
        HeaderValue::from_static("79"),
    );
    headers.insert(
        "x-codex-primary-window-minutes",
        HeaderValue::from_static("300"),
    );
    headers.insert(
        "x-codex-primary-reset-at",
        HeaderValue::from_str(&reset.to_string()).unwrap(),
    );
    tracker.observe_headers("a", &headers);
    let mut late = previous;
    let rate = late.rate_limit.as_mut().unwrap();
    rate.primary_window.as_mut().unwrap().used_percent = Some(0.0);
    rate.primary_window.as_mut().unwrap().reset_at = None;
    rate.secondary_window.as_mut().unwrap().used_percent = Some(0.0);
    tracker.observe_event("a", Some(late));
    let snapshot = tracker.observations.lock().unwrap();
    let observed = snapshot["a"].usage.as_ref().unwrap();
    assert_eq!(
        observed
            .rate_limit
            .as_ref()
            .unwrap()
            .primary_window
            .as_ref()
            .unwrap()
            .used_percent,
        Some(79.0)
    );
    assert_eq!(
        observed
            .rate_limit
            .as_ref()
            .unwrap()
            .secondary_window
            .as_ref()
            .unwrap()
            .used_percent,
        Some(80.0)
    );
    assert!(usage_event(&json!({"type":"codex.rate_limits","metered_limit_name":"other","rate_limits":{"primary":{"used_percent":100}}})).is_none());
}

#[test]
fn near_threshold_cache_expires_sooner_and_invalid_events_do_not_refresh_it() {
    let tracker = QuotaTracker::default();
    let reserve = AccountReserve {
        short_term_percent: Some(21),
        long_term_percent: None,
    };
    tracker.record("near", Some(usage(75.0, 0.0)));
    tracker.record("far", Some(usage(10.0, 0.0)));
    for entry in tracker.observations.lock().unwrap().values_mut() {
        entry.at = Instant::now() - Duration::from_secs(4);
    }
    assert!(tracker.cached("near", &reserve).is_none());
    assert_eq!(tracker.cached("far", &reserve), Some(ReserveStatus::Ready));
    assert!(usage_event(&json!({"type":"codex.rate_limits","rate_limits":{"primary":{"used_percent":null,"window_minutes":300}}})).is_none());
}

#[test]
fn late_usage_query_cannot_overwrite_quota_observed_while_it_was_in_flight() {
    let tracker = QuotaTracker::default();
    let before = usage(10.0, 0.0);
    let mut during = before.clone();
    during
        .rate_limit
        .as_mut()
        .unwrap()
        .primary_window
        .as_mut()
        .unwrap()
        .used_percent = Some(79.0);
    let started = Instant::now() - Duration::from_secs(1);
    tracker.observe_event("a", Some(during));
    let observed = tracker.observe("a", Some(before), Some(started)).unwrap();
    let reserve = AccountReserve {
        short_term_percent: Some(21),
        long_term_percent: None,
    };
    assert!(matches!(
        evaluate(&observed, &reserve),
        ReserveStatus::Reserved(_)
    ));
}

#[tokio::test]
async fn spent_query_budget_skips_unknown_but_can_still_use_fresh_cached_quota() {
    let f = fixture().await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let reserve = f.config.account_reserves.get(&f.ids[0]).unwrap();
    let deadline = tokio::time::Instant::now() - Duration::from_secs(1);
    assert_eq!(
        f.router
            .check_reserve(&f.ids[0], reserve, &client, deadline)
            .await,
        ReserveStatus::Unknown
    );
    f.router.quota.record(&f.ids[0], Some(usage(0.0, 0.0)));
    assert_eq!(
        f.router
            .check_reserve(&f.ids[0], reserve, &client, deadline)
            .await,
        ReserveStatus::Ready
    );
    assert!(f.server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn quota_cooldown_retries_before_the_original_five_hour_reset() {
    let f = fixture().await;
    let now = unix_now();
    f.router
        .cool(&f.ids[0], "gpt-test", CoolReason::Quota, now + 18000);
    assert!(f.router.cooling(&f.ids[0], "gpt-test"));
    let retry_at = f.router.view().unwrap()["accountStates"][0]["retryAt"]
        .as_u64()
        .unwrap();
    assert!(
        retry_at <= now + 60,
        "quota retry is still locked until {retry_at}"
    );
    f.router
        .state
        .lock()
        .unwrap()
        .get_mut(&(f.ids[0].clone(), "gpt-test".into()))
        .unwrap()
        .retry_at = now - 1;
    mount_usage(&f, 200, serde_json::to_value(usage(0.0, 0.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    let (status, id, _) = send(&f).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(id, f.ids[0]);
}

#[tokio::test]
async fn account_usage_refresh_reactivates_quota_and_replaces_reserve_cache() {
    let f = fixture().await;
    f.router.quota.record(&f.ids[0], Some(usage(100.0, 0.0)));
    f.router
        .cool(&f.ids[0], "gpt-test", CoolReason::Quota, unix_now() + 18000);
    mount_usage(&f, 200, serde_json::to_value(usage(0.0, 0.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    mount_response(&f, "b", success()).await;
    let mut service = crate::service::BridgeService::new(f.router.paths.clone());
    service.apis = crate::integrations::ApiIntegrations::with_subscription(
        f.router.paths.clone(),
        f.router.clone(),
    );
    let result = service
        .handle("/accounts/usage", json!({"recordId":f.ids[0]}))
        .await;
    assert_eq!(result["status"], "ok", "{result}");
    assert!(!f.router.cooling(&f.ids[0], "gpt-test"));
    let (status, id, _) = send(&f).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(id, f.ids[0]);
}

#[test]
fn quota_retry_keeps_shorter_resets_and_does_not_shorten_other_restrictions() {
    let temp = tempfile::tempdir().unwrap();
    let router = SubscriptionApi::new(AccountPaths {
        codex_home: temp.path().join("home"),
        state_dir: temp.path().join("state"),
        usage_endpoint: String::new(),
    });
    let now = unix_now();
    router.cool("a", "quota", CoolReason::Quota, now + 10);
    router.cool("a", "rate", CoolReason::RateLimit, now + 3600);
    router.cool("a", "model", CoolReason::ModelUnavailable, now + 3600);
    let states = router.state.lock().unwrap();
    assert_eq!(states[&("a".into(), "quota".into())].retry_at, now + 10);
    assert_eq!(states[&("a".into(), "rate".into())].retry_at, now + 3600);
    assert_eq!(states[&("a".into(), "model".into())].retry_at, now + 3600);
}

#[tokio::test]
async fn quota_refresh_keeps_unavailable_unknown_and_failed_accounts_cooled() {
    for (status, value) in [
        (200, serde_json::to_value(usage(100.0, 0.0)).unwrap()),
        (200, json!({})),
        (
            200,
            json!({"rate_limit":{"allowed":false,"primary_window":{
                "used_percent":0,"limit_window_seconds":604800
            }}}),
        ),
        (
            200,
            json!({"rate_limit":{"limit_reached":true,"primary_window":{
                "used_percent":0,"limit_window_seconds":604800
            }}}),
        ),
        (403, json!({"error":"denied"})),
    ] {
        let f = fixture().await;
        f.router
            .cool(&f.ids[0], "gpt-test", CoolReason::Quota, unix_now() + 18000);
        mount_usage(&f, status, value).await;
        let result = f.router.fetch_usage(&f.ids[0]).await;
        assert_eq!(result.is_ok(), status == 200);
        assert!(f.router.cooling(&f.ids[0], "gpt-test"));
    }
}

#[tokio::test]
async fn weekly_quota_refresh_preserves_rate_model_and_credential_restrictions() {
    let f = fixture().await;
    f.router
        .cool(&f.ids[0], "gpt-test", CoolReason::Quota, unix_now() + 18000);
    f.router
        .cool(&f.ids[0], "rate", CoolReason::RateLimit, unix_now() + 3600);
    f.router.cool(
        &f.ids[0],
        "model",
        CoolReason::ModelUnavailable,
        unix_now() + 3600,
    );
    f.router
        .cool(&f.ids[0], "*", CoolReason::Credential, unix_now() + 60);
    let revision = AccountVault::new(f.router.paths.clone())
        .credential_revision(&f.ids[0])
        .unwrap();
    f.router.reject(&f.ids[0], revision);
    mount_usage(
        &f,
        200,
        json!({"rate_limit":{"allowed":true,"primary_window":{
            "used_percent":0,"limit_window_seconds":604800,"reset_at":unix_now()+604800
        }}}),
    )
    .await;
    f.router.fetch_usage(&f.ids[0]).await.unwrap();
    let states = f.router.state.lock().unwrap();
    assert!(!states.contains_key(&(f.ids[0].clone(), "gpt-test".into())));
    for model in ["rate", "model", "*"] {
        assert!(states.contains_key(&(f.ids[0].clone(), model.into())));
    }
    drop(states);
    assert!(f.router.is_rejected_current(&f.ids[0]));
}

#[tokio::test]
async fn refreshed_quota_still_obeys_the_account_reserve() {
    let f = fixture().await;
    f.router
        .cool(&f.ids[0], "gpt-test", CoolReason::Quota, unix_now() + 18000);
    mount_usage(&f, 200, serde_json::to_value(usage(85.0, 0.0)).unwrap()).await;
    mount_response(&f, "b", success()).await;
    f.router.fetch_usage(&f.ids[0]).await.unwrap();
    assert!(!f.router.cooling(&f.ids[0], "gpt-test"));
    let (status, id, _) = send(&f).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(id, f.ids[1]);
    assert_eq!(f.server.received_requests().await.unwrap().len(), 3);
}

#[tokio::test]
async fn usage_query_started_before_a_new_quota_failure_cannot_clear_it() {
    let f = fixture().await;
    Mock::given(method("GET"))
        .and(path("/usage"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::to_value(usage(0.0, 0.0)).unwrap())
                .set_delay(Duration::from_millis(75)),
        )
        .mount(&f.server)
        .await;
    let (result, ()) = tokio::join!(f.router.fetch_usage(&f.ids[0]), async {
        tokio::time::sleep(Duration::from_millis(25)).await;
        f.router
            .cool(&f.ids[0], "gpt-test", CoolReason::Quota, unix_now() + 18000);
    });
    result.unwrap();
    assert!(f.router.cooling(&f.ids[0], "gpt-test"));
}

#[tokio::test]
async fn temporary_account_tracks_baseline_and_retires_when_usage_limit_reached() {
    let mut f = fixture().await;
    f.config.account_reserves.clear();
    f.router.quota.record(&f.ids[0], Some(usage(20.0, 10.0)));
    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            short_term_percent: Some(30),
            long_term_percent: None,
            ..Default::default()
        },
    );
    let view = f.router.save(f.config.clone()).unwrap();
    assert_eq!(view["quotaStates"][0]["status"], "temporary");
    assert!(
        view["quotaStates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("基线 20.0%")
    );

    // Usage stays below +30% on first check & stream (35% used => +15% < 30%).
    Mock::given(method("GET"))
        .and(path("/usage"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(200).set_body_json(usage(20.0, 10.0)))
        .up_to_n_times(1)
        .mount(&f.server)
        .await;
    let first_event = json!({"type":"codex.rate_limits","rate_limits":{"primary":{"used_percent":35,"window_minutes":300,"reset_at":unix_now()+3600}}});
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(200).set_body_string(format!(
            "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"STEP1\"}}\n\ndata: {first_event}\n\ndata: {{\"type\":\"response.completed\"}}\n\n"
        )))
        .up_to_n_times(1)
        .mount(&f.server)
        .await;
    let r1 = send(&f).await;
    assert_eq!(r1.0, StatusCode::OK);
    assert_eq!(r1.1, f.ids[0]);
    assert!(r1.2.contains("STEP1"));
    let mid = SubscriptionConfig::load(&f.router.paths).unwrap();
    assert_eq!(mid.account_order, f.ids);
    assert!(mid.account_temporary.contains_key(&f.ids[0]));

    // Second request reaches 50% used (+30% == 30% limit): current stream finishes, then account is retired.
    let second_event = json!({"type":"codex.rate_limits","rate_limits":{"primary":{"used_percent":50,"window_minutes":300,"reset_at":unix_now()+3600}}});
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(200).set_body_string(format!(
            "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"TEMP_OK\"}}\n\ndata: {second_event}\n\ndata: {{\"type\":\"response.completed\"}}\n\n"
        )))
        .up_to_n_times(1)
        .mount(&f.server)
        .await;
    let r2 = send(&f).await;
    assert_eq!(r2.0, StatusCode::OK);
    assert_eq!(r2.1, f.ids[0]);
    assert!(r2.2.contains("TEMP_OK"));

    let after = SubscriptionConfig::load(&f.router.paths).unwrap();
    assert_eq!(after.account_order, vec![f.ids[1].clone()]);
    assert!(after.account_priority.is_empty());
    assert!(!after.account_temporary.contains_key(&f.ids[0]));

    let view_after = f.router.view().unwrap();
    assert_eq!(view_after["config"]["accountOrder"], json!([f.ids[1]]));
    assert_eq!(
        view_after["quotaStates"][0]["status"],
        "temporary_completed"
    );
    assert_eq!(view_after["quotaStates"][0]["recordId"], f.ids[0]);

    // Third request falls over to b because temporary account a exited the pool completely.
    mount_response(&f, "b", success()).await;
    mount_response(&f, "a", success()).await;
    let r3 = send(&f).await;
    assert_eq!(r3.0, StatusCode::OK);
    assert_eq!(r3.1, f.ids[1]);

    // Re-adding manually resets baseline and clears completion notice.
    let mut readd = after;
    readd.account_order.insert(0, f.ids[0].clone());
    readd.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            short_term_percent: Some(15),
            long_term_percent: None,
            ..Default::default()
        },
    );
    f.router.quota.record(&f.ids[0], Some(usage(50.0, 10.0)));
    let view_readd = f.router.save(readd).unwrap();
    assert_eq!(view_readd["quotaStates"][0]["status"], "temporary");
    assert!(
        view_readd["quotaStates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("基线 50.0%")
    );
}

#[test]
fn temporary_account_accumulates_usage_across_window_reset() {
    let mut progress = TemporaryProgress::default();
    let temp = AccountTemporary {
        short_term_percent: Some(30),
        long_term_percent: None,
        ..Default::default()
    };
    let now = unix_now() as i64;
    let w1 = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":85.0,"limit_window_seconds":18000,"reset_at":now+3600}
    }}))
    .unwrap();
    assert_eq!(
        evaluate_temporary_progress(&mut progress, &w1, &temp),
        ReserveStatus::Ready
    );
    let w2 = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":95.0,"limit_window_seconds":18000,"reset_at":now+3600}
    }}))
    .unwrap();
    assert_eq!(
        evaluate_temporary_progress(&mut progress, &w2, &temp),
        ReserveStatus::Ready
    );
    // Window reset: 10% prior + 10% in new window = 20% < 30%.
    let w3 = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":10.0,"limit_window_seconds":18000,"reset_at":now+21600}
    }}))
    .unwrap();
    assert_eq!(
        evaluate_temporary_progress(&mut progress, &w3, &temp),
        ReserveStatus::Ready
    );
    // 10% prior + 20% in new window = 30% >= 30%.
    let w4 = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":20.0,"limit_window_seconds":18000,"reset_at":now+21600}
    }}))
    .unwrap();
    assert!(matches!(
        evaluate_temporary_progress(&mut progress, &w4, &temp),
        ReserveStatus::Reserved(_)
    ));
}

#[tokio::test]
async fn temporary_account_validation_rejects_invalid_and_empty_limits() {
    let mut f = fixture().await;
    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            short_term_percent: Some(0),
            long_term_percent: None,
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_err());

    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            short_term_percent: None,
            long_term_percent: Some(101),
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_err());

    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            duration_minutes: Some(0),
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_err());

    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            duration_minutes: Some(43_201),
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_err());

    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_err());

    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            duration_minutes: Some(30),
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_ok());

    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            until_reset: Some(config::TemporaryResetTarget::Short),
            ..Default::default()
        },
    );
    assert!(f.config.save(&f.router.paths).is_ok());
}

#[tokio::test]
async fn temporary_account_retired_before_send_if_usage_already_reached_limit() {
    let mut f = fixture().await;
    f.config.account_reserves.clear();
    f.router.quota.record(&f.ids[0], Some(usage(10.0, 0.0)));
    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            short_term_percent: None,
            long_term_percent: Some(25),
            ..Default::default()
        },
    );
    f.router.save(f.config.clone()).unwrap();

    mount_usage(&f, 200, serde_json::to_value(usage(15.0, 25.0)).unwrap()).await;
    mount_response(&f, "b", success()).await;
    mount_response(&f, "a", success()).await;
    let response = send(&f).await;
    assert_eq!(response.0, StatusCode::OK);
    assert_eq!(response.1, f.ids[1]);
    let after = SubscriptionConfig::load(&f.router.paths).unwrap();
    assert_eq!(after.account_order, vec![f.ids[1].clone()]);
    assert!(after.account_priority.is_empty());
    assert!(!after.account_temporary.contains_key(&f.ids[0]));
}

#[tokio::test]
async fn temporary_account_retires_when_duration_minutes_expires() {
    let mut f = fixture().await;
    f.config.account_reserves.clear();
    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            duration_minutes: Some(15),
            ..Default::default()
        },
    );
    let view = f.router.save(f.config.clone()).unwrap();
    assert_eq!(view["quotaStates"][0]["status"], "temporary");
    assert!(
        view["quotaStates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("限时 15 分钟")
    );
    assert!(view["quotaStates"][0]["expiresAt"].as_i64().is_some());

    // Time exits still check actual availability for scheduling.
    mount_usage(&f, 200, serde_json::to_value(usage(20.0, 10.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    let r1 = send(&f).await;
    assert_eq!(r1.0, StatusCode::OK);
    assert_eq!(r1.1, f.ids[0]);
    assert_eq!(
        f.server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method == "GET")
            .count(),
        2
    );

    // Expire via view().
    f.router
        .quota
        .temporary
        .lock()
        .unwrap()
        .get_mut(&f.ids[0])
        .unwrap()
        .expires_at = Some(unix_now() as i64 - 1);
    let view_expired = f.router.view().unwrap();
    assert_eq!(view_expired["config"]["accountOrder"], json!([f.ids[1]]));
    assert!(
        !view_expired["config"]["accountTemporary"]
            .as_object()
            .unwrap()
            .contains_key(&f.ids[0])
    );
    assert_eq!(
        view_expired["quotaStates"][0]["status"],
        "temporary_completed"
    );
    assert!(
        view_expired["quotaStates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("15 分钟已到期")
    );

    // Re-add and verify expiry also triggers right before send().
    let mut next_cfg = SubscriptionConfig::load(&f.router.paths).unwrap();
    next_cfg.account_order.insert(0, f.ids[0].clone());
    next_cfg.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            duration_minutes: Some(5),
            ..Default::default()
        },
    );
    f.router.save(next_cfg).unwrap();
    f.router
        .quota
        .temporary
        .lock()
        .unwrap()
        .get_mut(&f.ids[0])
        .unwrap()
        .expires_at = Some(unix_now() as i64 - 1);
    mount_response(&f, "b", success()).await;
    let r2 = send(&f).await;
    assert_eq!(r2.0, StatusCode::OK);
    assert_eq!(r2.1, f.ids[1]);
    let after = SubscriptionConfig::load(&f.router.paths).unwrap();
    assert_eq!(after.account_order, vec![f.ids[1].clone()]);
    assert!(after.account_priority.is_empty());
    assert!(!after.account_temporary.contains_key(&f.ids[0]));
}

#[tokio::test]
async fn temporary_account_retires_on_short_and_long_window_reset() {
    let mut f = fixture().await;
    f.config.account_reserves.clear();
    let now = unix_now() as i64;
    let short_reset = now + 3600;
    let initial = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":25.0,"limit_window_seconds":18000,"reset_at":short_reset},
        "secondary_window":{"used_percent":10.0,"limit_window_seconds":604800,"reset_at":now+86400}
    }}))
    .unwrap();
    f.router.quota.record(&f.ids[0], Some(initial.clone()));
    f.config.account_temporary.insert(
        f.ids[0].clone(),
        AccountTemporary {
            until_reset: Some(config::TemporaryResetTarget::Short),
            ..Default::default()
        },
    );
    let view = f.router.save(f.config.clone()).unwrap();
    assert_eq!(view["quotaStates"][0]["status"], "temporary");
    assert!(
        view["quotaStates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("直到下次5h 额度刷新")
    );
    assert_eq!(view["quotaStates"][0]["targetResetAt"], short_reset);

    // Before reset: allowed to send.
    mount_usage(&f, 200, serde_json::to_value(&initial).unwrap()).await;
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(200).set_body_string(success()))
        .up_to_n_times(1)
        .mount(&f.server)
        .await;
    let r1 = send(&f).await;
    assert_eq!(r1.0, StatusCode::OK);
    assert_eq!(r1.1, f.ids[0]);
    assert!(
        SubscriptionConfig::load(&f.router.paths)
            .unwrap()
            .account_order
            .contains(&f.ids[0])
    );

    // Upstream stream reports rolled-over primary reset_at: stream completes, then account retires.
    let reset_event = json!({
        "type":"codex.rate_limits",
        "rate_limits":{"primary":{"used_percent":0,"window_minutes":300,"reset_at":short_reset + 18000}}
    });
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(200).set_body_string(format!(
            "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"OK_RESET\"}}\n\ndata: {reset_event}\n\ndata: {{\"type\":\"response.completed\"}}\n\n"
        )))
        .up_to_n_times(1)
        .mount(&f.server)
        .await;
    let r2 = send(&f).await;
    assert_eq!(r2.0, StatusCode::OK);
    assert_eq!(r2.1, f.ids[0]);
    assert!(r2.2.contains("OK_RESET"));

    let after = SubscriptionConfig::load(&f.router.paths).unwrap();
    assert_eq!(after.account_order, vec![f.ids[1].clone()]);
    assert!(after.account_priority.is_empty());
    assert!(!after.account_temporary.contains_key(&f.ids[0]));
    let view_after = f.router.view().unwrap();
    assert_eq!(
        view_after["quotaStates"][0]["status"],
        "temporary_completed"
    );
    assert!(
        view_after["quotaStates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("下一次5h 额度刷新时间")
    );

    // Unit check for weekly until_reset.
    let mut progress = TemporaryProgress::default();
    let long_temp = AccountTemporary {
        until_reset: Some(config::TemporaryResetTarget::Long),
        ..Default::default()
    };
    let w1 = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":10.0,"limit_window_seconds":18000,"reset_at":now+3600},
        "secondary_window":{"used_percent":20.0,"limit_window_seconds":604800,"reset_at":now+86400}
    }}))
    .unwrap();
    assert_eq!(
        evaluate_temporary_progress(&mut progress, &w1, &long_temp),
        ReserveStatus::Ready
    );
    assert_eq!(progress.target_reset_at, Some(now + 86400));

    let w2 = serde_json::from_value::<Usage>(json!({"rate_limit": {
        "primary_window":{"used_percent":10.0,"limit_window_seconds":18000,"reset_at":now+3600},
        "secondary_window":{"used_percent":0.0,"limit_window_seconds":604800,"reset_at":now+86400+604800}
    }}))
    .unwrap();
    let status = evaluate_temporary_progress(&mut progress, &w2, &long_temp);
    assert!(matches!(status, ReserveStatus::Reserved(ref msg) if msg.contains("周额度")));
}

fn review_short_50() -> AccountReserve {
    AccountReserve {
        short_term_percent: Some(50),
        long_term_percent: None,
    }
}

#[tokio::test]
async fn review_known_31_blocks_even_bound_session() {
    let mut f = fixture().await;
    f.config
        .account_reserves
        .insert(f.ids[0].clone(), review_short_50());
    f.config.save(&f.router.paths).unwrap();
    f.router.bind_session(Some("thread-id:bound"), &f.ids[0]);
    mount_usage(&f, 200, serde_json::to_value(usage(69., 12.)).unwrap()).await;
    mount_response(&f, "b", success()).await;
    let mut headers = HeaderMap::new();
    headers.insert("thread-id", "bound".parse().unwrap());
    let res = f
        .router
        .responses(
            headers,
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    assert_eq!(res.headers()["x-codex-plus-account-record"], f.ids[1]);
}

#[tokio::test]
async fn review_missing_short_must_not_authorize_short_reserve() {
    let mut f = fixture().await;
    f.config
        .account_reserves
        .insert(f.ids[0].clone(), review_short_50());
    f.config.save(&f.router.paths).unwrap();
    let mut partial = usage(69., 12.);
    partial.rate_limit.as_mut().unwrap().primary_window = None;
    mount_usage(&f, 200, serde_json::to_value(partial).unwrap()).await;
    mount_response(&f, "a", success()).await;
    mount_response(&f, "b", success()).await;
    let result = send(&f).await;
    assert_ne!(
        result.1, f.ids[0],
        "weekly-only observation authorized a 50% short reserve"
    );
}

#[test]
fn review_late_event_one_second_jitter() {
    let tracker = QuotaTracker::default();
    let before = usage(69., 12.);
    let mut late = before.clone();
    let short = late
        .rate_limit
        .as_mut()
        .unwrap()
        .primary_window
        .as_mut()
        .unwrap();
    short.used_percent = Some(48.);
    *short.reset_at.as_mut().unwrap() += 1;
    tracker.record("a", Some(before));
    tracker.observe_event("a", Some(late));
    assert_ne!(
        tracker.cached("a", &review_short_50()),
        Some(ReserveStatus::Ready)
    );
}

#[test]
fn review_weekly_only_must_not_extend_short_ttl() {
    let tracker = QuotaTracker::default();
    let before = usage(49., 12.);
    let mut week = before.clone();
    week.rate_limit.as_mut().unwrap().primary_window = None;
    tracker.record("a", Some(before));
    tracker
        .observations
        .lock()
        .unwrap()
        .get_mut("a")
        .unwrap()
        .at = Instant::now() - Duration::from_secs(30);
    tracker.observe_event("a", Some(week));
    assert_ne!(
        tracker.cached("a", &review_short_50()),
        Some(ReserveStatus::Ready)
    );
}

#[tokio::test]
async fn review_two_events_in_one_chunk_must_keep_short_limit() {
    let mut f = fixture().await;
    f.config
        .account_reserves
        .insert(f.ids[0].clone(), review_short_50());
    f.config.save(&f.router.paths).unwrap();
    let initial = usage(10., 12.);
    mount_usage(&f, 200, serde_json::to_value(&initial).unwrap()).await;
    let reset = initial.rate_limit.unwrap();
    let short = json!({"type":"codex.rate_limits","rate_limits":{"primary":{"used_percent":69,"window_minutes":300,"reset_at":reset.primary_window.unwrap().reset_at}}});
    let week = json!({"type":"codex.rate_limits","rate_limits":{"secondary":{"used_percent":12,"window_minutes":10080,"reset_at":reset.secondary_window.unwrap().reset_at}}});
    mount_response(
        &f,
        "a",
        format!("data: {short}\n\ndata: {week}\n\n{}", success()),
    )
    .await;
    mount_response(&f, "b", success()).await;
    assert_eq!(send(&f).await.1, f.ids[0]);
    assert_eq!(
        send(&f).await.1,
        f.ids[1],
        "second request must skip the reserved account"
    );
}

#[tokio::test]
async fn review_repeated_exit_must_keep_account_in_automatic_pool() {
    let mut f = fixture().await;
    let id = f.ids[0].clone();
    f.config.account_priority = vec![id.clone()];
    f.config.account_priority_exit.insert(
        id.clone(),
        AccountTemporary {
            weekly_remaining_percent: Some(10),
            ..Default::default()
        },
    );
    f.config.save(&f.router.paths).unwrap();
    for _ in 0..2 {
        f.router
            .retire_priority_exit_account(&id, "same condition".to_string())
            .unwrap();
    }
    assert!(
        SubscriptionConfig::load(&f.router.paths)
            .unwrap()
            .account_order
            .contains(&id)
    );
}

#[tokio::test]
async fn short_reserve_serializes_before_the_near_band_and_rechecks_after_drop() {
    let mut f = fixture().await;
    f.config.account_order.truncate(1);
    f.config.account_reserves.insert(
        f.ids[0].clone(),
        AccountReserve {
            short_term_percent: Some(10),
            long_term_percent: None,
        },
    );
    f.config.save(&f.router.paths).unwrap();
    // Several conversations see 20% remaining. After one debit only 10% remains.
    f.router.quota.record(&f.ids[0], Some(usage(80., 0.)));
    mount_usage(&f, 200, serde_json::to_value(usage(90., 0.)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    let first = f
        .router
        .responses(
            HeaderMap::new(),
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    assert_eq!(first.status(), StatusCode::OK);
    let (second, third) = tokio::join!(send(&f), send(&f));
    for result in [second, third] {
        assert!(
            result.2.contains("subscription_reserve_busy"),
            "{}",
            result.2
        );
    }
    assert!(!f.router.pool_has_available_account().await);
    drop(first);
    assert!(!f.router.pool_has_available_account().await);
    assert!(send(&f).await.2.contains("subscription_reserve_reached"));
    let calls = f.server.received_requests().await.unwrap();
    assert_eq!(calls.iter().filter(|r| r.method == "GET").count(), 1);
    assert_eq!(calls.iter().filter(|r| r.method == "POST").count(), 1);
}

#[test]
fn delayed_usage_cannot_settle_a_protected_debit_or_erase_the_final_event() {
    let tracker = QuotaTracker::default();
    let reserve = review_short_50();
    let before = usage(20., 0.);
    let started = Instant::now() - Duration::from_secs(1);
    tracker.record("a", Some(before.clone()));
    tracker.finish_debit("a");
    tracker.observe("a", Some(before.clone()), Some(started));
    assert!(tracker.cached("a", &reserve).is_none());
    assert!(tracker.admission("a", &reserve).is_err());
    let mut last = before.clone();
    last.rate_limit
        .as_mut()
        .unwrap()
        .primary_window
        .as_mut()
        .unwrap()
        .used_percent = Some(52.);
    tracker.observe_event("a", Some(last));
    assert!(tracker.cached("a", &reserve).is_none());
    tracker.observe("a", Some(before.clone()), Some(Instant::now()));
    assert!(matches!(
        tracker.cached("a", &reserve),
        Some(ReserveStatus::Reserved(_))
    ));
    tracker.finish_debit("a");
    let mut reset = before;
    reset
        .rate_limit
        .as_mut()
        .unwrap()
        .primary_window
        .as_mut()
        .unwrap()
        .reset_at = Some(unix_now() as i64 + 18000);
    tracker.observe("a", Some(reset), Some(Instant::now()));
    assert_eq!(tracker.cached("a", &reserve), Some(ReserveStatus::Ready));
}

#[tokio::test]
async fn near_reserve_blocks_parallel_debits_and_refreshes_after_stream_drop() {
    let mut f = fixture().await;
    f.config
        .account_reserves
        .get_mut(&f.ids[0])
        .unwrap()
        .short_term_percent = Some(50);
    f.config.save(&f.router.paths).unwrap();
    mount_usage(&f, 200, serde_json::to_value(usage(49.0, 0.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    mount_response(&f, "b", success()).await;
    let first = f
        .router
        .responses(
            HeaderMap::new(),
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    assert_eq!(first.headers()["x-codex-plus-account-record"], f.ids[0]);
    assert_eq!(send(&f).await.1, f.ids[1]);
    drop(first);
    assert_eq!(send(&f).await.1, f.ids[0]);
    assert_eq!(
        f.server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method == "GET" && r.headers["chatgpt-account-id"] == "a")
            .count(),
        2
    );
}

#[tokio::test]
async fn zero_reserve_allows_parallel_requests_near_zero_and_still_blocks_at_zero() {
    let mut f = fixture().await;
    f.config.account_order.truncate(1);
    f.config
        .account_reserves
        .get_mut(&f.ids[0])
        .unwrap()
        .short_term_percent = Some(0);
    f.config.save(&f.router.paths).unwrap();
    // 3% remaining (> 0%, <= 5%): 0% reserve has nothing below it to protect, so parallel requests succeed.
    mount_usage(&f, 200, serde_json::to_value(usage(97.0, 0.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;
    let first = f
        .router
        .responses(
            HeaderMap::new(),
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(first.headers()["x-codex-plus-account-record"], f.ids[0]);
    let second = send(&f).await;
    assert_eq!(second.0, StatusCode::OK);
    assert_eq!(second.1, f.ids[0]);
    drop(first);

    // At 0% remaining, evaluate() still blocks the account.
    assert!(matches!(
        evaluate(&usage(100.0, 0.0), &f.config.account_reserves[&f.ids[0]]),
        ReserveStatus::Reserved(_)
    ));
}

#[tokio::test]
async fn pool_has_available_account_waits_while_near_reserve_account_is_busy() {
    let mut f = fixture().await;
    f.config.account_order.truncate(1);
    f.config
        .account_reserves
        .get_mut(&f.ids[0])
        .unwrap()
        .short_term_percent = Some(50);
    f.config.save(&f.router.paths).unwrap();
    mount_usage(&f, 200, serde_json::to_value(usage(49.0, 0.0)).unwrap()).await;
    mount_response(&f, "a", success()).await;

    let first = f
        .router
        .responses(
            HeaderMap::new(),
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    assert_eq!(first.status(), StatusCode::OK);
    // While the near-reserve account has an in-flight stream, pool is NOT ready for auto-continue.
    assert!(!f.router.pool_has_available_account().await);
    // Once the stream completes, pool becomes available again.
    drop(first);
    assert!(f.router.pool_has_available_account().await);
}

#[tokio::test]
async fn slow_usage_does_not_hide_ready_account_for_auto_continue() {
    let f = fixture().await;
    Mock::given(method("GET"))
        .and(path("/usage"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(5))
                .set_body_json(usage(100.0, 100.0)),
        )
        .mount(&f.server)
        .await;
    assert!(
        tokio::time::timeout(
            Duration::from_secs(2),
            f.router.pool_has_available_account()
        )
        .await
        .expect("ready account should win without waiting for the stalled read")
    );
}

#[tokio::test]
async fn temporary_return_keeps_original_position_across_group_and_unassigned_moves() {
    use config::{FallbackTarget, PoolSlot};
    let mut f = fixture().await;
    let [a, b] = [f.ids[0].clone(), f.ids[1].clone()];
    let group = |members| PoolSlot::Group {
        id: "g".into(),
        name: "组".into(),
        members,
    };
    let slot = |id: &String| PoolSlot::Account {
        record_id: id.clone(),
    };
    f.config.pool_slots = vec![slot(&a), group(vec![b.clone()])];
    f.config.account_temporary.insert(
        a.clone(),
        AccountTemporary {
            duration_minutes: Some(60),
            weekly_remaining_percent: Some(5),
            fallback: Some(FallbackTarget::Position { index: 1 }),
            ..Default::default()
        },
    );
    f.router.save(f.config.clone()).unwrap();
    let load = || SubscriptionConfig::load(&f.router.paths).unwrap();
    assert!(load().account_temporary.contains_key(&a));
    let expiry = || f.router.quota.temporary.lock().unwrap()[&a].expires_at;
    let original = expiry();
    let mut current = load();
    current.pool_slots = vec![group(vec![a.clone(), b.clone()])];
    f.router.save(current).unwrap();
    let mut current = load();
    current.remove_from_slots(&a);
    f.router.save(current).unwrap();
    assert_eq!(expiry(), original);
    assert!(!load().account_order.contains(&a));
    f.router
        .quota
        .temporary
        .lock()
        .unwrap()
        .get_mut(&a)
        .unwrap()
        .expires_at = Some(unix_now() as i64 - 1);
    let returned = f.router.scheduled_config().unwrap();
    assert_eq!(returned.pool_slots, vec![group(vec![b]), slot(&a)]);
    assert!(returned.account_temporary.is_empty());
    assert_eq!(returned, load());
}

#[test]
fn temporary_time_ranges_use_utc8_and_allow_multiple_or_windows() {
    use config::TemporaryTimeRange;
    let temp = AccountTemporary {
        time_ranges: vec![
            TemporaryTimeRange {
                start_minutes: 9 * 60,
                end_minutes: 10 * 60,
            },
            TemporaryTimeRange {
                start_minutes: 22 * 60,
                end_minutes: 2 * 60,
            },
        ],
        ..Default::default()
    };
    let progress = TemporaryProgress::default();
    // Unix epoch is 08:00 in UTC+8 and therefore outside both ranges.
    assert!(evaluate_temporary_time(&progress, &temp, 0).is_some());
    // 01:30 UTC is 09:30 in UTC+8 and is inside the first range.
    assert!(evaluate_temporary_time(&progress, &temp, 90 * 60).is_none());
    // 14:30 UTC is 22:30 in UTC+8 and is inside the cross-midnight range.
    assert!(evaluate_temporary_time(&progress, &temp, 14 * 3600 + 30 * 60).is_none());
}

#[tokio::test]
async fn auto_join_keeps_rule_and_rejoins_when_time_condition_is_ready() {
    use config::{FallbackTarget, TemporaryTimeRange};
    let mut f = fixture().await;
    let id = f.ids[0].clone();
    let now_minute = (((unix_now() as i64 + 8 * 60 * 60).rem_euclid(24 * 60 * 60)) / 60) as u16;
    let start = (now_minute + 24 * 60 - 1) % (24 * 60);
    let end = (now_minute + 2) % (24 * 60);
    f.config.account_temporary.insert(
        id.clone(),
        AccountTemporary {
            auto_join: true,
            time_ranges: vec![TemporaryTimeRange {
                start_minutes: start,
                end_minutes: end,
            }],
            fallback: Some(FallbackTarget::Position { index: 0 }),
            ..Default::default()
        },
    );
    f.router.save(f.config.clone()).unwrap();
    f.router
        .retire_temporary_account(&id, "测试条件达成".into())
        .unwrap();
    let removed = SubscriptionConfig::load(&f.router.paths).unwrap();
    assert!(!removed.account_order.contains(&id));
    assert!(removed.account_temporary.get(&id).unwrap().auto_join);
    let rejoined = f.router.scheduled_config().unwrap();
    assert!(rejoined.account_order.contains(&id));
    assert!(rejoined.account_temporary.get(&id).unwrap().auto_join);
}

#[test]
fn temporary_leave_removes_the_last_slot_and_clears_legacy_order() {
    use config::{FallbackTarget, PoolSlot};
    let mut config = SubscriptionConfig {
        pool_slots: vec![PoolSlot::Account {
            record_id: "a".into(),
        }],
        ..Default::default()
    };
    config.sync_from_slots();
    config.move_account_to_fallback("a", &FallbackTarget::Leave);
    assert!(config.effective_slots().is_empty());
    assert!(config.account_priority.is_empty());
}

#[tokio::test]
#[ignore = "requires desktop CLI and CODEX_PLUS_TEST_CATALOG"]
async fn model_test_cli_skips_usage_and_never_rotates_accounts() -> anyhow::Result<()> {
    let mut f = fixture().await;
    let paths = &f.router.paths;
    std::fs::copy(
        std::env::var("CODEX_PLUS_TEST_CATALOG")?,
        paths.state_dir.join("official-models.json"),
    )?;
    let model = "gpt-6.3-astra";
    f.config.models[0].model_id = model.into();
    f.config.save(paths)?;
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(429))
        .expect(1)
        .mount(&f.server)
        .await;
    let answer = json!({"type":"response.completed","response":{"status":"completed","model":model,"output_text":"1 2 3"}});
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "b"))
        .respond_with(ResponseTemplate::new(200).set_body_string(format!("data: {answer}\n\n")))
        .expect(3)
        .mount(&f.server)
        .await;
    let mut service = crate::service::BridgeService::new(paths.clone());
    service.apis.subscription = f.router;
    let targets = f
        .ids
        .iter()
        .map(|id| json!({"kind":"account","recordId":id,"modelId":model}))
        .collect::<Vec<_>>();
    let result = service
        .handle("/model-test/run", json!({"targets":targets}))
        .await;
    let rows = &result["results"];
    assert_eq!(rows[0]["status"], "failed", "{rows}");
    assert!(rows[0]["message"].as_str().unwrap().contains("HTTP 429"));
    assert_eq!(rows[1]["probes"][2]["reportedModel"], model, "{rows}");
    let requests = f.server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 4);
    for req in &requests {
        assert_eq!(req.url.path(), "/responses");
        let body: Value = req.body_json()?;
        assert_eq!(body["reasoning"]["effort"], "high");
        assert_eq!(body["model"], model);
        assert_eq!(body["store"], false);
    }
    f.server.verify().await;
    Ok(())
}

#[tokio::test]
async fn astra_check_reads_server_defaults_and_distinguishes_audio_errors() {
    let error = json!({"message":"Audio input is not supported by this model."});
    let failed = json!({"type":"response.failed","response":{"error":error}});
    let created = "data: {\"type\":\"response.created\"}\r\n\r\n";
    for (p, status, body, expected) in [
        (1.0, 200, success(), "ok"),
        (0.98, 400, json!({"error":error}).to_string(), "rejected"),
        (0.98, 200, format!("{created}data: {failed}"), "rejected"),
        (
            0.98,
            400,
            json!({"error":{"message":"invalid audio format"}}).to_string(),
            "error",
        ),
        (1.0, 200, created.into(), "error"),
    ] {
        let mut f = fixture().await;
        f.config.models[0].model_id = "gpt-6.3-astra".into();
        f.config.save(&f.router.paths).unwrap();
        let event = json!({"type":"response.created","response":{"top_p":p}});
        Mock::given(method("POST"))
            .and(path("/responses"))
            .and(header("chatgpt-account-id", "b"))
            .respond_with(
                ResponseTemplate::new(200).set_body_string(format!("data: {event}\r\n\r\n")),
            )
            .up_to_n_times(1)
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(path("/responses"))
            .and(header("chatgpt-account-id", "b"))
            .respond_with(ResponseTemplate::new(status).set_body_string(body))
            .mount(&f.server)
            .await;
        let mut service = crate::service::BridgeService::new(f.router.paths.clone());
        service.apis.subscription = f.router;
        let result = service
            .handle(
                "/accounts/astra-check",
                json!({"recordId":f.ids[1],"model":"ignored","batch":true}),
            )
            .await;
        assert_eq!(result["topP"]["value"], p, "{result}");
        assert_eq!(result["audio"]["status"], expected, "{result}");
        if expected != "error" {
            assert_eq!(result["audio"]["http"], status);
        }
        if expected == "rejected" {
            assert_eq!(result["audio"]["stream"], status == 200);
        }
        let requests = f.server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 2);
        for (i, r) in requests.iter().enumerate() {
            assert_eq!(r.headers["chatgpt-account-id"], "b");
            assert_eq!(r.url.path(), "/responses");
            let body: Value = r.body_json().unwrap();
            assert_eq!(body["model"], "gpt-6.3-astra");
            assert!(body.get("top_p").is_none());
            let parts = body["input"][0]["content"].as_array().unwrap();
            if i == 0 {
                assert_eq!(parts.len(), 1);
                continue;
            }
            let url = parts[1]["audio_url"].as_str().unwrap();
            let wav = base64::engine::general_purpose::STANDARD
                .decode(url.strip_prefix("data:audio/wav;base64,").unwrap())
                .unwrap();
            assert_eq!(&wav[..4], b"RIFF");
            assert_eq!(&wav[24..28], &16000u32.to_le_bytes());
            assert_eq!(wav.len(), 32044);
            assert!(wav[44..].iter().all(|b| *b == 0));
        }
    }
}

#[tokio::test]
async fn manual_probes_ignore_reserves_and_cached_exhaustion_without_reading_usage() {
    let mut f = fixture().await;
    let id = &f.ids[0];
    let created = json!({"type":"response.created","response":{"top_p":1.0}});
    mount_response(&f, "a", format!("data: {created}\n\n{}", success())).await;
    let result = f.router.astra_check(id, false).await.unwrap();
    assert_eq!(result["topP"]["value"], 1.0);
    assert_eq!(result["audio"]["status"], "ok");
    f.config.models[0].model_id = "gpt-6.3-astra".into();
    f.config.save(&f.router.paths).unwrap();
    f.router.quota.record(id, Some(usage(100.0, 100.0)));
    let _busy = f.router.begin_foreground(id);
    mount_usage(&f, 429, json!({"error":"private"})).await;

    let result = f.router.astra_check(id, true).await.unwrap();
    assert_eq!(result["topP"]["value"], 1.0);
    assert_eq!(result["audio"]["status"], "ok");
    f.router
        .model_test_account(id, &json!({"model":"gpt-6.3-astra"}))
        .await
        .unwrap();
    let requests = f.server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 5);
    for req in requests {
        assert_eq!(req.url.path(), "/responses");
        assert_eq!(req.headers["chatgpt-account-id"], "a");
    }
}
