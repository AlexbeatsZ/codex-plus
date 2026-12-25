use super::*;

#[test]
fn validate_unique_selected_targets_and_budget() {
    let t = json!({"kind":"account","recordId":"a".repeat(64),"modelId":"gpt-6.3-astra"});
    assert!(Plan::parse(&json!({"targets":[]})).is_err());
    assert!(Plan::parse(&json!({"targets":[t,t]})).is_err());
    assert!(Plan::parse(&json!({"targets":[t],"rounds":11})).is_err());
    assert!(Plan::parse(&json!({"targets":[t],"effort":"auto"})).is_err());
    let plan = Plan::parse(&json!({"targets":[t]})).unwrap();
    assert_eq!(plan.effort, "high");
    assert_eq!(plan.rounds, 1);
}

#[test]
fn accept_completed_text_once_and_reject_tools() {
    let text = "data: {\"type\":\"response.output_text.done\",\"text\":\"123\"}\n";
    let end = "data: {\"type\":\"response.completed\",\"response\":{\"model\":\"reported\",\"output_text\":\"123\"}}\n";
    assert_eq!(
        parse_stream(format!("{text}{end}").as_bytes()).unwrap(),
        ("123".into(), Some("reported".into()))
    );
    assert!(parse_stream(text.as_bytes()).is_err());
    let tool =
        "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\"}}\n";
    assert!(parse_stream(format!("{tool}{end}").as_bytes()).is_err());
}

#[tokio::test]
async fn original_detector_rejects_incomplete_samples() -> anyhow::Result<()> {
    let e = Engine::new()?;
    let bank: Value = serde_json::from_str(include_str!("dubias/bank.json"))?;
    assert!(
        bank["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == "gpt-6.3-astra")
    );
    let questions = e.run(json!({"generate":2})).await?;
    for q in questions.as_array().unwrap() {
        assert_eq!(q.as_array().unwrap().len(), 3);
        assert_ne!(q[0]["prompt"], q[1]["prompt"]);
    }
    let scores = e
        .run(json!({"questions":questions,"answers":[["1,2,3"]]}))
        .await?;
    assert_eq!(scores[0]["status"], "NO_MAJORITY");
    assert_eq!(scores[0]["rounds"][0]["status"], "INSUFFICIENT");
    assert!(scores[0]["model"].is_null());
    let sorted = (1..=332)
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let rejected = e
        .run(json!({"questions":[questions[0]],"answers":[[sorted, sorted, sorted]]}))
        .await?;
    assert_eq!(rejected[0]["status"], "NOT_MODEL");
    assert!(rejected[0]["model"].is_null());

    // A single valid model-like sample (1/3) or two samples (2/3) must still produce a PARTIAL ranking.
    let model_like = (0..320)
        .map(|i| (((i * 97 + 13) % 355) + 1).to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let one = e
        .run(json!({"questions":[questions[0]],"answers":[[model_like, "", ""]]}))
        .await?;
    assert_eq!(one[0]["status"], "PARTIAL", "{one}");
    assert!(one[0]["model"].is_string());
    assert_eq!(one[0]["partial"], true);
    assert_eq!(one[0]["rounds"][0]["status"], "PARTIAL");
    assert_eq!(one[0]["rounds"][0]["usedProbes"], 1);
    assert_eq!(
        one[0]["rounds"][0]["candidates"].as_array().unwrap().len(),
        5
    );
    assert!(one[0]["rounds"][0]["candidates"][0]["probability"].is_null());
    assert!(one[0]["rounds"][0]["candidates"][0]["score"].is_number());
    Ok(())
}

// Optional private fixture stays outside the repository. No network requests.
#[tokio::test]
#[ignore = "requires CODEX_PLUS_DUBIAS_FIXTURE"]
async fn replay_reference_answers() -> anyhow::Result<()> {
    let data: Value =
        serde_json::from_slice(&std::fs::read(std::env::var("CODEX_PLUS_DUBIAS_FIXTURE")?)?)?;
    let rows = data["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["eligible"] == true)
        .collect::<Vec<_>>();
    assert!(!rows.is_empty());
    let targets=rows.iter().map(|a|json!({"status":"ok","modelId":"gpt-6.3-astra","probes":a["answers"].as_array().unwrap().iter().map(|p|json!({"text":p["text"],"status":"ok"})).collect::<Vec<_>>()})).collect::<Vec<_>>();
    let mut result = json!({"questions":[data["questions"]],"results":targets});
    Engine::new()?.score(&mut result).await?;
    for (i, a) in rows.iter().enumerate() {
        let r = &result["results"][i];
        assert_eq!(r["successfulProbes"], 3);
        let round = &r["dubiasFingerprint"]["rounds"][0];
        for j in 0..5 {
            let actual = &round["candidates"][j];
            let expected = &a["full"]["results"][j];
            assert_eq!(actual["model"], expected["model"]);
            assert!(
                (actual["probability"].as_f64().unwrap()
                    - expected["probability"].as_f64().unwrap())
                .abs()
                    < 1e-8
            );
        }
        for j in 0..3 {
            assert_eq!(round["dropOne"][j], a["dropOne"][j]["top"]);
        }
    }
    // A split decision must stay unresolved. Only a strict majority wins.
    let first = rows[0];
    let other = rows
        .iter()
        .find(|r| r["full"]["results"][0]["model"] != first["full"]["results"][0]["model"])
        .unwrap();
    let seq = |row: &Value| {
        row["answers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["text"].clone())
            .collect::<Vec<_>>()
    };
    let mut answers = seq(first);
    answers.extend(seq(other));
    let q = &data["questions"];
    let engine = Engine::new()?;
    let split = engine
        .run(json!({"questions":[q,q],"answers":[answers]}))
        .await?;
    assert_eq!(split[0]["status"], "NO_MAJORITY");
    assert!(split[0]["model"].is_null());
    answers.extend(seq(first));
    let majority = engine
        .run(json!({"questions":[q,q,q],"answers":[answers]}))
        .await?;
    assert_eq!(majority[0]["model"], first["full"]["results"][0]["model"]);
    assert_eq!(majority[0]["hits"], 2);
    assert_eq!(majority[0]["stable"], false);
    println!("Verified {} accounts with 3 probes each", rows.len());
    Ok(())
}

#[tokio::test]
#[ignore = "requires desktop CLI and CODEX_PLUS_TEST_CATALOG"]
async fn isolated_cli_loopback() -> anyhow::Result<()> {
    let catalog: Value =
        serde_json::from_slice(&std::fs::read(std::env::var("CODEX_PLUS_TEST_CATALOG")?)?)?;
    let template = catalog["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["slug"] == "gpt-6.3-astra")
        .unwrap();
    let e = Engine::new()?;
    let questions = e.run(json!({"generate":1})).await?;
    for effort in ["high", "low"] {
        let body = cli::build(
            e.0.path(),
            &cli::executable()?,
            template,
            questions[0][0]["prompt"].as_str().unwrap(),
            effort,
        )
        .await?;
        assert_eq!(body["store"], false);
        assert_eq!(body["reasoning"]["effort"], effort);
    }
    Ok(())
}

#[tokio::test]
async fn job_survives_disconnect_and_history_rescores_without_sending() -> anyhow::Result<()> {
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };
    let temp = Engine::new()?;
    let paths = crate::accounts::AccountPaths {
        codex_home: temp.0.path().join("home"),
        state_dir: temp.0.path().join("state"),
        usage_endpoint: "http://127.0.0.1:1/usage".into(),
    };
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/responses"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "model":"reported","status":"completed","output_text":"1 2 3"
        })))
        .expect(3)
        .mount(&server)
        .await;
    let (id, _) = ProviderStore::save_provider(
        &paths,
        serde_json::from_value(json!({
            "name":"local test","baseUrl":format!("{}/v1",server.uri()),"apiKey":"test",
            "protocol":"responses","models":[{"modelId":"test","visible":true}]
        }))?,
    )?;
    let service = BridgeService::new(paths.clone());
    let payload = json!({"targets":[{"kind":"api","providerId":id,"modelId":"test"}]});
    let job = service.model_test_start(payload.clone()).await?;
    assert!(service.model_test_start(payload).await.is_err());
    let watcher = service.clone();
    drop(service);
    let finished = tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            let value = watcher.model_test_status(job.clone()).unwrap();
            if value["state"] != "running" {
                break value;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await?;
    let target = &finished["result"]["results"][0];
    assert_eq!(target["probes"][0]["reportedModel"], "reported", "{target}");
    assert_eq!(target["probes"][0]["status"], "invalid");
    assert_eq!(target["dubiasFingerprint"]["status"], "INSUFFICIENT");
    assert_eq!(finished["done"], 3);
    let restored = BridgeService::new(paths);
    let history = restored.model_test_history()?;
    assert_eq!(history["history"][0]["canRescore"], true);
    assert!(history["history"][0].get("result").is_none());
    let rescored = restored.model_test_rescore(job.clone()).await?;
    assert_eq!(rescored["result"], finished["result"]);
    assert_eq!(restored.model_test_detail(job)?, finished);
    server.verify().await;
    Ok(())
}
