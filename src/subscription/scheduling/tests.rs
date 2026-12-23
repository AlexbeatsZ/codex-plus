use super::*;
use crate::subscription::config::{AccountReserve, AccountTemporary, TemporaryResetTarget};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

struct Fixture {
    _temp: tempfile::TempDir,
    api: SubscriptionApi,
    config: SubscriptionConfig,
    ids: Vec<String>,
    server: MockServer,
}

fn usage(short_used: f64, weekly_used: f64, days: u64) -> Usage {
    serde_json::from_value(json!({"rate_limit":{
        "primary_window":{"used_percent":short_used,"limit_window_seconds":18000,"reset_at":unix_now()+3600},
        "secondary_window":{"used_percent":weekly_used,"limit_window_seconds":604800,"reset_at":unix_now()+days*86400}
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
    let vault = AccountVault::new(paths.clone());
    let jwt = |v: Value| {
        format!(
            "header.{}.signature",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string())
        )
    };
    let ids: Vec<_> = ["a","b","c"].iter().map(|id| {
        vault.import_auth(&serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{
            "id_token":jwt(json!({"sub":id,"email":format!("{id}@test.invalid")})),
            "access_token":jwt(json!({"sub":id,"exp":unix_now()+3600})),"refresh_token":format!("refresh-{id}"),"account_id":id
        }})).unwrap()).unwrap().record_id
    }).collect();
    let config = SubscriptionConfig {
        enabled: true,
        account_order: ids.clone(),
        models: vec![crate::providers::SaveModel {
            model_id: "gpt-test".into(),
            display_name: String::new(),
            visible: true,
            context_window: None,
            tool_mode: None,
        }],
        ..Default::default()
    };
    config.save(&paths).unwrap();
    crate::native_gateway::archive_official(
        &paths,
        &json!({"models":[{"slug":"gpt-test","context_window":272000,"comp_hash":"fixture","tool_mode":"code_mode_only"}]}),
    )
    .unwrap();
    let mut api = SubscriptionApi::new(paths);
    api.native_base = server.uri();
    for (id, u) in ids
        .iter()
        .zip([usage(20., 40., 1), usage(10., 20., 4), usage(60., 10., 6)])
    {
        api.quota.observe_event(id, Some(u));
    }
    Mock::given(method("POST")).and(path("/responses"))
        .respond_with(ResponseTemplate::new(200).set_body_string("data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\"}\n\n"))
        .mount(&server).await;
    Fixture {
        _temp: temp,
        api,
        config,
        ids,
        server,
    }
}

async fn send(f: &Fixture, session: &str) -> (StatusCode, String) {
    let mut headers = HeaderMap::new();
    headers.insert("thread-id", HeaderValue::from_str(session).unwrap());
    let response = f
        .api
        .responses(
            headers,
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
    axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    (status, id)
}

#[tokio::test]
async fn seven_concurrent_sessions_balance_across_three_accounts_and_stay_bound() {
    let f = fixture().await;
    let sessions: Vec<_> = (0..7).map(|i| format!("new-{i}")).collect();
    let results = futures_util::future::join_all(sessions.iter().map(|s| send(&f, s))).await;
    let states = f.api.scheduling_states(&f.config);
    let counts: Vec<_> = states
        .iter()
        .map(|s| s["activeSessions"].as_u64().unwrap())
        .collect();
    assert_eq!(counts, [3, 2, 2]);
    for (session, (status, id)) in sessions.iter().zip(results) {
        assert_eq!(status, StatusCode::OK);
        assert_eq!(send(&f, session).await.1, id);
    }
    assert_eq!(f.api.scheduling_states(&f.config)[0]["activeSessions"], 3);
    assert!(f.api.session_load.lock().unwrap().is_empty());
}

#[tokio::test]
async fn pending_claims_deduplicate_release_on_drop_and_recheck_fallback_load() {
    let f = fixture().await;
    let client = f.config.client().unwrap();
    let schedule = || f.api.scheduled_accounts(&f.config, "gpt-test", &client);
    let request = |session: &str| {
        let mut headers = HeaderMap::new();
        headers.insert("thread-id", HeaderValue::from_str(session).unwrap());
        cache::Request::new(&f.api, &headers, &json!({}))
    };
    let (mut first, _, _) = schedule().await;
    let (mut second, _, _) = schedule().await;
    let a = first.claim(&f.api, &request("x")).unwrap();
    let duplicate = schedule().await.0.claim(&f.api, &request("x")).unwrap();
    assert_eq!(a.account, f.ids[0]);
    assert_eq!(duplicate.account, a.account);
    assert_eq!(f.api.scheduling_states(&f.config)[0]["activeSessions"], 1);
    drop(duplicate);
    let b = second.claim(&f.api, &request("y")).unwrap();
    assert_eq!(b.account, f.ids[1]);
    drop(a);
    assert_eq!(f.api.bound_account(Some("thread-id:x")), None);
    let c = first.claim(&f.api, &request("x")).unwrap();
    assert_eq!(c.account, f.ids[2]);
    drop((b, c));
    assert!(f.api.session_load.lock().unwrap().is_empty());
    assert_eq!(send(&f, "z").await.1, f.ids[0]);
}

#[tokio::test]
async fn display_counts_only_active_distinct_threads_with_recent_pool_bindings() {
    let f = fixture().await;
    let a = &f.ids[0];
    let b = &f.ids[1];
    for key in [
        "thread-id:x",
        "thread-id:y",
        "thread-id:idle",
        "session-id:z",
    ] {
        f.api.bind_session(Some(key), a);
    }
    let active = json!(["x", "x", "y", "z", "unknown", null]);
    let mut service = crate::service::BridgeService::new(f.api.paths.clone());
    service.apis =
        crate::integrations::ApiIntegrations::with_subscription(f.api.paths.clone(), f.api.clone());
    let poll = service
        .handle("/accounts/activity", json!({"activeThreads": active}))
        .await;
    assert_eq!(poll["recordIds"], json!([]));
    assert_eq!(poll["activeTasks"][a.as_str()], 2);
    assert!(poll.get("recentRecordIds").is_none());
    assert_eq!(
        f.api.active_task_counts(&active, &HashSet::new()),
        HashMap::from([(a.clone(), 2)])
    );
    // A request moved to b, but haven't received its response headers yet.
    // Pending requests for that same thread count once and suppress its old binding.
    f.api
        .session_load
        .lock()
        .unwrap()
        .insert((b.clone(), "thread-id:y".into()), 2);
    assert_eq!(
        f.api
            .active_task_counts(&active, &HashSet::from([b.clone()])),
        HashMap::from([(a.clone(), 1), (b.clone(), 1)])
    );
    f.api.session_load.lock().unwrap().clear();
    f.api.bind_session(Some("thread-id:y"), b);
    assert_eq!(
        f.api.active_task_counts(&active, &HashSet::new()),
        HashMap::from([(a.clone(), 1), (b.clone(), 1)])
    );
    f.api
        .affinity
        .lock()
        .unwrap()
        .get_mut("thread-id:x")
        .unwrap()
        .touched_at -= 3600;
    assert_eq!(
        f.api.active_task_counts(&active, &HashSet::new()),
        HashMap::from([(b.clone(), 1)])
    );
    assert!(
        f.api
            .active_task_counts(&Value::Null, &HashSet::new())
            .is_empty()
    );
}

#[tokio::test]
async fn idle_bindings_keep_affinity_but_only_open_streams_extend_the_load_window() {
    let f = fixture().await;
    let mut headers = HeaderMap::new();
    headers.insert("thread-id", HeaderValue::from_static("long"));
    let response = f
        .api
        .responses(
            headers,
            json!({"model":route_id("gpt-test"),"stream":true,"input":[]}),
            false,
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let load = || f.api.scheduling_states(&f.config)[0]["activeSessions"].clone();
    assert_eq!(load(), 1);
    f.api
        .affinity
        .lock()
        .unwrap()
        .get_mut("thread-id:long")
        .unwrap()
        .touched_at -= ACTIVE_WINDOW;
    assert_eq!(load(), 1);
    assert_eq!(send(&f, "other").await.1, f.ids[1]);
    drop(response);
    assert_eq!(load(), 0);
    assert_eq!(
        f.api.bound_account(Some("thread-id:long")),
        Some(f.ids[0].clone())
    );
    assert_eq!(send(&f, "fresh").await.1, f.ids[0]);
    assert_eq!(send(&f, "long").await.1, f.ids[0]);
}

#[tokio::test]
async fn weekly_score_ranks_new_sessions_and_short_window_only_gates_availability() {
    let f = fixture().await;
    assert_eq!(send(&f, "new-a").await, (StatusCode::OK, f.ids[0].clone()));
    f.api
        .quota
        .observe_event(&f.ids[0], Some(usage(100., 40., 1)));
    assert_eq!(send(&f, "new-b").await, (StatusCode::OK, f.ids[1].clone()));
    let current = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert_eq!(current.account_order, f.ids);
}

#[tokio::test]
async fn priority_order_affinity_force_and_restart_use_the_same_policy() {
    let mut f = fixture().await;
    assert_eq!(send(&f, "sticky").await.1, f.ids[0]);
    f.config.account_priority = vec![f.ids[2].clone(), f.ids[1].clone()];
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(send(&f, "sticky").await.1, f.ids[0]);
    assert_eq!(send(&f, "new-priority").await.1, f.ids[2]);
    // Recreate the broker: account affinity survives without copying credentials.
    let mut api = SubscriptionApi::new(f.api.paths.clone());
    api.native_base = f.server.uri();
    for id in &f.ids {
        api.quota.observe_event(id, Some(usage(20., 20., 1)));
    }
    f.api = api;
    assert_eq!(send(&f, "sticky").await.1, f.ids[0]);
    f.config.force_priority = true;
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(send(&f, "sticky").await.1, f.ids[2]);
    f.api
        .quota
        .observe_event(&f.ids[2], Some(usage(100., 20., 1)));
    assert_eq!(send(&f, "new-fallback").await.1, f.ids[1]);
    assert_eq!(
        SubscriptionConfig::load(&f.api.paths)
            .unwrap()
            .account_priority,
        f.config.account_priority
    );
}

#[tokio::test]
async fn completed_weekly_target_returns_to_auto_and_does_not_reapply_stale_policy() {
    let mut f = fixture().await;
    f.config.account_priority = vec![f.ids[2].clone()];
    f.config.account_temporary.insert(
        f.ids[2].clone(),
        AccountTemporary {
            weekly_remaining_percent: Some(10),
            ..Default::default()
        },
    );
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(send(&f, "before").await.1, f.ids[2]);
    f.api
        .observe_event_and_temporary(&f.ids[2], Some(usage(80., 90., 6)));
    let current = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(current.account_priority.is_empty());
    assert!(!current.account_temporary.contains_key(&f.ids[2]));
    assert_eq!(current.account_order, f.ids);
    assert_eq!(send(&f, "after").await.1, f.ids[0]);
    // The prior session still has affinity to c, which remains legally available.
    assert_eq!(send(&f, "before").await.1, f.ids[2]);
}

#[tokio::test]
async fn scheduling_can_complete_a_goal_and_select_auto_in_the_same_request() {
    let mut f = fixture().await;
    f.config.account_priority = vec![f.ids[2].clone()];
    f.config.account_temporary.insert(
        f.ids[2].clone(),
        AccountTemporary {
            weekly_remaining_percent: Some(10),
            ..Default::default()
        },
    );
    f.config.save(&f.api.paths).unwrap();
    // Store an observation directly so no UI/query reconciliation runs beforehand.
    f.api
        .quota
        .observe_event(&f.ids[2], Some(usage(20., 90., 6)));
    assert_eq!(send(&f, "goal-during-send").await.1, f.ids[0]);
    let current = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert_eq!(current.account_order, f.ids);
    assert!(current.account_priority.is_empty());
    assert!(current.account_temporary.is_empty());
}

#[tokio::test]
async fn duration_and_week_reset_exit_priority_but_short_exhaustion_does_not() {
    let mut f = fixture().await;
    let id = f.ids[2].clone();
    f.config.account_priority = vec![id.clone()];
    f.config.account_priority_exit.insert(
        id.clone(),
        AccountTemporary {
            until_reset: Some(TemporaryResetTarget::Long),
            ..Default::default()
        },
    );
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(send(&f, "week-before").await.1, id);
    f.api
        .observe_event_and_temporary(&id, Some(usage(100., 20., 6)));
    assert_eq!(
        SubscriptionConfig::load(&f.api.paths)
            .unwrap()
            .account_priority,
        vec![id.clone()]
    );
    f.api
        .observe_event_and_temporary(&id, Some(usage(0., 0., 7)));
    assert!(
        SubscriptionConfig::load(&f.api.paths)
            .unwrap()
            .account_priority
            .is_empty()
    );
    f.config.account_priority = vec![id.clone()];
    f.config.account_priority_exit.insert(
        id.clone(),
        AccountTemporary {
            duration_minutes: Some(1),
            ..Default::default()
        },
    );
    f.api.save(f.config.clone()).unwrap();
    f.api
        .quota
        .priority_exit
        .lock()
        .unwrap()
        .get_mut(&id)
        .unwrap()
        .expires_at = Some(unix_now() as i64);
    let view = f.api.view().unwrap();
    assert_eq!(view["config"]["accountPriority"], json!([]));
    assert_eq!(view["config"]["accountOrder"], json!(f.ids));
}

#[tokio::test]
async fn reserves_unknown_quota_and_cooldown_override_priority_and_affinity() {
    let mut f = fixture().await;
    assert_eq!(send(&f, "sticky").await.1, f.ids[0]);
    f.config.account_priority = vec![f.ids[2].clone()];
    f.config.force_priority = true;
    f.config.account_reserves.insert(
        f.ids[2].clone(),
        AccountReserve {
            long_term_percent: Some(95),
            ..Default::default()
        },
    );
    f.config.save(&f.api.paths).unwrap();
    f.api
        .cool(&f.ids[0], "gpt-test", CoolReason::Quota, unix_now() + 60);
    assert_eq!(send(&f, "sticky").await.1, f.ids[1]);
    f.api.quota.record(&f.ids[1], None);
    assert_eq!(send(&f, "unknown").await.0, StatusCode::SERVICE_UNAVAILABLE);
}

#[test]
fn weekly_score_uses_window_duration_instead_of_primary_secondary_position() {
    let mut value = usage(99., 40., 1);
    let rate = value.rate_limit.as_mut().unwrap();
    std::mem::swap(&mut rate.primary_window, &mut rate.secondary_window);
    assert!((weekly_score(&value).unwrap() - 60.).abs() < 0.01);
    assert!(available(&value));
    value.rate_limit.as_mut().unwrap().allowed = Some(false);
    assert!(!available(&value));
}

#[tokio::test]
async fn temporary_join_works_both_with_and_without_priority_and_exits_entire_pool() {
    let mut f = fixture().await;
    let c = f.ids[2].clone();

    // 1. Non-priority temporary join: c has lower weekly score than a, so a is chosen first,
    //    and c is NOT forced into account_priority.
    f.config.account_temporary.insert(
        c.clone(),
        AccountTemporary {
            short_term_percent: Some(10),
            ..Default::default()
        },
    );
    f.api.save(f.config.clone()).unwrap();
    for (id, u) in f
        .ids
        .iter()
        .zip([usage(20., 40., 1), usage(10., 20., 4), usage(60., 10., 6)])
    {
        f.api.quota.record(id, Some(u));
    }
    let loaded = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(loaded.account_priority.is_empty());
    assert_eq!(send(&f, "auto-temp").await.1, f.ids[0]);
    // Reaching c's temporary usage cap (+10% from 60% -> 70%) removes c completely from account_order.
    f.api
        .observe_event_and_temporary(&c, Some(usage(70., 10., 6)));
    let after_non_priority = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(!after_non_priority.account_order.contains(&c));
    assert!(!after_non_priority.account_temporary.contains_key(&c));

    // 2. Priority temporary join: c is in BOTH account_priority and account_temporary.
    let mut next = after_non_priority;
    next.account_order.push(c.clone());
    next.account_priority = vec![c.clone()];
    next.account_temporary.insert(
        c.clone(),
        AccountTemporary {
            short_term_percent: Some(10),
            ..Default::default()
        },
    );
    f.api.save(next).unwrap();
    for (id, u) in f
        .ids
        .iter()
        .zip([usage(20., 40., 1), usage(10., 20., 4), usage(70., 10., 6)])
    {
        f.api.quota.record(id, Some(u));
    }
    assert_eq!(send(&f, "priority-temp").await.1, c);
    // Reaching c's temporary cap (+10% from 70% -> 80%) removes c from BOTH account_priority AND account_order.
    f.api
        .observe_event_and_temporary(&c, Some(usage(80., 10., 6)));
    let after_priority = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(!after_priority.account_order.contains(&c));
    assert!(!after_priority.account_priority.contains(&c));
    assert!(!after_priority.account_temporary.contains_key(&c));
}

#[tokio::test]
async fn priority_exit_demotes_to_auto_while_preserving_orthogonal_temporary_join() {
    let mut f = fixture().await;
    let c = f.ids[2].clone();
    f.config.account_priority = vec![c.clone()];
    f.config.account_priority_exit.insert(
        c.clone(),
        AccountTemporary {
            weekly_remaining_percent: Some(50),
            ..Default::default()
        },
    );
    f.config.account_temporary.insert(
        c.clone(),
        AccountTemporary {
            short_term_percent: Some(30),
            ..Default::default()
        },
    );
    f.api.quota.record(&c, Some(usage(20., 40., 6)));
    f.api.save(f.config.clone()).unwrap();
    for (id, u) in f
        .ids
        .iter()
        .zip([usage(20., 40., 1), usage(10., 20., 4), usage(20., 40., 6)])
    {
        f.api.quota.record(id, Some(u));
    }
    assert_eq!(send(&f, "both-1").await.1, c);

    // Weekly remaining hits 50% (used 50%): priority exit completes, demoting c to auto pool,
    // while temporary join (only +10% of 30%) stays active in account_order!
    f.api
        .observe_event_and_temporary(&c, Some(usage(30., 50., 6)));
    let mid = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(mid.account_priority.is_empty());
    assert!(mid.account_priority_exit.is_empty());
    assert!(mid.account_order.contains(&c));
    assert!(mid.account_temporary.contains_key(&c));

    // Later, short usage reaches +30% (used 50%): temporary join completes and removes c from the pool.
    f.api
        .observe_event_and_temporary(&c, Some(usage(50., 50., 6)));
    let end = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(!end.account_order.contains(&c));
    assert!(!end.account_temporary.contains_key(&c));
}

#[tokio::test]
async fn pool_slots_schedule_sequential_accounts_and_multiple_auto_groups() {
    use config::PoolSlot;

    let mut f = fixture().await;
    let (a, b, c) = (f.ids[0].clone(), f.ids[1].clone(), f.ids[2].clone());
    // Ordered schedule: [Group("tier1", [b, c]), Account(a)]
    // Inside tier1, weekly score ranks c (90%/2d = 45%/d) ahead of b (60%/4d = 15%/d).
    // Only when both b and c are unavailable does scheduling advance to slot 1 (Account(a)).
    f.config.pool_slots = vec![
        PoolSlot::Group {
            id: "tier1".into(),
            name: "主力组".into(),
            members: vec![b.clone(), c.clone()],
        },
        PoolSlot::Account {
            record_id: a.clone(),
        },
    ];
    f.api.save(f.config.clone()).unwrap();
    let saved = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert_eq!(saved.account_order, vec![b.clone(), c.clone(), a.clone()]);
    assert_eq!(saved.account_priority, vec![a.clone()]);

    f.api.quota.record(&a, Some(usage(10., 10., 1))); // huge score (90%/d), but slot 1!
    f.api.quota.record(&b, Some(usage(10., 40., 4))); // 60%/4d = 15%/d, slot 0
    f.api.quota.record(&c, Some(usage(10., 10., 2))); // 90%/2d = 45%/d, slot 0
    assert_eq!(send(&f, "group-s1").await.1, c);

    // Exhaust c's 5h window -> falls back to b inside tier1 (still ahead of slot 1 Account(a))
    f.api.quota.record(&c, Some(usage(100., 10., 2)));
    assert_eq!(send(&f, "group-s2").await.1, b);

    // Exhaust b's 5h window -> entire tier1 unavailable -> advances to slot 1 Account(a)
    f.api.quota.record(&b, Some(usage(100., 40., 4)));
    assert_eq!(send(&f, "group-s3").await.1, a);

    // When tier1 recovers:
    // - without force_priority, existing session "group-s3" keeps affinity on a
    // - with force_priority, higher slot (tier1 -> c) overrides lower-slot affinity on a!
    f.api.quota.record(&c, Some(usage(10., 10., 2)));
    assert_eq!(send(&f, "group-s3").await.1, a);

    let mut forced = SubscriptionConfig::load(&f.api.paths).unwrap();
    forced.force_priority = true;
    f.api.save(forced).unwrap();
    f.api.quota.record(&a, Some(usage(10., 10., 1)));
    f.api.quota.record(&b, Some(usage(100., 40., 4)));
    f.api.quota.record(&c, Some(usage(10., 10., 2)));
    assert_eq!(send(&f, "group-s3").await.1, c);
}

#[tokio::test]
async fn conditional_transition_moves_account_to_configured_fallback_group_on_short_remaining() {
    use config::{FallbackTarget, PoolSlot};

    let mut f = fixture().await;
    let (a, b, c) = (f.ids[0].clone(), f.ids[1].clone(), f.ids[2].clone());
    // Schedule: [Account(a), Group("g1", [b]), Group("g2", [c])]
    // Account a has a temporary rule: when 5h remaining <= 30%, transition into Group("g2").
    f.config.pool_slots = vec![
        PoolSlot::Account {
            record_id: a.clone(),
        },
        PoolSlot::Group {
            id: "g1".into(),
            name: "日常组".into(),
            members: vec![b.clone()],
        },
        PoolSlot::Group {
            id: "g2".into(),
            name: "备用组".into(),
            members: vec![c.clone()],
        },
    ];
    f.config.account_temporary.insert(
        a.clone(),
        AccountTemporary {
            short_remaining_percent: Some(30),
            fallback: Some(FallbackTarget::Group {
                group_id: "g2".into(),
            }),
            ..Default::default()
        },
    );
    f.api.save(f.config.clone()).unwrap();
    f.api.quota.record(&a, Some(usage(50., 20., 5))); // 5h remaining = 50% > 30% -> stays in slot 0
    f.api.quota.record(&b, Some(usage(20., 20., 5)));
    f.api.quota.record(&c, Some(usage(20., 20., 5)));
    assert_eq!(send(&f, "fallback-s1").await.1, a);

    // Now a's 5h used jumps to 75% (remaining 25% <= 30%) -> triggers transition into g2!
    // In the very same request, a is now in slot 2 (g2), so slot 0 (g1 -> b) wins immediately!
    f.api.quota.record(&a, Some(usage(75., 20., 5)));
    assert_eq!(send(&f, "fallback-s2").await.1, b);

    let after = SubscriptionConfig::load(&f.api.paths).unwrap();
    assert!(!after.account_temporary.contains_key(&a));
    assert!(after.account_order.contains(&a));
    assert_eq!(
        after.pool_slots,
        vec![
            PoolSlot::Group {
                id: "g1".into(),
                name: "日常组".into(),
                members: vec![b],
            },
            PoolSlot::Group {
                id: "g2".into(),
                name: "备用组".into(),
                members: vec![c, a],
            },
        ]
    );
}

mod cache_tests {
    use super::*;
    use crate::subscription::cache::{Request, TURN_STATE};

    fn uid() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    fn body(thread: &str, turn: &str, parent: Option<&str>) -> Value {
        let mut value = json!({"model":"gpt-test","stream":true,"input":[{"type":"message","id":uid(),"role":"user","content":"private-text"}],
            "instructions":"private-instructions","tools":[{"name":"exec"}],
            "prompt_cache_key":"private-key","client_metadata":{"thread_id":thread,"turn_id":turn}});
        if let Some(parent) = parent {
            value["client_metadata"]["x-openai-subagent"] = json!("collab_spawn");
            value["client_metadata"]["x-codex-parent-thread-id"] = json!(parent);
        }
        value
    }

    async fn run(f: &Fixture, body: &Value) -> String {
        let mut headers = HeaderMap::new();
        headers.insert("session-id", "shared-session".parse().unwrap());
        headers.insert(TURN_STATE, "untrusted".parse().unwrap());
        let response = f.api.responses(headers, body.clone(), false).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(!response.headers().contains_key(TURN_STATE));
        let account = response.headers()["x-codex-plus-account-record"]
            .to_str()
            .unwrap()
            .to_owned();
        axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        account
    }

    #[tokio::test]
    async fn parent_is_only_a_preference_for_new_spawned_threads() {
        let mut f = fixture().await;
        let parent = uid();
        let child = body(&uid(), &uid(), Some(&parent));
        let parent_key = format!("thread-id:{parent}");
        f.api.bind_session(Some(&parent_key), &f.ids[1]);
        f.config.account_priority = vec![f.ids[2].clone()];
        f.config.save(&f.api.paths).unwrap();
        assert_eq!(run(&f, &child).await, f.ids[1]);
        f.api.bind_session(Some(&parent_key), &f.ids[0]);
        assert_eq!(run(&f, &child).await, f.ids[1]);
        let mut other = body(&uid(), &uid(), Some(&parent));
        other["client_metadata"]["x-openai-subagent"] = json!("review");
        assert_eq!(run(&f, &other).await, f.ids[2]);
        f.api
            .quota
            .observe_event(&f.ids[0], Some(usage(100., 20., 1)));
        assert_eq!(
            run(&f, &body(&uid(), &uid(), Some(&parent))).await,
            f.ids[2]
        );
        assert_eq!(
            f.api.bound_account(Some(&parent_key)),
            Some(f.ids[0].clone())
        );
        f.config.force_priority = true;
        f.config.save(&f.api.paths).unwrap();
        assert_eq!(run(&f, &child).await, f.ids[2]);
    }

    #[tokio::test]
    async fn turn_state_stays_on_the_original_account_thread_and_turn() {
        let f = fixture().await;
        f.server.reset().await;
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200)
            .insert_header(TURN_STATE,"private-state")
            .set_body_string("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":2000,\"input_tokens_details\":{\"cached_tokens\":1600}}}}\n\n"))
            .mount(&f.server).await;
        let (parent, turn) = (uid(), uid());
        let first = body(&parent, &turn, None);
        let mut child = body(&uid(), &turn, Some(&parent));
        child["tools"] = json!([]);
        run(&f, &first).await;
        run(&f, &first).await;
        run(&f, &child).await;
        f.api
            .cool(&f.ids[0], "*", CoolReason::Quota, unix_now() + 60);
        assert_eq!(run(&f, &first).await, f.ids[1]);
        run(&f, &first).await;
        run(&f, &body(&parent, &uid(), None)).await;
        let requests = f.server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 6);
        for (i, request) in requests.iter().enumerate() {
            assert_eq!(
                request.headers.get(TURN_STATE).map(|h| h.to_str().unwrap()),
                matches!(i, 1 | 4).then_some("private-state")
            );
        }
        let sent: Value = serde_json::from_slice(&requests[2].body).unwrap();
        for name in ["tools", "instructions", "prompt_cache_key", "input"] {
            assert_eq!(sent[name], child[name]);
        }
        let log = std::fs::read_to_string(f.api.paths.log_path()).unwrap();
        assert!(!log.contains("private-"));
        assert!(log.contains("\"uncachedTokens\":400"));
        assert!(log.contains("\"commonInputItems\":1"));
        assert!(log.contains("\"sameToolSet\":false"));
    }

    #[tokio::test]
    async fn waiting_child_rechecks_the_pool_before_any_upstream_work() {
        let mut f = fixture().await;
        let parent = uid();
        let b = body(&uid(), &uid(), Some(&parent));
        let sibling = body(&uid(), &uid(), Some(&parent));
        let mut leader = Request::new(&f.api, &HeaderMap::new(), &b);
        leader.stagger(&f.api.cache, &b).await;
        let mut waiting = Box::pin(f.api.responses(HeaderMap::new(), sibling, false));
        assert!(futures_util::poll!(&mut waiting).is_pending());
        f.config.enabled = false;
        f.config.save(&f.api.paths).unwrap();
        drop(leader);
        let response = waiting.await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(f.server.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn siblings_wait_together_and_release_on_first_output_or_cancellation() {
        let f = fixture().await;
        let parent = uid();
        let b = body(&uid(), &uid(), Some(&parent));
        let sibling = body(&uid(), &uid(), Some(&parent));
        let headers = HeaderMap::new();
        for cancel in [false, true] {
            let mut leader = Request::new(&f.api, &headers, &b);
            leader.stagger(&f.api.cache, &b).await;
            let mut a = Request::new(&f.api, &headers, &sibling);
            let mut c = Request::new(&f.api, &headers, &body(&uid(), &uid(), Some(&parent)));
            let mut different = b.clone();
            different["tools"] = json!([]);
            let mut independent = Request::new(&f.api, &headers, &different);
            independent.stagger(&f.api.cache, &different).await;
            assert_eq!(independent.wait_ms, None);
            let mut waiting = Box::pin(async {
                tokio::join!(
                    a.stagger(&f.api.cache, &sibling),
                    c.stagger(&f.api.cache, &sibling)
                )
            });
            assert!(futures_util::poll!(&mut waiting).is_pending());
            if cancel {
                drop(leader)
            } else {
                leader.accepted(&f.api, &f.ids[0], None, &b);
            }
            tokio::time::timeout(Duration::from_secs(1), waiting)
                .await
                .unwrap();
            assert!(a.wait_ms.is_some() && c.wait_ms.is_some());
        }
    }
}

#[tokio::test]
async fn model_assignment_overrides_affinity_priority_and_survives_reorder() {
    let mut f = fixture().await;
    assert_eq!(send(&f, "sticky").await.1, f.ids[0]);
    f.config.account_priority = vec![f.ids[0].clone()];
    f.config
        .model_accounts
        .insert("gpt-test".into(), vec![f.ids[2].clone()]);
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(send(&f, "sticky").await.1, f.ids[2]);
    f.config.force_priority = true;
    f.config.account_order.swap(0, 1);
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(send(&f, "new").await.1, f.ids[2]);
    f.config.account_order.pop();
    f.config.save(&f.api.paths).unwrap();
    assert!(f.config.catalog().is_empty());
    assert_eq!(send(&f, "sticky").await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(f.server.received_requests().await.unwrap().len(), 3);
}

#[tokio::test]
async fn empty_model_assignment_denies_every_seat_and_invalid_ids_are_rejected() {
    let mut f = fixture().await;
    let mut other = f.config.models[0].clone();
    other.model_id = "other".into();
    f.config.models.push(other);
    f.config.model_accounts.insert("gpt-test".into(), vec![]);
    f.config.save(&f.api.paths).unwrap();
    assert_eq!(f.config.catalog().len(), 1);
    assert!(f.config.allows_model(&f.ids[1], "other"));
    assert_eq!(send(&f, "empty").await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        f.api
            .model_test_account(&f.ids[0], &json!({"model":"gpt-test"}))
            .await
            .is_err()
    );
    assert!(f.server.received_requests().await.unwrap().is_empty());
    for invalid in [vec![f.ids[0].clone(); 2], vec!["missing".into()]] {
        f.config.model_accounts.insert("gpt-test".into(), invalid);
        assert!(f.config.save(&f.api.paths).is_err());
    }
    f.config.model_accounts = HashMap::from([("unknown".into(), vec![])]);
    assert!(f.config.save(&f.api.paths).is_err());
}
