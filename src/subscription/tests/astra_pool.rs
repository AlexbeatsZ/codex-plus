use super::*;
use crate::subscription::astra::MODEL;
use config::{AccountTemporary, PoolSlot};

async fn pool() -> Fixture {
    let mut f = fixture().await;
    f.config.models[0].model_id = MODEL.into();
    f.config.model_accounts.insert(MODEL.into(), f.ids.clone());
    f.config.save(&f.router.paths).unwrap();
    f
}

fn turn(thread: &str, turn: &str) -> Value {
    let mut body = request();
    body["model"] = json!(route_id(MODEL));
    body["client_metadata"] = json!({"thread_id":thread, "turn_id":turn});
    body
}

fn report(kind: &str, p: Value) -> String {
    event(json!({"type":kind,"response":{"top_p":p,"id":"first"}}))
}

async fn collect(response: Response<Body>) -> String {
    String::from_utf8(
        axum::body::to_bytes(response.into_body(), 16384)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap()
}

const THREAD: &str = "11111111-2222-3333-4444-555555555555";
const TURN: &str = "22222222-2222-3333-4444-555555555555";

#[tokio::test]
async fn early_mismatch_discards_even_coalesced_output_and_rebinds() {
    let mut f = pool().await;
    let a = f.ids[0].clone();
    f.config.pool_slots = vec![
        PoolSlot::Account {
            record_id: a.clone(),
        },
        PoolSlot::Group {
            id: "auto".into(),
            name: "test".into(),
            members: vec![f.ids[1].clone()],
        },
    ];
    f.config.sync_from_slots();
    f.config.account_temporary.insert(
        a.clone(),
        AccountTemporary {
            duration_minutes: Some(20),
            auto_join: true,
            ..Default::default()
        },
    );
    f.config.account_priority_exit.insert(
        a.clone(),
        AccountTemporary {
            duration_minutes: Some(30),
            ..Default::default()
        },
    );
    f.config.account_reserves.insert(
        a.clone(),
        config::AccountReserve {
            short_term_percent: Some(10),
            ..Default::default()
        },
    );
    f.config.save(&f.router.paths).unwrap();
    f.router
        .bind_session(Some(&format!("thread-id:{THREAD}")), &a);
    mount(
        &f,
        "a",
        200,
        report("response.created", json!(0.98))
            + &event(json!({"type":"response.output_text.delta","delta":"discard"}))
            + &report("response.completed", json!(1.0)),
    )
    .await;
    mount(&f, "b", 200, success()).await;
    let r = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(r.headers()["x-codex-plus-account-record"], f.ids[1]);
    assert_eq!(collect(r).await, success());
    assert_eq!(f.router.account_for_thread(THREAD), Some(f.ids[1].clone()));
    assert!(f.router.astra_warnings_for_thread(THREAD).is_empty());
    let saved = SubscriptionApi::new(f.router.paths.clone())
        .scheduled_config()
        .unwrap();
    assert_eq!(saved.account_order, f.ids[1..]);
    assert!(
        saved.account_priority.is_empty()
            && saved.account_temporary.is_empty()
            && saved.account_priority_exit.is_empty()
    );
    assert_eq!(saved.pool_slots, f.config.pool_slots[1..]);
    assert_eq!(saved.account_reserves, f.config.account_reserves);
    assert_eq!(saved.model_accounts, f.config.model_accounts);
    assert_eq!(
        AccountVault::new(f.router.paths.clone())
            .list_accounts()
            .unwrap()
            .len(),
        2
    );
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].body, requests[1].body);
    assert!(
        requests[0]
            .body_json::<Value>()
            .unwrap()
            .get("top_p")
            .is_none()
    );
}

#[tokio::test]
async fn tool_output_prevents_replay_and_warning_is_scoped_to_one_turn() {
    let f = pool().await;
    let wire = report("response.created", json!(1.0))
        + &event(
            json!({"type":"response.output_item.added","item":{"type":"function_call","name":"example"}}),
        )
        + &report("response.in_progress", json!(0.77))
        + &report("response.completed", json!(1));
    mount(&f, "a", 200, wire.clone()).await;
    mount(&f, "b", 200, success()).await;
    let r = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(collect(r).await, wire);
    assert_eq!(upstream_requests(&f).await.len(), 1);
    let reopened = SubscriptionApi::new(f.router.paths.clone());
    assert_eq!(
        reopened.astra_warnings_for_thread(THREAD),
        HashMap::from([(TURN.into(), 0.77)])
    );
    assert!(reopened.astra_warnings_for_thread(TURN).is_empty());
    assert_eq!(
        reopened.scheduled_config().unwrap().account_order,
        f.ids[1..]
    );
    let r = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(collect(r).await, success());
    assert_eq!(upstream_requests(&f).await.len(), 2);
}

#[tokio::test]
async fn no_eligible_replacement_never_uses_unassigned_seat() {
    let mut f = pool().await;
    f.config
        .model_accounts
        .insert(MODEL.into(), vec![f.ids[0].clone()]);
    f.config.save(&f.router.paths).unwrap();
    mount(&f, "a", 200, report("response.in_progress", json!(0))).await;
    let r = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(collect(r).await.contains("pool_astra_top_p"));
    assert_eq!(upstream_requests(&f).await.len(), 1);
    assert_eq!(
        f.router.scheduled_config().unwrap().account_order,
        f.ids[1..]
    );
}

#[tokio::test]
async fn ignores_other_models_and_missing_or_invalid_reports() {
    let f = fixture().await;
    mount(
        &f,
        "a",
        200,
        report("response.created", json!(0.98)) + &success(),
    )
    .await;
    assert_eq!(send(&f).await.0, StatusCode::OK);
    assert_eq!(f.router.scheduled_config().unwrap().account_order, f.ids);
    let f = pool().await;
    let mut wire = String::new();
    for p in [
        Value::Null,
        json!(1),
        json!("0.98"),
        json!(false),
        json!(-1),
        json!(1.1),
    ] {
        wire.push_str(&report("response.in_progress", p));
    }
    wire.push_str(&success());
    mount(&f, "a", 200, wire.clone()).await;
    let r = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(collect(r).await, wire);
    assert_eq!(upstream_requests(&f).await.len(), 1);
    assert_eq!(f.router.scheduled_config().unwrap().account_order, f.ids);
}

#[tokio::test]
async fn shale_bridge_skips_bad_group_member_without_a_probe() {
    let mut f = pool().await;
    f.config.pool_slots = f.config.effective_slots();
    f.config.save(&f.router.paths).unwrap();
    let paths = &f.router.paths;
    AccountVault::new(paths.clone())
        .rename_account(&f.ids[1], Some("fallback"))
        .unwrap();
    crate::native_gateway::archive_official(
        paths,
        &json!({"models":[{"slug":MODEL,"context_window":8192,"tool_mode":"direct"}]}),
    )
    .unwrap();
    mount(&f, "a", 200, report("response.created", json!(0.96))).await;
    mount(&f, "b", 200, success()).await;
    let mut broker = crate::broker::start(
        0,
        crate::integrations::ApiIntegrations::with_subscription(paths.clone(), f.router.clone()),
    )
    .await
    .unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(paths.state_dir.join("shale-endpoint.json")).unwrap())
            .unwrap();
    let r=reqwest::Client::builder().no_proxy().build().unwrap()
        .post(format!("http://127.0.0.1:{}/shale/v1/responses",broker.port()))
        .bearer_auth(manifest["secret"].as_str().unwrap())
        .json(&json!({"page":"a".repeat(64),"model":route_id(MODEL),"instructions":"study","input":[{"role":"user","content":"next"}]}))
        .send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert!(
        r.headers()["x-shale-account"]
            .to_str()
            .unwrap()
            .ends_with(".ZmFsbGJhY2s")
    );
    assert!(!r.headers().contains_key("x-codex-plus-account-record"));
    assert_eq!(r.text().await.unwrap(), success());
    let requests = upstream_requests(&f).await;
    assert_eq!(requests.len(), 2);
    assert!(requests.iter().all(|r| r.url.path() == "/responses"));
    let saved = f.router.scheduled_config().unwrap();
    assert_eq!(saved.account_order, f.ids[1..]);
    assert_eq!(
        saved.effective_slots(),
        vec![PoolSlot::Group {
            id: "auto".into(),
            name: "自动分配组".into(),
            members: vec![f.ids[1].clone()]
        }]
    );
    broker.shutdown().await;
}

#[tokio::test]
async fn all_mismatches_terminate_and_never_reselect_a_removed_seat() {
    let f = pool().await;
    mount(&f, "a", 200, report("response.created", json!(0.999))).await;
    mount(
        &f,
        "b",
        200,
        report("response.completed", json!(0.1))
            .trim_end()
            .to_owned(),
    )
    .await;
    let r = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(collect(r).await.contains("pool_astra_top_p"));
    assert!(
        f.router
            .scheduled_config()
            .unwrap()
            .account_order
            .is_empty()
    );
    let _ = f
        .router
        .responses(HeaderMap::new(), turn(THREAD, TURN), false)
        .await;
    assert_eq!(upstream_requests(&f).await.len(), 2);
}
