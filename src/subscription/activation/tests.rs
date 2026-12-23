use super::*;
use wiremock::matchers::{body_partial_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

struct Fixture {
    _temp: tempfile::TempDir,
    api: SubscriptionApi,
    config: SubscriptionConfig,
    ids: Vec<String>,
    server: MockServer,
}

fn usage() -> Usage {
    serde_json::from_value(json!({"rate_limit": {
        "primary_window": {"used_percent":0,"limit_window_seconds":FIVE_HOURS,"reset_at":unix_now()+FIVE_HOURS},
        "secondary_window": {"used_percent":50,"limit_window_seconds":WEEK,"reset_at":unix_now()+WEEK}
    }})).unwrap()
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
    let ids = ["a", "b", "c"]
        .map(|id| {
            let jwt = |value: Value| {
                format!(
                    "header.{}.signature",
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string())
                )
            };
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
                .record_id
        })
        .to_vec();
    vault.switch_after_shutdown(&ids[0]).unwrap();
    let config = SubscriptionConfig {
        enabled: true,
        auto_activate: true,
        account_order: vec![ids[1].clone()],
        models: vec![crate::providers::SaveModel {
            model_id: "gpt-test".into(),
            display_name: String::new(),
            visible: true,
            context_window: None,
            tool_mode: None,
        }],
        ..SubscriptionConfig::default()
    };
    config.save(&paths).unwrap();
    let mut api = SubscriptionApi::new(paths);
    api.native_base = server.uri();
    Fixture {
        _temp: temp,
        api,
        config,
        ids,
        server,
    }
}

async fn mount_usage(fixture: &Fixture, value: Usage) {
    let base = unix_now();
    Mock::given(method("GET"))
        .and(path("/usage"))
        .respond_with(move |_: &wiremock::Request| {
            let mut current = value.clone();
            if let Some(rate) = &mut current.rate_limit {
                for w in [&mut rate.primary_window, &mut rate.secondary_window]
                    .into_iter()
                    .flatten()
                {
                    if let Some(seconds) = w.limit_window_seconds
                        && w.used_percent == Some(0.0)
                        && w.reset_at
                            .is_some_and(|at| at.abs_diff(base as i64 + seconds as i64) <= 1)
                    {
                        w.reset_at = Some((unix_now() + seconds) as i64);
                    }
                }
            }
            ResponseTemplate::new(200).set_body_json(current)
        })
        .mount(&fixture.server)
        .await;
}

async fn mount_response(fixture: &Fixture, status: u16) {
    Mock::given(method("POST"))
        .and(path("/responses"))
        .and(header("chatgpt-account-id", "b"))
        .and(body_partial_json(
            json!({"model":"gpt-test","store":false,"stream":true,"tools":[]}),
        ))
        .respond_with(ResponseTemplate::new(status).set_body_string(
            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
        ))
        .mount(&fixture.server)
        .await;
}

async fn posts(fixture: &Fixture) -> usize {
    fixture
        .server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|request| request.method == "POST")
        .count()
}

fn eligible(value: &Usage, reserve: Option<&config::AccountReserve>, now: u64) -> bool {
    candidates(value, reserve, now).any()
}

#[test]
fn eligibility_requires_exact_fresh_five_hour_and_week_windows() {
    assert!(eligible(&usage(), None, unix_now()));
    let mut reversed = usage();
    let rate = reversed.rate_limit.as_mut().unwrap();
    std::mem::swap(&mut rate.primary_window, &mut rate.secondary_window);
    assert!(eligible(&reversed, None, unix_now()));
    for (field, value) in [
        ("used_percent", json!(0.1)),
        ("used_percent", json!(-1)),
        ("used_percent", Value::Null),
        ("limit_window_seconds", json!(3600)),
        ("reset_at", json!(unix_now() - 1)),
        ("reset_at", Value::Null),
    ] {
        let mut invalid = serde_json::to_value(usage()).unwrap();
        invalid["rate_limit"]["primary_window"][field] = value;
        assert!(
            !eligible(&serde_json::from_value(invalid).unwrap(), None, unix_now()),
            "{field}"
        );
    }
    for (field, value) in [
        ("used_percent", json!(100)),
        ("used_percent", json!(101)),
        ("used_percent", json!(-1)),
        ("used_percent", Value::Null),
        ("limit_window_seconds", json!(86400)),
        ("reset_at", json!(unix_now() - 1)),
    ] {
        let mut invalid = serde_json::to_value(usage()).unwrap();
        invalid["rate_limit"]["secondary_window"][field] = value;
        assert!(
            !eligible(&serde_json::from_value(invalid).unwrap(), None, unix_now()),
            "{field}"
        );
    }
    let mut blocked = usage();
    blocked.rate_limit.as_mut().unwrap().allowed = Some(false);
    assert!(!eligible(&blocked, None, unix_now()));
    blocked.rate_limit.as_mut().unwrap().allowed = None;
    blocked.rate_limit.as_mut().unwrap().limit_reached = Some(true);
    assert!(!eligible(&blocked, None, unix_now()));
    assert!(!eligible(
        &Usage {
            rate_limit: None,
            ..usage()
        },
        None,
        unix_now()
    ));
    assert!(!eligible(
        &usage(),
        Some(&config::AccountReserve {
            short_term_percent: None,
            long_term_percent: Some(50)
        }),
        unix_now()
    ));
}

#[tokio::test]
async fn activation_is_opt_in_and_requires_enabled_pool() {
    let mut fixture = fixture().await;
    fixture.config.auto_activate = false;
    fixture.config.save(&fixture.api.paths).unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    fixture.config.auto_activate = true;
    fixture.config.enabled = false;
    fixture.config.save(&fixture.api.paths).unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    assert!(fixture.server.received_requests().await.unwrap().is_empty());
    assert!(
        !serde_json::from_value::<SubscriptionConfig>(json!({}))
            .unwrap()
            .auto_activate
    );
}

#[tokio::test]
async fn activation_only_targets_selected_idle_accounts_and_survives_restart() {
    let fixture = fixture().await;
    mount_usage(&fixture, usage()).await;
    mount_response(&fixture, 200).await;
    fixture.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 1);
    let mut restarted = SubscriptionApi::new(fixture.api.paths.clone());
    restarted.native_base = fixture.server.uri();
    restarted.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 1);
    assert_eq!(
        fixture
            .server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| request.method == "GET")
            .count(),
        3 // two initial samples, then a check for an independent weekly reset
    );
}

#[tokio::test]
async fn failed_requests_are_not_replayed_even_if_quota_stays_at_zero_used() {
    let fixture = fixture().await;
    mount_usage(&fixture, usage()).await;
    mount_response(&fixture, 500).await;
    fixture.api.activate_idle_accounts().await.unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 1);
    assert!(ledger(&fixture)[&fixture.ids[1]] <= unix_now() + FAILURE_BACKOFF);
}

#[tokio::test]
async fn used_exhausted_unknown_reserved_and_cooled_accounts_are_skipped() {
    for invalid in [
        json!({"rate_limit":{"primary_window":{"used_percent":1,"limit_window_seconds":FIVE_HOURS,"reset_at":unix_now()+FIVE_HOURS}}}),
        json!({"rate_limit":null}),
    ] {
        let fixture = fixture().await;
        mount_usage(&fixture, serde_json::from_value(invalid).unwrap()).await;
        fixture.api.activate_idle_accounts().await.unwrap();
        assert_eq!(posts(&fixture).await, 0);
    }
    let mut fixture = fixture().await;
    mount_usage(&fixture, usage()).await;
    fixture.config.account_reserves.insert(
        fixture.ids[1].clone(),
        config::AccountReserve {
            short_term_percent: Some(100),
            long_term_percent: None,
        },
    );
    fixture.config.save(&fixture.api.paths).unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 0);
    fixture.config.account_reserves.clear();
    fixture.config.save(&fixture.api.paths).unwrap();
    fixture.api.cool(
        &fixture.ids[1],
        "gpt-test",
        CoolReason::RateLimit,
        unix_now() + 300,
    );
    fixture.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 0);
}

#[tokio::test]
async fn recent_and_inflight_pool_accounts_are_not_activated() {
    let mut fixture = fixture().await;
    fixture.config.account_order.push(fixture.ids[2].clone());
    fixture.config.save(&fixture.api.paths).unwrap();
    let busy = fixture.api.begin_foreground(&fixture.ids[1]);
    let recent = fixture.api.begin_foreground(&fixture.ids[2]);
    assert_eq!(
        fixture.api.quota_activity(),
        (
            HashSet::from([fixture.ids[1].clone(), fixture.ids[2].clone()]),
            0
        )
    );
    drop(recent);
    assert_eq!(
        fixture.api.quota_activity().0,
        HashSet::from([fixture.ids[1].clone()])
    );
    fixture.api.activate_idle_accounts().await.unwrap();
    assert!(fixture.server.received_requests().await.unwrap().is_empty());
    drop(busy);
    assert!(fixture.api.quota_activity().0.is_empty());
    assert!(!fixture.api.activation_idle(&fixture.ids[2]).unwrap());
    for at in fixture.api.activity.lock().unwrap().recent.values_mut() {
        *at -= POLL_INTERVAL;
    }
    assert!(fixture.api.activation_idle(&fixture.ids[1]).unwrap());
    assert!(fixture.api.activation_idle(&fixture.ids[2]).unwrap());
}

#[tokio::test]
async fn corrupt_ledger_fails_closed_and_cross_process_lock_skips_checks() {
    let fixture = fixture().await;
    let ledger = fixture
        .api
        .paths
        .state_dir
        .join("subscription-activation.json");
    std::fs::write(&ledger, "invalid").unwrap();
    assert!(fixture.api.activate_idle_accounts().await.is_err());
    std::fs::write(&ledger, "{}").unwrap();
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(
            fixture
                .api
                .paths
                .state_dir
                .join("subscription-activation.lock"),
        )
        .unwrap();
    lock.lock_exclusive().unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    assert!(fixture.server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn changed_selection_during_quota_query_prevents_post() {
    let fixture = fixture().await;
    let started = Arc::new(tokio::sync::Notify::new());
    let signal = started.clone();
    Mock::given(method("GET"))
        .and(path("/usage"))
        .respond_with(move |_: &wiremock::Request| {
            signal.notify_one();
            ResponseTemplate::new(200)
                .set_body_json(usage())
                .set_delay(Duration::from_millis(200))
        })
        .mount(&fixture.server)
        .await;
    let api = fixture.api.clone();
    let worker = tokio::spawn(async move { api.activate_idle_accounts().await });
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    fixture
        .api
        .save(SubscriptionConfig {
            auto_activate: false,
            ..fixture.config.clone()
        })
        .unwrap();
    worker.await.unwrap().unwrap();
    assert_eq!(posts(&fixture).await, 0);
}

#[tokio::test]
async fn expired_attempt_ledger_allows_one_new_attempt_without_changing_live_auth() {
    let fixture = fixture().await;
    mount_usage(&fixture, usage()).await;
    mount_response(&fixture, 200).await;
    let auth_before = std::fs::read(fixture.api.paths.live_auth()).unwrap();
    std::fs::write(
        fixture
            .api
            .paths
            .state_dir
            .join("subscription-activation.json"),
        serde_json::to_vec(&HashMap::from([(fixture.ids[1].clone(), unix_now() - 1)])).unwrap(),
    )
    .unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    fixture.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 1);
    assert_eq!(
        std::fs::read(fixture.api.paths.live_auth()).unwrap(),
        auth_before
    );
    let requests = fixture.server.received_requests().await.unwrap();
    let request = requests
        .iter()
        .find(|request| request.method == "POST")
        .unwrap();
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    assert_eq!(
        body["input"],
        json!([{"role":"user","content":"Reply only with OK."}])
    );
    for key in ["previous_response_id", "conversation", "thread_id"] {
        assert!(body.get(key).is_none());
    }
}

#[tokio::test]
async fn foreground_request_interrupts_pending_background_generation() {
    let fixture = fixture().await;
    mount_usage(&fixture, usage()).await;
    let started = Arc::new(tokio::sync::Notify::new());
    let signal = started.clone();
    Mock::given(method("POST"))
        .and(path("/responses"))
        .respond_with(move |_: &wiremock::Request| {
            signal.notify_one();
            ResponseTemplate::new(200).set_delay(Duration::from_secs(5))
        })
        .mount(&fixture.server)
        .await;
    let api = fixture.api.clone();
    let worker = tokio::spawn(async move { api.activate_idle_accounts().await });
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    let foreground = fixture.api.begin_foreground(&fixture.ids[1]);
    tokio::time::timeout(Duration::from_secs(1), worker)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    drop(foreground);
    let log = std::fs::read_to_string(fixture.api.paths.log_path()).unwrap();
    assert!(log.contains("interrupted"));
    assert!(ledger(&fixture)[&fixture.ids[1]] <= unix_now() + 300);
}

#[tokio::test]
async fn temporary_accounts_are_excluded_from_background_auto_activation() {
    let mut fixture = fixture().await;
    fixture.config.account_temporary.insert(
        fixture.ids[1].clone(),
        config::AccountTemporary {
            short_term_percent: Some(20),
            long_term_percent: None,
            ..Default::default()
        },
    );
    fixture.api.save(fixture.config.clone()).unwrap();
    mount_usage(&fixture, usage()).await;
    mount_response(&fixture, 200).await;
    fixture.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&fixture).await, 0);
}

fn ledger(f: &Fixture) -> HashMap<String, u64> {
    serde_json::from_slice(
        &std::fs::read(f.api.paths.state_dir.join("subscription-activation.json")).unwrap(),
    )
    .unwrap()
}

fn weekly(short: f64) -> Usage {
    serde_json::from_value(json!({"rate_limit":{
        "secondary_window":{"used_percent":short,"limit_window_seconds":FIVE_HOURS,
            "reset_after_seconds":if short == 0.0 { FIVE_HOURS } else { 900 },
            "reset_at":unix_now()+if short == 0.0 { FIVE_HOURS } else { 900 }},
        "primary_window":{"used_percent":0,"limit_window_seconds":WEEK,
            "reset_after_seconds":WEEK,"reset_at":unix_now()+WEEK}
    }}))
    .unwrap()
}

#[tokio::test]
async fn weekly_reset_can_start_during_a_running_or_cooling_short_window() {
    let f = fixture().await;
    let id = &f.ids[1];
    let until = unix_now() + 1800;
    std::fs::write(
        f.api.paths.state_dir.join("subscription-activation.json"),
        serde_json::to_vec(&HashMap::from([(id, until)])).unwrap(),
    )
    .unwrap();
    mount_usage(&f, weekly(31.0)).await;
    mount_response(&f, 200).await;
    f.api.activate_idle_accounts().await.unwrap();
    f.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&f).await, 1);
    assert_eq!(ledger(&f)[id], until);
    assert!(ledger(&f)[&format!("week:{id}")] > unix_now() + FIVE_HOURS);
}

#[tokio::test]
async fn selected_login_starts_both_once_after_official_stream_closes() {
    let mut f = fixture().await;
    f.config.account_order = vec![f.ids[0].clone()];
    f.config.save(&f.api.paths).unwrap();
    let auth = std::fs::read(f.api.paths.live_auth()).unwrap();
    mount_usage(&f, weekly(0.0)).await;
    Mock::given(method("POST"))
        .and(header("chatgpt-account-id", "a"))
        .respond_with(ResponseTemplate::new(200).set_body_string(
            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
        ))
        .mount(&f.server)
        .await;
    let stream = f
        .api
        .with_official_activity(async { Response::new(Body::from("ok")) })
        .await;
    assert_eq!(f.api.quota_activity(), (HashSet::new(), 1));
    f.api.activate_idle_accounts().await.unwrap();
    assert!(f.server.received_requests().await.unwrap().is_empty());
    drop(stream);
    assert_eq!(f.api.quota_activity(), (HashSet::new(), 0));
    f.api.activate_idle_accounts().await.unwrap();
    f.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&f).await, 1);
    assert_eq!(ledger(&f).len(), 2);
    assert_eq!(std::fs::read(f.api.paths.live_auth()).unwrap(), auth);
}

#[tokio::test]
async fn fixed_resets_with_zero_reported_usage_do_not_retrigger() {
    let f = fixture().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_json(weekly(0.0)))
        .mount(&f.server)
        .await;
    f.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&f).await, 0);
}

#[test]
fn running_windows_and_exhausted_or_reserved_short_quota_block_weekly_activation() {
    let mut both = weekly(0.0);
    let rate = both.rate_limit.as_mut().unwrap();
    rate.primary_window.as_mut().unwrap().reset_after_seconds = Some(WEEK - 500);
    rate.secondary_window.as_mut().unwrap().reset_after_seconds = Some(FIVE_HOURS - 500);
    assert!(!eligible(&both, None, unix_now()));
    assert!(!eligible(&weekly(100.0), None, unix_now()));
    assert!(!eligible(
        &weekly(80.0),
        Some(&config::AccountReserve {
            short_term_percent: Some(20),
            long_term_percent: None
        }),
        unix_now()
    ));
}

#[tokio::test]
async fn priority_accounts_are_skipped_even_if_both_windows_are_unused() {
    let mut f = fixture().await;
    f.config.account_priority = f.config.account_order.clone();
    f.config.save(&f.api.paths).unwrap();
    f.api.activate_idle_accounts().await.unwrap();
    assert!(f.server.received_requests().await.unwrap().is_empty());
}

#[test]
fn server_rounding_can_exceed_the_full_window_by_one_second() {
    let mut value = weekly(0.0);
    let rate = value.rate_limit.as_mut().unwrap();
    rate.primary_window.as_mut().unwrap().reset_after_seconds = Some(WEEK + 1);
    rate.secondary_window.as_mut().unwrap().reset_after_seconds = Some(FIVE_HOURS - 1);
    let result = candidates(&value, None, unix_now());
    assert!(result.short.is_some() && result.week.is_some());
}

#[tokio::test]
async fn activation_uses_the_first_assigned_model_and_skips_unassigned_accounts() {
    let mut f = fixture().await;
    let mut restricted = f.config.models[0].clone();
    restricted.model_id = "restricted".into();
    f.config.models.insert(0, restricted);
    f.config.account_order.push(f.ids[2].clone());
    f.config
        .model_accounts
        .insert("restricted".into(), vec![f.ids[0].clone()]);
    f.config
        .model_accounts
        .insert("gpt-test".into(), vec![f.ids[1].clone()]);
    f.config.save(&f.api.paths).unwrap();
    mount_usage(&f, usage()).await;
    mount_response(&f, 200).await;
    f.api.activate_idle_accounts().await.unwrap();
    assert_eq!(posts(&f).await, 1);
    let requests = f.server.received_requests().await.unwrap();
    assert!(
        requests
            .iter()
            .all(|r| r.headers["chatgpt-account-id"] == "b")
    );
    assert_eq!(
        requests
            .iter()
            .find(|r| r.method == "POST")
            .unwrap()
            .body_json::<Value>()
            .unwrap()["model"],
        "gpt-test"
    );
}
