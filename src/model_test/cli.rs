// The isolated CLI builds its normal first-turn request. This one-shot sink has
// no credentials or upstream access. Only the validated request goes to the
// selected seat, and no model output ever goes back to a tool-capable process.
use super::*;
use axum::{Json, Router, http::StatusCode, routing::post};
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, net::TcpListener, sync::oneshot};

pub fn executable() -> anyhow::Result<PathBuf> {
    if let Some(path) = std::env::var_os("CODEX_PLUS_CODEX_CLI_PATH") {
        let p = PathBuf::from(path);
        anyhow::ensure!(p.is_absolute() && p.is_file(), "Codex CLI 路径无效");
        return Ok(p);
    }
    #[cfg(target_os = "macos")]
    for path in [
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex",
        "/Applications/Codex.app/Contents/Resources/codex",
    ] {
        if Path::new(path).is_file() {
            return Ok(path.into());
        }
    }
    #[cfg(windows)]
    {
        let mut sys = sysinfo::System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        for exe in sys.processes().values().filter_map(|p| p.exe()) {
            let s = exe.to_string_lossy().to_ascii_lowercase();
            if !s.contains(r"\windowsapps\openai.codex_") {
                continue;
            }
            if s.ends_with(r"\codex.exe") && s.contains(r"\resources\") {
                return Ok(exe.into());
            }
            if s.ends_with(r"\chatgpt.exe")
                && let Some(dir) = exe.parent()
            {
                for file in [r"resources\codex.exe", r"resources\codex-cli\bin\codex.exe"] {
                    let path = dir.join(file);
                    if path.is_file() {
                        return Ok(path);
                    }
                }
            }
        }
    }
    anyhow::bail!("找不到桌面端配套的 Codex CLI，未发送探针")
}

pub async fn build(
    root: &Path,
    exe: &Path,
    template: &Value,
    prompt: &str,
    effort: &str,
) -> anyhow::Result<Value> {
    let model = template["slug"].as_str().context("模型目录缺少 ID")?;
    let temp = tempfile::tempdir_in(root)?;
    let home = temp.path().join("home");
    let work = temp.path().join("work");
    std::fs::create_dir(&home)?;
    std::fs::create_dir(&work)?;
    let catalog = home.join("catalog.json");
    let mut item = template.clone();
    item["use_responses_lite"] = json!(false);
    crate::store::save(&catalog, &json!({"models":[item]}))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let key = uuid::Uuid::new_v4();
    let url = format!("http://{}/{key}", listener.local_addr()?);
    let config = toml::to_string(&json!({
        "model_provider":"trial","model_catalog_json":catalog,
        "model_providers":{"trial":{"name":"Trial","base_url":url,"wire_api":"responses",
            "request_max_retries":0,"stream_max_retries":0}}
    }))?;
    std::fs::write(home.join("config.toml"), config)?;
    let (send, receive) = oneshot::channel();
    let slot = Arc::new(Mutex::new(Some(send)));
    let app = Router::new().route(
        &format!("/{key}/responses"),
        post(move |Json(body): Json<Value>| {
            let slot = slot.clone();
            async move {
                if let Some(tx) = slot.lock().unwrap().take() {
                    let _ = tx.send(body);
                }
                StatusCode::BAD_REQUEST
            }
        }),
    );
    let mut command = crate::runtime::background_command(exe);
    command
        .env_clear()
        .current_dir(&work)
        .env("CODEX_HOME", &home);
    for k in [
        "HOME",
        "USER",
        "PATH",
        "LANG",
        "TMPDIR",
        "SystemRoot",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TEMP",
        "TMP",
        "PATHEXT",
        "COMSPEC",
    ] {
        if let Some(v) = std::env::var_os(k) {
            command.env(k, v);
        }
    }
    command
        .args([
            "exec",
            "--ephemeral",
            "--no-subagents",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--json",
            "--color",
            "never",
            "-m",
            model,
            "-c",
            &format!("model_reasoning_effort=\"{effort}\""),
            "-c",
            "web_search=\"disabled\"",
            "-c",
            "project_doc_max_bytes=0",
            "-c",
            "features.memories=false",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut cli = tokio::process::Command::from(command)
        .kill_on_drop(true)
        .spawn()
        .context("无法启动 Codex CLI")?;
    cli.stdin
        .take()
        .unwrap()
        .write_all(prompt.as_bytes())
        .await?;
    let mut body = tokio::select! {
        biased;
        result=receive=>result.context("CLI 请求未完成")?,
        _=axum::serve(listener,app)=>anyhow::bail!("本地测试端口已关闭"),
        _=cli.wait()=>anyhow::bail!("Codex CLI 未生成请求，请检查模型目录和 CLI 版本"),
        _=tokio::time::sleep(Duration::from_secs(25))=>anyhow::bail!("构建 CLI 请求超时"),
    };
    let _ = cli.kill().await;
    let messages = body["input"].as_array().context("CLI 请求缺少输入")?;
    let contains = |role: &str, expected: Option<&str>| {
        messages.iter().any(|m| {
            m["role"] == role
                && m["content"].as_array().is_some_and(|items| {
                    items.iter().any(|v| {
                        v["text"]
                            .as_str()
                            .is_some_and(|s| !s.is_empty() && expected.is_none_or(|p| p == s))
                    })
                })
        })
    };
    anyhow::ensure!(
        body["model"] == model
            && body["stream"] == true
            && body["reasoning"]["effort"] == effort
            && contains("user", Some(prompt))
            && (contains("developer", None)
                || body["instructions"].as_str().is_some_and(|s| !s.is_empty()))
            && body["conversation"].is_null()
            && body["previous_response_id"].is_null(),
        "CLI 构建的模型、推理强度或上下文不匹配，已停止发送"
    );
    if body["instructions"].is_null() {
        body["instructions"] = json!("");
    }
    body["store"] = json!(false);
    Ok(body)
}
