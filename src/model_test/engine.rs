use super::*;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;

pub struct Engine(pub tempfile::TempDir);

impl Engine {
    pub fn new() -> anyhow::Result<Self> {
        #[cfg(unix)]
        let root = PathBuf::from("/tmp/.agents");
        #[cfg(windows)]
        let root = std::env::temp_dir().join(".agents");
        std::fs::create_dir_all(&root)?;
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let tmp = builder.prefix("codex-plus-test-").tempdir_in(root)?;
        std::fs::create_dir(tmp.path().join("dubias"))?;
        macro_rules! embed{
            ($($name:literal),*)=>{$(std::fs::write(tmp.path().join($name),include_bytes!($name))?;)*}
        }
        embed!(
            "score.mjs",
            "dubias/package.json",
            "dubias/LICENSE",
            "dubias/challenges.js",
            "dubias/bank.json",
            "dubias/fpd-gbqws3kn.js",
            "dubias/fpd-r7exp63t.js",
            "dubias/fpd-v7qh6e8w.js",
            "dubias/shared_detector.bin.gz"
        );
        Ok(Self(tmp))
    }
    pub async fn run(&self, input: Value) -> anyhow::Result<Value> {
        let mut node = PathBuf::from("node");
        if cfg!(target_os = "macos") {
            for file in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
                if Path::new(file).is_file() {
                    node = file.into();
                    break;
                }
            }
        }
        let mut command = crate::runtime::background_command(node);
        command.env_clear();
        for key in ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .current_dir(self.0.path())
            .arg("score.mjs")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        tokio::time::timeout(Duration::from_secs(90), async move {
            let mut child = tokio::process::Command::from(command)
                .kill_on_drop(true)
                .spawn()
                .context("无法启动 Node.js，未运行 Dubias")?;
            let mut stdin = child.stdin.take().unwrap();
            let data = serde_json::to_vec(&input)?;
            let (write, output) = tokio::join!(
                async move { stdin.write_all(&data).await },
                child.wait_with_output()
            );
            let output = output?;
            anyhow::ensure!(
                output.status.success(),
                "Dubias 运行失败，请检查 Node.js 版本和内置档案"
            );
            write?;
            Ok(serde_json::from_slice(&output.stdout)?)
        })
        .await
        .context("Dubias 离线计算超时")?
    }
    pub async fn score(&self, result: &mut Value) -> anyhow::Result<()> {
        let questions = result["questions"]
            .as_array()
            .context("旧记录缺少完整探针，无法重算")?;
        let count = questions.len() * 3;
        let answers = result["results"]
            .as_array()
            .context("缺少历史结果")?
            .iter()
            .map(|target| {
                (0..count)
                    .map(|i| target["probes"][i]["text"].as_str().unwrap_or(""))
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        let scores = self
            .run(json!({"questions":questions,"answers":answers}))
            .await?;
        let scores = scores.as_array().context("Dubias 排名无效")?;
        let targets = result["results"].as_array_mut().unwrap();
        anyhow::ensure!(targets.len() == scores.len(), "评分数量不匹配");
        for (target, score) in targets.iter_mut().zip(scores) {
            let mut fp = score.clone();
            fp["expectedModelMatch"] = if score["model"].is_string() {
                json!(score["model"] == target["modelId"])
            } else {
                Value::Null
            };
            let mut ok = 0;
            let probes = target["probes"].as_array_mut().context("缺少探针记录")?;
            for (i, p) in probes.iter_mut().enumerate() {
                let stats = &score["rounds"][i / 3]["probes"][i % 3];
                if stats["valid"] == true {
                    ok += 1
                }
                if p["status"] == "ok" && stats["valid"] != true {
                    p["status"] = json!("invalid");
                    p["message"] = json!("有效数字不足");
                }
                p.as_object_mut()
                    .context("无效的探针记录")?
                    .extend(stats.as_object().context("缺少探针统计")?.clone());
            }
            target["successfulProbes"] = json!(ok);
            if target["status"] != "skipped" && target["status"] != "failed" {
                target["status"] = json!(if ok == count && fp["status"] == "RANKED" {
                    "ok"
                } else {
                    "partial"
                });
            }
            target["dubiasFingerprint"] = fp;
        }
        Ok(())
    }
}
