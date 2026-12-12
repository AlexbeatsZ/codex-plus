// Real native client, synthetic catalog and loopback upstream only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { exposeNativeTraces } from "./native-fixture-traces.mjs";

const [binary, base, route] = process.argv.slice(2);
const source = process.env.CODEX_PLUS_NATIVE_CATALOG || path.join(os.homedir(), ".codex/models_cache.json");
const template = { ...JSON.parse(fs.readFileSync(source)).models[0], context_window: 272000, tool_mode: "code_mode_only", use_responses_lite: false, comp_hash: "metadata-fixture" };
fs.mkdirSync(path.join(os.tmpdir(), ".agents"), { recursive: true });
for (const mode of ["recognized-272k", "unknown", "unversioned-exec"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), ".agents/codex-plus-native-metadata-"));
  const known = { ...template, slug: "gpt-test" };
  const clientModel = { ...template, slug: route, visibility: "hide" };
  if (mode === "unversioned-exec") delete clientModel.comp_hash;
  const catalog = path.join(home, "catalog.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: mode === "unknown" ? [known] : [known, clientModel] }));
  fs.writeFileSync(path.join(home, "config.toml"), `web_search="disabled"
[features]
plugins=false
apps=false
[model_providers.fixture]
name="model metadata fixture"
base_url=${JSON.stringify(base)}
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
request_max_retries=0
stream_max_retries=0
`);
  const closeTraces = exposeNativeTraces(home, [known]);
  const app = spawn(binary, ["app-server", "--listen", "stdio://", "-c", `model_catalog_json=${JSON.stringify(catalog)}`], {
    cwd: home, env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const lines = createInterface({ input: app.stdout });
  const pending = new Map();
  let sequence = 0, stderr = "", resolveCompletion;
  const completed = new Promise(resolve => { resolveCompletion = resolve; });
  app.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-3000); });
  lines.on("line", line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    const call = pending.get(message.id);
    if (call) { clearTimeout(call.timer); pending.delete(message.id); message.error ? call.reject(Error(JSON.stringify(message.error))) : call.resolve(message.result); }
    if (message.method === "turn/completed") resolveCompletion(message.params.turn);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => reject(Error(`Timeout ${method}: ${stderr}`)), 15000);
    pending.set(id, { resolve, reject, timer });
    app.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  let completionTimer;
  try {
    await rpc("initialize", { clientInfo: { name: "model_metadata_fixture", version: "1" }, capabilities: { experimentalApi: true } });
    app.stdin.write('{"method":"initialized"}\n');
    const list = await rpc("model/list", { includeHidden: true, limit: 100 });
    const hidden = list.data.find(model => model.model === route);
    if (mode === "unknown") assert.equal(hidden, undefined);
    else assert.equal(hidden?.hidden, true);
    const { thread } = await rpc("thread/start", { cwd: home, model: known.slug, modelProvider: "fixture", approvalPolicy: "never", sandbox: "read-only" });
    await rpc("turn/start", { threadId: thread.id, model: route, input: [{ type: "text", text: "Reply OK." }] });
    const turn = await Promise.race([completed, new Promise((_, reject) => { completionTimer = setTimeout(() => reject(Error(`Turn timeout: ${stderr}`)), 15000); })]);
    assert.equal(turn.status, mode === "recognized-272k" ? "completed" : "failed", JSON.stringify(turn.error));
    if (mode !== "recognized-272k") assert.match(turn.error?.message || "", /请求未发送/);
    console.log(JSON.stringify({ mode, passed: true }));
  } finally {
    clearTimeout(completionTimer);
    for (const call of pending.values()) clearTimeout(call.timer);
    lines.close();
    if (app.exitCode === null && app.signalCode === null) { const exited = once(app, "exit"); app.kill(); await exited; }
    closeTraces();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
