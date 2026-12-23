import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const coreScript = await readFile(new URL("../assets/core.js", import.meta.url), "utf8");
const script = await readFile(new URL("../assets/renderer.js", import.meta.url), "utf8");
const apiScript = await readFile(new URL("../assets/api-providers.js", import.meta.url), "utf8");
const routingScript = await readFile(new URL("../assets/model-routing.js", import.meta.url), "utf8");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function flush(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function setup(invoke) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div role="menu" id="edit-menu"><button role="menuitem" class="native">撤销</button><button role="menuitem" class="native">设置 Ctrl+,</button></div><div role="menu" id="profile-menu"><button role="menuitem" class="native">设置</button><button role="menuitem" class="native">退出登录</button></div></body></html>`, {
    runScripts: "dangerously",
    url: "app://-/index.html",
  });
  dom.window.Response = class { async json() { return {}; } };
  dom.window.codexPlusInvoke = invoke;
  dom.window.electronBridge = { sendMessageFromView: (message) => message };
  dom.window.eval(coreScript);
  dom.window.eval(script);
  dom.window.eval(coreScript);
  dom.window.eval(apiScript);
  dom.window.eval(coreScript);
  dom.window.eval(routingScript);
  return dom;
}

test("legacy task migration stays in API settings and submits only the selected task and model", async () => {
  const dom = setup(async () => ({ status: "ok", providers: [], models: [] }));
  try {
    await flush();
    const submitted = [];
    dom.window.__codexPlusModelRouting = {
      loadCatalog: async () => {},
      legacyThreads: async () => [{ id: "legacy-one", title: "Old <task>" }, { id: "legacy-two", title: "Second task" }],
      state: { catalog: [{ routeId: "cp-selected", nativeProviderId: "openai", providerName: "API A", displayName: "Model" }] },
      migrateLegacyThread: async (...args) => { submitted.push(args); return { threadId: "child" }; },
    };
    dom.window.__codexPlusApi.open(); await flush();
    dom.window.document.querySelector("[data-api-mobile]").click(); await flush();
    assert.equal(dom.window.document.querySelector("[data-mobile-thread] option").textContent, "Old <task>");
    assert.equal(dom.window.document.querySelector("[data-api-body] task"), null);
    dom.window.document.querySelector("[data-mobile-thread]").value = "legacy-two";
    assert.equal(submitted.length, 0);
    dom.window.document.querySelector("[data-mobile-create]").click(); await flush();
    assert.deepEqual(submitted, [["legacy-two", "cp-selected"]]);
    assert.equal(dom.window.document.querySelector("#codex-plus-api-modal"), null);
  } finally { dom.window.close(); }
});

test("inserts Cable API item above one UsersRound account item", async () => {
  const dom = setup(async () => ({ status: "ok", accounts: [] }));
  await flush();
  const menu = dom.window.document.getElementById("profile-menu");
  const labels = [...menu.children].map((node) => node.textContent.trim());
  assert.deepEqual(labels, ["设置", "API 接入", "模型测试", "切换账户", "退出登录"]);
  const apiItem = menu.querySelector("[data-codex-plus-api-item]");
  const modelTestItem = menu.querySelector("[data-codex-plus-model-test-item]");
  assert.equal(modelTestItem.previousElementSibling, apiItem);
  assert.equal(apiItem.querySelector("svg")?.querySelectorAll("path").length, 2);
  assert.equal(apiItem.querySelector("svg")?.querySelectorAll("line").length, 1);
  assert.equal(apiItem.querySelector("svg")?.getAttribute("width"), "16");
  assert.equal(apiItem.querySelector("svg")?.getAttribute("height"), "16");
  const item = menu.querySelector("[data-codex-plus-account-item]");
  assert.equal(item.querySelector("svg")?.getAttribute("viewBox"), "0 0 24 24");
  assert.equal(item.querySelector("svg")?.getAttribute("width"), "16");
  assert.equal(item.querySelector("svg")?.getAttribute("height"), "16");
  assert.equal(item.querySelector(".cp-menu-row")?.textContent, "切换账户");
  assert.match(dom.window.document.getElementById("codex-plus-account-style").textContent, /--cp-accent:#339cff/);
  assert.match(dom.window.document.getElementById("codex-plus-account-style").textContent, /\.cp-account-list \{ overflow:hidden; border:1px solid var\(--cp-border\)/);
  assert.match(dom.window.document.getElementById("codex-plus-api-style").textContent, /--cp-accent:#339cff/);
  dom.window.__codexPlusAccounts.install();
  await flush();
  assert.equal(menu.querySelectorAll("[data-codex-plus-account-item]").length, 1);
});

test("does not inject account or API items into the application Edit menu", async () => {
  const dom = setup(async () => ({ status: "ok", accounts: [] }));
  await flush();
  const editMenu = dom.window.document.getElementById("edit-menu");
  assert.equal(editMenu.querySelector("[data-codex-plus-account-item]"), null);
  assert.equal(editMenu.querySelector("[data-codex-plus-api-item]"), null);
  assert.equal(editMenu.querySelector("[data-codex-plus-model-test-item]"), null);
  assert.deepEqual([...editMenu.children].map((node) => node.textContent.trim()), ["撤销", "设置 Ctrl+,"]);
});

test("model test menu opens a selectable API model fingerprint panel", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/api-providers/list") {
      return { status: "ok", providers: [{ id: "api-a", kind: "external", name: "测试 API", models: [{ modelId: "model-a", displayName: "模型 A", visible: true }, { modelId: "model-b", displayName: "模型 B", visible: true }] }] };
    }
    if (path === "/api-providers/subscription/get") return { status: "ok", config: { models: [] }, accounts: [] };
    if (path === "/accounts/list") return { status: "ok", accounts: [] };
    if (path === "/model-test/start") return {jobId:"job-1"};
    if (path === "/model-test/status") return {state:"completed", result:{results:[{ status:"ok", label:"测试 API · 模型 A", modelId:"model-a", successfulProbes:3, probes:[] }]}};
    return { status: "ok" };
  });
  try {
    await flush();
    dom.window.document.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    assert.equal(dom.window.document.querySelector("#codex-plus-model-test-modal h2").textContent, "模型测试");
    dom.window.document.querySelector("[data-test-select-sources]").click();
    const models = dom.window.document.querySelectorAll("[data-test-model]");
    assert.equal(models.length, 2);
    assert.match(dom.window.document.getElementById("codex-plus-api-style").textContent, /cp-model-test-model input\[type="checkbox"\].*appearance:auto!important/);
    dom.window.document.querySelector("[data-test-select-all]").click();
    await flush();
    dom.window.document.querySelector("[data-test-run]").click();
    await flush(6);
    const run = calls.find((call) => call.path === "/model-test/start");
    assert.equal(run.payload.targets.length, 2);
    assert.deepEqual([...run.payload.targets.map((target) => target.modelId)], ["model-a", "model-b"]);
    assert.equal(dom.window.document.querySelectorAll(".cp-model-test-result").length, 1);
  } finally { dom.window.close(); }
});

test("model test panel can select a saved account and its subscription model", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/api-providers/list") return { status: "ok", providers: [] };
    if (path === "/api-providers/subscription/get") return { status: "ok", config: { models: [{ modelId: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", visible: true }] }, accounts: [] };
    if (path === "/accounts/list") return { status: "ok", accounts: [
      { recordId: "a".repeat(64), alias: "主号", name: "Alex", email: "saved@example.com" },
      { recordId: "b".repeat(64), name: "Sam", email: "sam@example.com" },
      { recordId: "c".repeat(64), alias: "备用", email: "backup@example.com" },
      { recordId: "d".repeat(64), name: "Unknown@example.com", email: "unknown@example.com" },
    ] };
    if (path === "/model-test/start") return { status: "ok", results: [] };
    return { status: "ok" };
  });
  try {
    await flush();
    dom.window.document.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    const panel = dom.window.document.querySelector("#codex-plus-model-test-modal");
    assert.deepEqual([...panel.querySelectorAll(".cp-model-test-source .cp-model-test-model-name")].map(n => n.textContent),
      ["主号 (Alex)", "Sam", "备用", "未命名账户"]);
    assert.doesNotMatch(panel.innerHTML, /@example/);
    panel.querySelector("[data-test-select-sources]").click();
    const row = panel.querySelector("[data-test-model]").parentElement;
    assert.equal(row.querySelector(".cp-model-test-model-name").textContent, "GPT-6.3 Astra");
    assert.equal(row.querySelector(".cp-model-test-model-id").textContent, "gpt-6.3-astra");
    dom.window.document.querySelector("[data-test-select-all]").click();
    dom.window.document.querySelector("[data-test-run]").click();
    await flush(6);
    const run = calls.find((call) => call.path === "/model-test/start");
    assert.equal(run.payload.effort, "high");
    assert.equal(run.payload.rounds, 1);
    assert.equal(calls.some(c => c.path === "/model-test/run"), false);
    assert.equal(run.payload.targets[0].kind, "account");
    assert.equal(run.payload.targets[0].recordId, "a".repeat(64));
    assert.equal(run.payload.targets[0].modelId, "gpt-6.3-astra");
    assert.equal(run.payload.targets[0].label, "主号 (Alex) · GPT-6.3 Astra");
  } finally { dom.window.close(); }
});

test("model test panel leaves all accounts unselected until the user chooses them", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/api-providers/list") return { status: "ok", providers: [] };
    if (path === "/api-providers/subscription/get") return { status: "ok", config: { models: [{ modelId: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", visible: true }] }, accounts: [] };
    if (path === "/accounts/list") return { status: "ok", accounts: [{ recordId: "a".repeat(64), name: "Alex" }] };
    if (path === "/model-test/start") return { status: "ok", results: [] };
    return { status: "ok" };
  });
  try {
    await flush();
    dom.window.document.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    const doc = dom.window.document;
    assert.equal(doc.querySelectorAll("[data-test-source]:checked").length, 0);
    assert.equal(doc.querySelector("[data-test-run]").disabled, true);
    assert.equal(doc.querySelector("[data-test-status]").textContent, "");
    doc.querySelector("[data-test-run]").click();
    await flush();
    assert.equal(calls.some((call) => call.path === "/model-test/start"), false);
  } finally { dom.window.close(); }
});


test("mixed model tests show the subscription alias and retain each source ID", async () => {
  let targets;
  const dom = setup(async (path, payload) => {
    if (path === "/api-providers/list") return { providers: [{ id: "ext", name: "API", models: [{ modelId: "vendor-sol", displayName: "gpt-6.2-sol" }] }] };
    if (path === "/api-providers/subscription/get") return { config: { models: [{ modelId: "gpt-6.2-sol", displayName: "快速模型" }] } };
    if (path === "/accounts/list") return { accounts: [{ recordId: "seat", name: "Alex" }] };
    if (path === "/model-test/start") targets = payload.targets;
    return { status: "ok" };
  });
  try {
    await flush();
    const doc = dom.window.document;
    doc.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    doc.querySelector("[data-test-select-sources]").click();
    assert.match(doc.querySelector("[data-test-model]").parentElement.textContent, /快速模型gpt-6.2-sol/);
    doc.querySelector("[data-test-select-all]").click();
    doc.querySelector("[data-test-run]").click();
    await flush();
    assert.deepEqual([...targets].map(t => t.modelId), ["vendor-sol", "gpt-6.2-sol"]);
  } finally { dom.window.close(); }
});

test("model test intersects selected sources by default or custom model name", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/api-providers/list") {
      return { status: "ok", providers: [
        { id: "api-a", kind: "external", name: "API A", models: [{ modelId: "gpt-6.3-astra", displayName: "我的 Astra", visible: true }] },
        { id: "api-b", kind: "external", name: "API B", models: [{ modelId: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", visible: true }] },
      ] };
    }
    if (path === "/api-providers/subscription/get") return { status: "ok", config: { models: [] }, accounts: [] };
    if (path === "/accounts/list") return { status: "ok", accounts: [] };
    if (path === "/model-test/start") return { status: "ok", results: [] };
    return { status: "ok" };
  });
  try {
    await flush();
    dom.window.document.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    dom.window.document.querySelector("[data-test-select-sources]").click();
    await flush();
    assert.equal(dom.window.document.querySelectorAll("[data-test-source]:checked").length, 2);
    assert.equal(dom.window.document.querySelectorAll("[data-test-model]").length, 1);
    assert.match(dom.window.document.querySelector("[data-test-model]").parentElement.textContent, /我的 Astra/);
    dom.window.document.querySelector("[data-test-select-all]").click();
    dom.window.document.querySelector("[data-test-run]").click();
    await flush(6);
    const run = calls.find((call) => call.path === "/model-test/start");
    assert.equal(run.payload.targets.length, 2);
    assert.deepEqual([...run.payload.targets.map((target) => target.providerId)], ["api-a", "api-b"]);
  } finally { dom.window.close(); }
});


test("model test keeps dotted model versions distinct while ignoring hyphens and spaces", async () => {
  const dom = setup(async (path) => {
    if (path === "/api-providers/list") return { status: "ok", providers: [
      { id: "api-a", kind: "external", name: "API A", models: [{ modelId: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", visible: true }] },
      { id: "api-b", kind: "external", name: "API B", models: [{ modelId: "gpt-6.2-astra", displayName: "GPT 6.2 Astra", visible: true }] },
    ] };
    if (path === "/api-providers/subscription/get") return { status: "ok", config: { models: [] }, accounts: [] };
    if (path === "/accounts/list") return { status: "ok", accounts: [] };
    return { status: "ok", results: [] };
  });
  try {
    await flush();
    dom.window.document.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    dom.window.document.querySelector("[data-test-select-sources]").click();
    await flush();
    assert.equal(dom.window.document.querySelectorAll("[data-test-model]").length, 0);
  } finally { dom.window.close(); }
});

test("menu observers ignore unrelated DOM churn and react to a new profile menu", async () => {
  const dom = setup(async () => ({ status: "ok", accounts: [] }));
  await flush();
  dom.window.document.getElementById("profile-menu").remove();
  await flush();

  const originalQuerySelectorAll = dom.window.document.querySelectorAll.bind(dom.window.document);
  let fullMenuScans = 0;
  dom.window.document.querySelectorAll = (selector) => {
    if (selector === '[role="menuitem"]') fullMenuScans += 1;
    return originalQuerySelectorAll(selector);
  };

  const unrelated = dom.window.document.createElement("section");
  dom.window.document.body.appendChild(unrelated);
  for (let index = 0; index < 100; index += 1) {
    unrelated.appendChild(dom.window.document.createElement("span"));
  }
  await flush();
  assert.equal(fullMenuScans, 0);

  const profile = dom.window.document.createElement("div");
  profile.id = "replacement-profile-menu";
  profile.setAttribute("role", "menu");
  profile.innerHTML = '<button role="menuitem">设置</button><button role="menuitem">退出登录</button>';
  dom.window.document.body.appendChild(profile);
  await flush();
  assert.ok(fullMenuScans >= 2);
  assert.deepEqual(
    [...profile.children].map((node) => node.textContent.trim()),
    ["设置", "API 接入", "模型测试", "切换账户", "退出登录"],
  );
});

function setupSignedOut(invoke, body) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, {
    runScripts: "dangerously",
    url: "app://-/index.html",
  });
  dom.window.codexPlusInvoke = invoke;
  dom.window.eval(coreScript);
  dom.window.eval(script);
  return dom;
}

test("signed-out login screen gets one account entry beside the native login buttons", async () => {
  const calls = [];
  const dom = setupSignedOut(async (path) => {
    calls.push(path);
    return { status: "ok", accounts: [{ recordId: "a".repeat(64), email: "saved@example.com", active: false }] };
  }, '<main><div id="login-actions"><button class="primary">使用 ChatGPT 登录</button><button class="secondary">使用 API 密钥</button></div><button>Continue in ChatGPT</button></main>');
  await flush();
  const actions = dom.window.document.getElementById("login-actions");
  assert.deepEqual([...actions.children].map((node) => node.textContent.trim()), ["使用 ChatGPT 登录", "使用 API 密钥", "切换账户 / 导入 auth.json"]);
  const entry = actions.querySelector("[data-codex-plus-signed-out-account]");
  assert.equal(entry.type, "button");
  assert.ok(entry.classList.contains("secondary"));
  assert.equal(dom.window.document.querySelectorAll("[data-codex-plus-signed-out-account]").length, 1);

  dom.window.__codexPlusAccounts.install();
  await flush();
  assert.equal(actions.querySelectorAll("[data-codex-plus-signed-out-account]").length, 1);

  entry.click();
  await flush();
  const modal = dom.window.document.getElementById("codex-plus-account-modal");
  assert.match(modal.querySelector(".cp-account-subtitle").textContent, /当前未登录/);
  assert.ok(modal.querySelector("[data-cp-add]"));
  assert.equal(modal.querySelector("[data-cp-web-login]"), null);
  assert.ok(modal.querySelector("[data-cp-switch]"));
  assert.deepEqual(calls.slice(0, 1), ["/accounts/list"]);
});

test("signed-out entry appears when React renders the login screen later", async () => {
  const dom = setupSignedOut(async () => ({ status: "ok", accounts: [] }), '<div id="root"></div>');
  await flush();
  assert.equal(dom.window.document.querySelector("[data-codex-plus-signed-out-account]"), null);
  const root = dom.window.document.getElementById("root");
  root.innerHTML = '<div><button>Sign in with ChatGPT</button></div>';
  await flush();
  const group = root.firstElementChild;
  assert.deepEqual([...group.children].map((node) => node.textContent.trim()), ["Sign in with ChatGPT", "切换账户 / 导入 auth.json"]);
});

test("logged-in profile menu modal still offers web login", async () => {
  const dom = setup(async () => ({ status: "ok", accounts: [] }));
  await flush();
  assert.equal(dom.window.document.querySelector("[data-codex-plus-signed-out-account]"), null);
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();
  assert.ok(dom.window.document.querySelector("[data-cp-web-login]"));
  assert.match(dom.window.document.querySelector(".cp-account-subtitle").textContent, /切换 ChatGPT 账户/);
});

test("reinjecting model routing does not add document click listeners", async () => {
  const dom = setup(async () => ({ status: "ok", models: [] }));
  await flush();
  const original = dom.window.document.addEventListener.bind(dom.window.document);
  let added = 0;
  dom.window.document.addEventListener = (type, ...args) => {
    if (type === "click") added += 1;
    return original(type, ...args);
  };

  dom.window.eval(coreScript);

  dom.window.eval(routingScript);
  dom.window.eval(coreScript);
  dom.window.eval(routingScript);
  await flush();
  assert.equal(added, 0);
  dom.window.close();
});

test("discovers models, edits aliases, and saves without receiving a key", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/api-providers/catalog") return { status: "ok", models: [] };
    if (path === "/api-providers/list") return { status: "ok", providers: [] };
    if (path === "/api-providers/discover") return { status: "ok", models: [{ modelId: "same-model", displayName: "same-model", visible: true }] };
    if (path === "/api-providers/save") return { status: "ok", providers: [] };
    return { status: "ok", accounts: [] };
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-api-item]").click();
  await flush();
  dom.window.document.querySelector("[data-api-new]").click();
  const form = dom.window.document.querySelector("[data-api-form]");
  assert.equal(form.elements.protocol.value, "chatCompletions");
  form.elements.name.value = "Local API";
  form.elements.baseUrl.value = "http://127.0.0.1:18080/v1";
  form.elements.apiKey.value = "test-secret";
  dom.window.document.querySelector("[data-api-discover]").click();
  await flush();
  const discoveredForm = dom.window.document.querySelector("[data-api-form]");
  assert.equal(discoveredForm.elements.name.value, "Local API");
  assert.equal(discoveredForm.elements.baseUrl.value, "http://127.0.0.1:18080/v1");
  assert.equal(discoveredForm.elements.apiKey.value, "test-secret");
  assert.equal(discoveredForm.elements.protocol.value, "chatCompletions");
  assert.equal(discoveredForm.elements.enabled.checked, true);
  const alias = dom.window.document.querySelector("[data-model-name]");
  assert.equal(alias.value, "same-model");
  alias.value = "我的模型";
  const windowInput = dom.window.document.querySelector("[data-model-window]");
  // Unmatched models must not suggest an automatic window.
  assert.match(windowInput.placeholder, /必填/);
  windowInput.value = "128000";
  const tool = dom.window.document.querySelector("[data-model-tool]");
  assert.equal(tool.value, "");
  tool.value = "direct";
  dom.window.document.querySelector("[data-api-form]").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  const save = calls.filter((call) => call.path === "/api-providers/save").at(-1);
  assert.equal(save.payload.models[0].displayName, "我的模型");
  assert.equal(save.payload.models[0].contextWindow, 128000);
  assert.equal(save.payload.models[0].toolMode, "direct");
  assert.equal(save.payload.models[0].visible, true);
  const lists = calls.filter((call) => call.path === "/api-providers/list");
  assert.ok(lists.every((call) => !("apiKey" in call.payload)));
});

test("routes official and API thread starts with the native all-provider list sentinel", async () => {
  const dom = setup(async (path) => path === "/api-providers/catalog" ? {
    status: "ok", providerId: "codex-plus-api", models: [{ routeId: "cp-route", modelId: "same", displayName: "Alias", providerName: "API A" }],
  } : { status: "ok", accounts: [] });
  await flush();
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  assert.equal(routing.state.byRoute.has("cp-route"), true);
  const apiStart = routing.patchRoutingMessage({ type: "mcp-request", request: { method: "thread/start", params: { model: "cp-route" } } });
  assert.equal(apiStart.request.params.model, "cp-route");
  assert.equal(apiStart.request.params.modelProvider, "codex-plus-api");
  const list = routing.patchRoutingMessage({ type: "mcp-request", request: { method: "thread/list", params: { modelProviders: ["openai"], sourceKinds: ["vscode"], archived: false } } });
  assert.deepEqual(Array.from(list.request.params.modelProviders), []);
  assert.deepEqual(list.request.params.sourceKinds, ["vscode"]);
  assert.equal(list.request.params.archived, false);
  const official = routing.patchRoutingMessage({ type: "mcp-request", request: { method: "thread/start", params: { model: "gpt-5" } } });
  assert.equal(official.request.params.modelProvider, "openai");
});

test("applies API to API turns and routes cross-provider forks", async () => {
  const dom = setup(async (path) => path === "/api-providers/catalog" ? {
    status: "ok", models: [{ routeId: "cp-a", modelId: "a", displayName: "A", providerName: "API" }, { routeId: "cp-b", modelId: "b", displayName: "B", providerName: "API" }],
  } : { status: "ok", accounts: [] });
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  const turn = routing.patchRoutingMessage({ type: "mcp-request", request: { method: "turn/start", params: { threadId: "t", model: "cp-b", modelProvider: "codex-plus-api" } } });
  assert.equal(turn.request.params.model, "cp-b");
  assert.throws(() => routing.patchRoutingMessage({ type: "mcp-request", request: { method: "turn/start", params: { threadId: "t", model: "cp-b", modelProvider: "openai" } } }), /阻止发送/);
  const fork = routing.patchRoutingMessage({ type: "mcp-request", request: { method: "thread/fork", params: { threadId: "t", model: "cp-b" } } });
  assert.equal(fork.request.params.modelProvider, "codex-plus-api");
  await assert.rejects(routing.experimentalSwitchThread({ threadId: "t", currentModel: "gpt-5", currentProvider: "openai", targetModel: "cp-b", targetProvider: "codex-plus-api", idle: false }), /仍在运行/);

  const calls = [];
  routing.setTransportForTest(async (message) => {
    calls.push(message);
    return { thread: { id: "forked", modelProvider: message.params?.modelProvider } };
  });
  const switched = await routing.experimentalSwitchThread({ threadId: "t", currentModel: "gpt-5", currentProvider: "openai", targetModel: "cp-b", targetProvider: "codex-plus-api", idle: true });
  assert.deepEqual(calls.map((call) => call.method), ["thread/fork"]);
  assert.equal(calls[0].params.modelProvider, "codex-plus-api");
  assert.equal("excludeTurns" in calls[0].params, false);
  assert.equal(switched.threadId, "forked");
});

test("installs with a non-extensible Electron bridge and keeps API bridge usable", async () => {
  const calls = [];
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div role="menu"><button role="menuitem">设置</button><button role="menuitem">退出登录</button></div></body></html>`, { runScripts: "dangerously", url: "app://-/index.html" });
  dom.window.Response = class { async json() { return {}; } };
  dom.window.codexPlusInvoke = async (path) => { calls.push(path); return path === "/api-providers/catalog" ? { status: "ok", models: [] } : { status: "ok", providers: [] }; };
  dom.window.electronBridge = Object.freeze({ sendMessageFromView: (message) => message });
  assert.doesNotThrow(() => { dom.window.eval(coreScript); dom.window.eval(script); dom.window.eval(apiScript); dom.window.eval(routingScript); });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-api-item]").click();
  await flush();
  assert.ok(calls.includes("/api-providers/list"));
  assert.equal(dom.window.__codexPlusModelRouting.version, 33);
  assert.match(dom.window.document.getElementById("codex-plus-api-style").textContent, /color-scheme:dark/);
  assert.match(dom.window.document.getElementById("codex-plus-api-style").textContent, /\.cp-api-select option \{ color:var\(--cp-text\); background:var\(--cp-bg\); \}/);
});

test("patches the real app-server client for native models and provider routing", async () => {
  const dom = setup(async (path) => path === "/api-providers/catalog" ? {
    status: "ok", models: [{ routeId: "cp-route", modelId: "upstream-model", displayName: "API Alias", providerName: "API A" }],
  } : { status: "ok", accounts: [] });
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  dom.window.confirm = () => true;
  const calls = [];
  const client = {
    requestPromises: new dom.window.Map(),
    async enqueueRequest(method, params) {
      calls.push({ method, params });
      if (method === "list-models") return { data: [{ id: "gpt-5", model: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] }] };
      if (method === "thread/list") return { data: [] };
      if (method === "thread/start") return { thread: { id: "new-thread", modelProvider: params.modelProvider, status: { type: "idle" } } };
      if (method === "thread/read") {
        const provider = ["new-thread", "api-child"].includes(params.threadId) ? "codex-plus-api" : "openai";
        return { thread: { id: params.threadId, modelProvider: provider, status: { type: "idle" } } };
      }
      return {};
    },
    async sendRequest(method, params, options) {
      return this.enqueueRequest(method, params, options);
    },
    async prewarmThreadStart(params, options) {
      return this.enqueueRequest("thread/start", params, options, () => {});
    },
  };
  assert.equal(routing.installRequestClientForTest(client), true);
  const addThreadRow = (threadId, title) => {
    const row = dom.window.document.createElement("div");
    row.setAttribute("data-app-action-sidebar-thread-id", `local:${threadId}`);
    row.setAttribute("data-app-action-sidebar-thread-host-id", "local");
    row.setAttribute("data-app-action-sidebar-thread-title", title);
    row.addEventListener("click", () => row.setAttribute("data-clicked", "true"));
    dom.window.document.body.append(row);
    return row;
  };
  addThreadRow("existing", "Official source");
  addThreadRow("new-thread", "API source");
  const apiChildRow = addThreadRow("api-child", "API child");
  const gptChildRow = addThreadRow("gpt-child", "GPT child");
  routing.setNativeForkForTest(async (host, hostId, params) => {
    calls.push({ method: "native-fork", params });
    return { status: "created", conversationId: params.sourceConversationId === "existing" ? "api-child" : "gpt-child", synchronization: { status: "complete" } };
  });
  let prewarmClears = 0;
  const manager = { requestClient: client, forkConversationFromLatest() {}, setThreadTitle: async (id, title) => { calls.push({ method: "native-title", id, title }); }, clearPrewarmedThreads: () => { prewarmClears += 1; }, executeTurnStart: async (threadId, operation) => {
    assert.equal(operation.request.threadId, threadId);
    return client.sendRequest("turn/start", operation.request);
  } };
  assert.equal(routing.installConversationManagerForTest(manager), true);
  assert.equal(prewarmClears, 1);
  routing.setSelectedModel("cp-route");
  assert.equal(prewarmClears, 2);
  const models = await client.sendRequest("list-models", {});
  assert.deepEqual(models.data.map((model) => model.model), ["gpt-5", "cp-route"]);
  assert.equal(models.data[1].displayName, "API Alias");
  await client.sendRequest("thread/start", { model: "cp-route" });
  assert.equal(calls.find((call) => call.method === "thread/start").params.modelProvider, "codex-plus-api");
  await client.prewarmThreadStart({ model: "cp-route" });
  assert.equal(calls.filter((call) => call.method === "thread/start").at(-1).params.modelProvider, "codex-plus-api");
  await client.sendRequest("thread/list", { modelProviders: ["openai"] });
  assert.deepEqual(Array.from(calls.find((call) => call.method === "thread/list").params.modelProviders), []);
  await manager.executeTurnStart("existing", { request: { threadId: "existing", model: "cp-route", input: [] } });
  assert.deepEqual(calls.slice(-5).map((call) => call.method), ["thread/read", "native-fork", "thread/read", "native-title", "turn/start"]);
  assert.equal(calls.at(-4).params.model, "cp-route");
  assert.equal(calls.at(-1).params.threadId, "api-child");
  await flush();
  assert.equal(apiChildRow.getAttribute("data-clicked"), "true");
  const officialOption = dom.window.document.createElement("button");
  officialOption.setAttribute("role", "option");
  officialOption.setAttribute("data-value", "gpt-5");
  officialOption.textContent = "GPT-5";
  dom.window.document.body.append(officialOption);
  officialOption.click();
  await manager.executeTurnStart("new-thread", { request: { threadId: "new-thread", model: null, input: [], collaborationMode: { mode: "default", settings: { model: "gpt-5", reasoning_effort: "high" } } } });
  assert.deepEqual(calls.slice(-5).map((call) => call.method), ["thread/read", "native-fork", "thread/read", "native-title", "turn/start"]);
  assert.equal(calls.at(-4).params.model, "gpt-5");
  assert.equal(calls.at(-1).params.threadId, "gpt-child");
  assert.equal(calls.at(-1).params.model, "gpt-5");
  assert.equal(routing.selectedModel(), "");
  await flush();
  assert.equal(gptChildRow.getAttribute("data-clicked"), "true");
});

test("does not fork or send when the user cancels a provider branch", async () => {
  const dom = setup(async (path) => path === "/api-providers/catalog" ? {
    status: "ok", models: [{ routeId: "cp-route", modelId: "upstream-model", displayName: "API Alias", providerName: "API A" }],
  } : { status: "ok", accounts: [] });
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  dom.window.confirm = () => false;
  const calls = [];
  const client = {
    requestPromises: new dom.window.Map(),
    async enqueueRequest(method, params) {
      calls.push({ method, params });
      if (method === "list-models") return { data: [{ id: "gpt-5", model: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] }] };
      if (method === "thread/start") return { thread: { id: "api-thread", model: params.model, modelProvider: params.modelProvider, status: { type: "idle" } } };
      if (method === "thread/read") return { thread: { id: params.threadId, model: "cp-route", modelProvider: "codex-plus-api", status: { type: "idle" } } };
      return {};
    },
    async sendRequest(method, params, options) {
      return this.enqueueRequest(method, params, options);
    },
  };
  routing.installRequestClientForTest(client);
  await client.sendRequest("list-models", {});
  await client.sendRequest("thread/start", { model: "cp-route" });
  const officialOption = dom.window.document.createElement("button");
  officialOption.setAttribute("role", "option");
  officialOption.setAttribute("data-value", "gpt-5");
  officialOption.textContent = "GPT-5";
  dom.window.document.body.append(officialOption);
  officialOption.click();
  const manager = { requestClient: client, forkConversationFromLatest() {}, clearPrewarmedThreads() {}, executeTurnStart() { assert.fail("cancelled switch must not register a native turn"); } };
  routing.installConversationManagerForTest(manager);
  await assert.rejects(manager.executeTurnStart("api-thread", { request: { threadId: "api-thread", collaborationMode: { settings: { model: "gpt-5" } } } }), /已取消跨 provider 历史分支/);
  assert.equal(calls.at(-1).method, "thread/read");
  assert.equal(calls.some((call) => call.method === "turn/start" || call.method === "thread/fork"), false);
  assert.equal(routing.selectedModel(), "cp-route");
});

test("blocks the turn when a provider fork cannot be verified", async () => {
  const dom = setup(async (path) => path === "/api-providers/catalog" ? {
    status: "ok", models: [{ routeId: "cp-route", modelId: "upstream-model", displayName: "API Alias", providerName: "API A" }],
  } : { status: "ok", accounts: [] });
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  dom.window.confirm = () => true;
  const calls = [];
  const client = {
    requestPromises: new dom.window.Map(),
    async enqueueRequest(method, params) {
      calls.push({ method, params });
      if (method === "list-models") return { data: [{ id: "gpt-5", model: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] }] };
      if (method === "thread/start") return { thread: { id: "api-thread", model: params.model, modelProvider: params.modelProvider, status: { type: "idle" } } };
      if (method === "thread/read") return { thread: { id: params.threadId, model: "cp-route", modelProvider: "codex-plus-api", status: { type: "idle" } } };
      return {};
    },
    async sendRequest(method, params, options) {
      return this.enqueueRequest(method, params, options);
    },
  };
  routing.installRequestClientForTest(client);
  routing.setNativeForkForTest(async (host, hostId, params) => {
    calls.push({ method: "native-fork", params });
    return { status: "created", conversationId: "bad-child", synchronization: { status: "complete" } };
  });
  await client.sendRequest("list-models", {});
  await client.sendRequest("thread/start", { model: "cp-route" });
  const officialOption = dom.window.document.createElement("button");
  officialOption.setAttribute("role", "option");
  officialOption.setAttribute("data-value", "gpt-5");
  officialOption.textContent = "GPT-5";
  dom.window.document.body.append(officialOption);
  officialOption.click();
  const manager = { requestClient: client, forkConversationFromLatest() {}, clearPrewarmedThreads() {}, executeTurnStart() { assert.fail("unverified switch must not register a native turn"); } };
  routing.installConversationManagerForTest(manager);
  await assert.rejects(manager.executeTurnStart("api-thread", { request: { threadId: "api-thread", collaborationMode: { settings: { model: "gpt-5" } } } }), /provider 验证失败：codex-plus-api/);
  assert.equal(calls.some((call) => call.method === "turn/start"), false);
  assert.equal(routing.selectedModel(), "cp-route");
});

test("model-less turns preserve their thread settings despite global API or official selections", async (t) => {
  const dom = setup(async () => ({ status: "ok", models: [{ routeId: "cp-route", displayName: "API Alias" }] }));
  dom.reconfigure({ url: "https://codex.test" });
  t.after(() => dom.window.close());
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  let confirmations = 0;
  dom.window.confirm = () => { confirmations += 1; return false; };
  const calls = [];
  const client = {
    requestPromises: new dom.window.Map(),
    async enqueueRequest(method, params) { calls.push({ method, params }); return {}; },
    sendRequest(method, params) { return this.enqueueRequest(method, params); },
  };
  routing.installRequestClientForTest(client);
  // A persisted route can belong to another conversation or a previous app run.
  dom.window.localStorage.setItem("codex-plus:selected-model", "cp-route");
  for (const params of [{ threadId: "official-thread" }, { thread_id: "api-thread", model: null, collaborationMode: null }]) {
    assert.equal(routing.routeParams("turn/start", params), params);
    await client.sendRequest("turn/start", params);
    assert.equal(calls.at(-1).params, params);
  }
  const official = dom.window.document.createElement("button");
  official.setAttribute("role", "option"); official.setAttribute("data-value", "gpt-5");
  dom.window.document.body.append(official); official.click();
  const params = { threadId: "api-thread" };
  await client.sendRequest("turn/start", params);
  assert.equal(calls.at(-1).params, params);
  // Even a route removed since the last selection cannot affect model-less sends.
  dom.window.localStorage.setItem("codex-plus:selected-model", "cp-deleted");
  await client.sendRequest("turn/start", { threadId: "official-thread" });
  assert.deepEqual(calls.map(call => call.method), ["turn/start", "turn/start", "turn/start", "turn/start"]);
  assert.equal(confirmations, 0);
});

test("native collaboration models override stale global and top-level models", async (t) => {
  const dom = setup(async () => ({ status: "ok", models: [{ routeId: "cp-route", displayName: "API Alias" }] }));
  dom.reconfigure({ url: "https://codex.test" });
  t.after(() => dom.window.close());
  const routing = dom.window.__codexPlusModelRouting;
  await routing.loadCatalog(true);
  routing.setSelectedModel("cp-route");
  dom.window.confirm = () => { assert.fail("same-provider turns must not fork"); };
  const calls = [];
  const client = {
    requestPromises: new dom.window.Map(),
    async enqueueRequest(method, params) {
      calls.push({ method, params });
      if (method === "thread/read") return { thread: { id: params.threadId, modelProvider: params.threadId === "official" ? "openai" : "codex-plus-api" } };
      return {};
    },
    sendRequest(method, params) { return this.enqueueRequest(method, params); },
  };
  routing.installRequestClientForTest(client);
  for (const [threadId, model, fallback] of [["official", "gpt-6.1-sol", "cp-route"], ["api", "cp-route", "gpt-6.1-sol"]]) {
    const collaborationMode = { mode: "default", settings: { model, reasoning_effort: "high", developer_instructions: null } };
    const params = { threadId, model: fallback, collaborationMode, input: [] };
    assert.equal(routing.routeParams("turn/start", params).model, model);
    await client.sendRequest("turn/start", params);
    assert.equal(calls.at(-1).params.model, model);
    assert.equal(calls.at(-1).params.collaborationMode, collaborationMode);
  }
  assert.deepEqual(calls.map(call => call.method), ["thread/read", "turn/start", "thread/read", "turn/start"]);
  assert.throws(() => routing.routeParams("turn/start", { collaborationMode: { settings: { model: "cp-deleted" } } }), /已删除/);
});

test("the model probe learns official labels without a matching Query cache or enqueue result", async (t) => {
  const dom = setup(async () => ({ status: "ok", models: [{ routeId: "cp-route", displayName: "API Alias" }] }));
  dom.reconfigure({ url: "https://codex.test" });
  t.after(() => dom.window.close());
  await flush();
  const routing = dom.window.__codexPlusModelRouting;
  routing.setSelectedModel("cp-route");
  const client = {
    hostId: "local", requestPromises: new dom.window.Map(),
    enqueueRequest() {},
    async sendRequest(method, params, options) {
      await this.enqueueRequest(method, params, options);
      return { data: [{ model: "gpt-6.1-sol", displayName: "GPT-6.1 Sol" }, { model: "cp-removed", displayName: "Removed API" }] };
    },
  };
  let clears = 0;
  const manager = { requestClient: client, clearPrewarmedThreads() { clears += 1; }, forkConversationFromLatest() {} };
  const queryClient = { getQueryCache: () => ({ getAll: () => [] }), setQueryData() { assert.fail("no model cache exists yet"); } };
  const scope = { node: { queryClient }, get: () => client };
  const root = dom.window.document.createElement("div"); root.id = "root";
  root.__reactContainer$probe = { memoizedProps: { value: scope }, memoizedState: { memoizedState: manager } };
  dom.window.document.body.append(root);
  await routing.install();
  assert.equal(routing.health().ready, true);
  assert.equal(routing.state.officialModels.has("gpt-6.1-sol"), true);
  assert.equal(routing.state.officialNames.get("GPT-6.1 Sol"), "gpt-6.1-sol");
  assert.equal(routing.state.officialModels.has("cp-removed"), false);
  const option = dom.window.document.createElement("button");
  option.setAttribute("role", "option"); option.textContent = "GPT-6.1 Sol High";
  dom.window.document.body.append(option); option.click();
  assert.equal(dom.window.localStorage.getItem("codex-plus:selected-model"), null);
  assert.equal(routing.selectedModel(), "gpt-6.1-sol");
  assert.equal(clears, 2);
});

test("discovers modern React scopes and clients without minified names", async () => {
  let catalog = [{ routeId: "cp-route", modelId: "upstream", displayName: "Before" }];
  const dom = setup(async () => ({ status: "ok", models: catalog }));
  await flush();
  const routing = dom.window.__codexPlusModelRouting;
  assert.equal(routing.health().ready, false);
  const queries = [{ queryKey: ["models", "list", "local"], state: { data: { data: [{ model: "gpt-test", displayName: "Native" }] } } }];
  const queryClient = {
    getQueryCache: () => ({ getAll: () => queries }),
    setQueryData: (key, update) => { queries[0].state.data = update(queries[0].state.data); },
  };
  const calls = [];
  const client = {
    hostId: "local", requestPromises: new dom.window.Map(),
    sendRequest(method, params, options) { return this.enqueueRequest(method, params, options); },
    async enqueueRequest(...args) { calls.push(args); return { data: [{ model: "gpt-test", displayName: "Native" }] }; },
  };
  let cleared = 0;
  const manager = { requestClient: client, clearPrewarmedThreads() { cleared += 1; }, forkConversationFromLatest() {} };
  const scope = { node: { queryClient }, get: () => client };
  const root = dom.window.document.createElement("div");
  root.id = "root";
  root.__reactContainer$modern = { memoizedState: { memoizedState: { current: scope }, next: { memoizedState: [manager, []] } } };
  dom.window.document.body.append(root);
  routing.install();
  await flush();
  assert.equal(routing.health().ready, true);
  assert.equal(routing.health().modelProbe, true);
  assert.equal(cleared, 1);
  assert.equal(calls[0][0], "model/list");
  assert.deepEqual(Array.from(queries[0].state.data.data, m => m.model), ["gpt-test", "cp-route"]);
  catalog = [{ ...catalog[0], displayName: "After" }];
  await routing.loadCatalog(true);
  assert.equal(queries[0].state.data.data[1].displayName, "After");
  catalog = [];
  await routing.loadCatalog(true);
  assert.deepEqual(Array.from(queries[0].state.data.data, m => m.model), ["gpt-test"]);
  await assert.rejects(client.sendRequest("thread/start", { model: "cp-route" }), /已删除/);
  const dispatch = () => {}, trace = {};
  await client.enqueueRequest("thread/start", { model: "gpt-test" }, {}, dispatch, trace);
  assert.equal(calls.at(-1)[3], dispatch);
  assert.equal(calls.at(-1)[4], trace);
  routing.install();
  await flush();
  assert.equal(cleared, 1);
  dom.window.close();
});

test("does not mutate unrelated HTTP response JSON", async () => {
  const dom = setup(async () => ({ status: "ok", models: [{ routeId: "cp-route" }] }));
  await dom.window.__codexPlusModelRouting.loadCatalog(true);
  assert.deepEqual(await new dom.window.Response().json(), {});
  dom.window.close();
});

test("renders account buttons before independent usage requests finish", async () => {
  const usageOne = deferred();
  const usageTwo = deferred();
  const dom = setup(async (path, payload) => {
    if (path === "/accounts/list") {
      return {
        status: "ok",
        accounts: [
          { recordId: "one", accountId: "workspace", email: "one@example.com", active: true },
          { recordId: "two", accountId: "workspace", email: "two@example.com", active: false },
        ],
      };
    }
    if (path === "/accounts/usage") return payload.recordId === "one" ? usageOne.promise : usageTwo.promise;
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();
  assert.equal(dom.window.document.querySelectorAll(".cp-account-row").length, 2);
  assert.equal(dom.window.document.querySelector('[data-cp-switch="two"]')?.textContent, "切换");
  assert.equal(dom.window.document.querySelector('[data-cp-delete="one"]')?.disabled, true);
  assert.equal(dom.window.document.querySelector('[data-cp-delete="two"]')?.disabled, false);
  assert.equal(dom.window.document.querySelectorAll(".cp-usage-loading").length, 2);
  assert.equal(dom.window.document.querySelector(".cp-account-list + .cp-account-list-actions [data-cp-add]")?.textContent, "导入 auth.json");
  assert.equal(dom.window.document.querySelector("[data-cp-web-login]")?.textContent, "网页登录新账户");
  assert.equal(dom.window.document.querySelector(".cp-account-tabs"), null);

  usageOne.resolve({
    status: "ok",
    usage: { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 2000000000 } } },
  });
  await flush();
  assert.match(dom.window.document.querySelector('[data-record-id="one"] .cp-account-usage').textContent, /剩余 75%/);
  assert.match(dom.window.document.querySelector('[data-record-id="two"] .cp-account-usage').textContent, /读取中/);
  usageTwo.resolve({ status: "failed", message: "额度暂不可用" });
  await flush();
});

test("renames an account inline with pencil button, preserves email, and Escape cancels without closing modal", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/accounts/list") return {
      status: "ok",
      accounts: [
        { recordId: "one", accountId: "workspace", name: "Alex Chen", email: "alex@example.com", plan: "Plus", active: true },
        { recordId: "two", accountId: "workspace", name: "Xia", email: "xia@example.com", plan: "Business", active: false, alias: "研究池" },
      ],
    };
    if (path === "/accounts/usage") return {
      status: "ok",
      usage: { rate_limit: {
        primary_window: { used_percent: payload.recordId === "one" ? 20 : 40, limit_window_seconds: 18000 },
        secondary_window: { used_percent: payload.recordId === "one" ? 10 : 30, limit_window_seconds: 604800 },
      } },
    };
    if (path === "/accounts/rename") return { status: "ok", account: { alias: payload.alias || null } };
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush(8);
  assert.equal(dom.window.document.querySelector(".cp-account-overview"), null);
  assert.match(dom.window.document.querySelector('[data-record-id="two"] .cp-account-name-line').textContent, /研究池/);
  assert.match(dom.window.document.querySelector('[data-record-id="two"] .cp-account-name-line').textContent, /\(Xia\)/);
  // Secondary line keeps email rather than duplicating real name.
  assert.match(dom.window.document.querySelector('[data-record-id="two"] .cp-account-meta').textContent, /xia@example\.com/);
  assert.doesNotMatch(dom.window.document.querySelector('[data-record-id="two"] .cp-account-meta').textContent, /\bXia\b/);

  // Pencil icon is SVG, and Escape cancels rename without closing the modal.
  const pencil = dom.window.document.querySelector('[data-record-id="one"] [data-cp-rename-start]');
  assert.ok(pencil.querySelector("svg"));
  pencil.click();
  await flush();
  let input = dom.window.document.querySelector('[data-cp-rename-input="one"]');
  assert.ok(input);
  input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await flush();
  assert.ok(dom.window.document.getElementById("codex-plus-account-modal"));
  assert.equal(dom.window.document.querySelector('[data-cp-rename-input="one"]'), null);

  // Reopen rename, type alias, save, and verify display + email preservation.
  dom.window.document.querySelector('[data-record-id="one"] [data-cp-rename-start]').click();
  await flush();
  input = dom.window.document.querySelector('[data-cp-rename-input="one"]');
  input.value = "工作主号";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  dom.window.document.querySelector('[data-cp-rename-save="one"]').click();
  await flush();
  assert.equal(calls.at(-1).path, "/accounts/rename");
  assert.equal(calls.at(-1).payload.recordId, "one");
  assert.equal(calls.at(-1).payload.alias, "工作主号");
  assert.match(dom.window.document.querySelector('[data-record-id="one"] .cp-account-name-line').textContent, /工作主号/);
  assert.match(dom.window.document.querySelector('[data-record-id="one"] .cp-account-name-line').textContent, /\(Alex Chen\)/);
  assert.match(dom.window.document.querySelector('[data-record-id="one"] .cp-account-meta').textContent, /alex@example\.com/);

  // Clearing alias restores real name.
  dom.window.document.querySelector('[data-record-id="one"] [data-cp-rename-start]').click();
  await flush();
  input = dom.window.document.querySelector('[data-cp-rename-input="one"]');
  input.value = "   ";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  dom.window.document.querySelector('[data-cp-rename-save="one"]').click();
  await flush();
  assert.equal(calls.at(-1).payload.alias, "");
  assert.doesNotMatch(dom.window.document.querySelector('[data-record-id="one"] .cp-account-name-line').textContent, /工作主号/);
  assert.match(dom.window.document.querySelector('[data-record-id="one"] .cp-account-name-line').textContent, /Alex Chen/);
  dom.window.close();
});

test("enhances bottom-left native usage popover with segmented all-account quotas and remembers selected tab", async () => {
  const calls = [];
  let manageUsageClicks = 0;
  let pollActivity;
  let reopenIdle = false;
  let activity = { status: "ok", recordIds: [], official: true };
  const interrupted = deferred();
  let interruptNext = false;
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/accounts/activity") return activity;
    if (path === "/accounts/usage" && interruptNext) return interrupted.promise;
    if (path === "/accounts/list") return {
      status: "ok",
      accounts: [
        { recordId: "one", accountId: "workspace", name: "Beats Alex", alias: "工作主号", email: "alex@example.com", plan: "Plus", active: true, quotaInUse: false },
        { recordId: "two", accountId: "workspace", name: "Xia", alias: "研究池", email: "xia@example.com", plan: "Business", active: false, quotaInUse: !reopenIdle },
      ],
    };
    if (path === "/accounts/usage") return {
      status: "ok",
      usage: { rate_limit: {
        primary_window: { used_percent: payload.recordId === "one" ? 37 : 100, limit_window_seconds: 18000, reset_at: 1800000000 },
        secondary_window: { used_percent: payload.recordId === "one" ? 8 : 24, limit_window_seconds: 604800, reset_at: 1800400000 },
      } },
    };
    throw new Error(`unexpected ${path}`);
  });
  await flush();

  const trigger = dom.window.document.createElement("button");
  trigger.id = "radix-usage-trigger";
  trigger.setAttribute("aria-label", "用量");
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-controls", "radix-usage-menu");
  dom.window.document.body.appendChild(trigger);

  function mountNativePopover() {
    const menu = dom.window.document.createElement("div");
    menu.id = "radix-usage-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-labelledby", "radix-usage-trigger");
    menu.innerHTML = `
      <div class="native-source">额度来源：你的 Plus 套餐</div>
      <div class="native-row">5 小时用量上限 剩余 63%</div>
      <div class="native-row">每周限额 剩余 92%</div>
      <div role="menuitem" class="native-manage">管理用量</div>
    `;
    menu.querySelector(".native-manage").addEventListener("click", () => { manageUsageClicks += 1; });
    dom.window.document.body.appendChild(menu);
    return menu;
  }

  const originalInterval = dom.window.setInterval.bind(dom.window);
  dom.window.setInterval = (fn, ms) => {
    if (ms === 1500) pollActivity = fn;
    return originalInterval(fn, ms);
  };
  const menu = mountNativePopover();
  await flush(10);

  // Defaults to "all" tab, preserves native nodes untouched in DOM, shows both accounts & averages.
  assert.equal(menu.getAttribute("data-cp-usage-tab"), "all");
  assert.ok(menu.querySelector(".native-source"));
  const allText = menu.querySelector("[data-cp-usage-popover-all]").textContent;
  assert.match(allText, /工作主号/);
  assert.match(allText, /研究池/);
  assert.match(allText, /63%/);
  assert.match(allText, /92%/);
  assert.match(allText, /0%/);
  assert.match(allText, /76%/);
  assert.match(allText, /1\/2 可用/);

  // Hovering a row updates the detail strip with full alias (realName) and reset times.
  const rowTwo = menu.querySelector('[data-cp-pop-row="two"]');
  assert.equal(rowTwo.dataset.inUse, "true");
  assert.equal(rowTwo.querySelector(".cp-pop-dot").dataset.inUse, "true");
  assert.match(menu.querySelector(".cp-pop-legend").textContent, /当前登录/);
  assert.match(menu.querySelector(".cp-pop-legend").textContent, /任务进行中/);
  assert.doesNotMatch(menu.textContent, /近 30 秒/);
  assert.equal(rowTwo.querySelector(".cp-pop-tasks").textContent, "任务 ×1");
  assert.match(menu.querySelector("[data-cp-pop-detail]").textContent, /任务中 · 研究池 ×1/);
  rowTwo.dispatchEvent(new dom.window.MouseEvent("mouseenter", { bubbles: false }));
  assert.match(menu.querySelector("[data-cp-pop-detail]").textContent, /研究池 \(Xia\)/);

  const list = menu.querySelector(".cp-pop-list");
  const refresh = menu.querySelector("[data-cp-pop-refresh]");
  list.scrollTop = 61;
  const originalDot = rowTwo.querySelector(".cp-pop-dot");
  // An official request and a different pool task between requests.
  activity = { recordIds: [], official: true, officialTasks: 1, activeTasks: { two: 1 } };
  pollActivity();
  await flush();
  assert.equal(menu.querySelector('[data-cp-pop-row="one"]').dataset.inUse, "true");
  assert.equal(menu.querySelector('[data-cp-pop-row="one"] .cp-pop-tasks').textContent, "任务 ×1");
  assert.equal(rowTwo.querySelector(".cp-pop-tasks").textContent, "任务 ×1");
  assert.equal(menu.querySelector('[data-cp-pop-row="two"]').dataset.inUse, "true");
  assert.ok(rowTwo === menu.querySelector('[data-cp-pop-row="two"]'));
  assert.ok(originalDot === rowTwo.querySelector(".cp-pop-dot"));
  assert.ok(list === menu.querySelector(".cp-pop-list"));
  assert.equal(list.scrollTop, 61);
  assert.match(menu.querySelector("[data-cp-pop-detail]").textContent, /研究池/);
  // A short gap between two tool calls must not blink the marker.
  activity = { recordIds: ["two"], official: true };
  pollActivity();
  await flush();
  activity = { recordIds: [], official: false };
  for (let i = 0; i < 2; i++) {
    pollActivity();
    await flush();
    assert.equal(originalDot.dataset.inUse, "true");
    assert.equal(rowTwo.querySelector(".cp-pop-tasks").textContent, "任务 ×1");
  }
  pollActivity();
  await flush();
  assert.equal(menu.querySelector('[data-cp-pop-row="two"]').dataset.inUse, "false");
  assert.equal(originalDot.dataset.inUse, "false");
  assert.equal(rowTwo.querySelector(".cp-pop-tasks"), null);
  // Ignore the obsolete recent field during a rolling update.
  activity = { recordIds: [], recentRecordIds: ["two"], official: true };
  pollActivity();
  await flush();
  assert.equal(menu.querySelector("[data-recent]"), null);
  assert.equal(originalDot.dataset.inUse, "false");
  assert.doesNotMatch(rowTwo.title, /近 30 秒/);
  assert.match(menu.querySelector("[data-cp-pop-detail]").textContent, /研究池 \(Xia\)/);
  list.dispatchEvent(new dom.window.MouseEvent("mouseleave"));
  assert.match(menu.querySelector("[data-cp-pop-detail]").textContent, /任务中 · 工作主号 ×1/);
  assert.doesNotMatch(menu.querySelector("[data-cp-pop-detail]").textContent, /研究池/);
  assert.equal(list.scrollTop, 61);
  assert.ok(refresh === menu.querySelector("[data-cp-pop-refresh]"));
  assert.equal(menu.querySelector('[data-cp-pop-row="one"]').dataset.active, "true");
  assert.equal(calls.filter(call => call.path === "/accounts/usage").length, 2);
  assert.equal(calls.filter(call => call.path === "/accounts/list").length, 1);
  interruptNext = true;
  menu.querySelector("[data-cp-pop-refresh]").click();
  await flush();
  assert.ok(menu.querySelector("[data-cp-pop-refresh]").disabled);
  assert.ok(list === menu.querySelector(".cp-pop-list"));
  assert.equal(list.scrollTop, 61);

  // Clicking "管理用量" delegates to the native menuitem.
  menu.querySelector("[data-cp-pop-manage-usage]").click();
  assert.equal(manageUsageClicks, 1);

  // Switching to "当前" updates tab state and persists across popover close/reopen.
  menu.querySelector('[data-cp-pop-tab="current"]').click();
  assert.equal(menu.getAttribute("data-cp-usage-tab"), "current");
  menu.remove();
  await flush();

  interruptNext = false;
  reopenIdle = true;
  const menu2 = mountNativePopover();
  await flush(6);
  assert.equal(menu2.getAttribute("data-cp-usage-tab"), "current");

  // Switching back to "all" and clicking "管理账户" opens the account management modal.
  menu2.querySelector('[data-cp-pop-tab="all"]').click();
  await flush();
  interrupted.resolve({ status: "ok", usage: {} });
  await flush();
  assert.equal(menu2.querySelector("[data-cp-pop-refresh]").disabled, false);
  assert.match(menu2.querySelector('[data-cp-pop-row="one"]').textContent, /63%/);
  assert.equal(menu2.querySelector(".cp-pop-tasks"), null);
  activity = { recordIds: ["two"], official: false };
  pollActivity();
  await flush();
  const liveDot = menu2.querySelector('[data-cp-pop-row="two"] .cp-pop-dot');
  assert.equal(liveDot.dataset.inUse, "true");
  assert.equal(menu2.querySelector('[data-cp-pop-row="two"] .cp-pop-tasks').textContent, "任务 ×1");
  // Long tool work outlasts the SSE.
  let taskReads = 0;
  dom.window.__codexPlusModelRouting = { requestClient: () => ({
    async sendRequest(method, params) {
      assert.equal(method, "thread/list");
      assert.equal(params.useStateDbOnly, true);
      taskReads++;
      return { data: [
        { id: "a", model: "cp-pool-a", status: { type: "active" } },
        { id: "b", model: "cp-pool-b", status: { type: "active" } },
        { id: "idle", model: "cp-pool-c", status: { type: "idle" } },
        { id: "official", model: "gpt-test", status: { type: "active" } },
      ] };
    },
  }) };
  activity = { recordIds: [], activeTasks: { two: 2 } };
  for (let n = 0; n < 4; n++) {
    pollActivity();
    await flush();
  }
  assert.equal(taskReads, 1);
  assert.deepEqual(Array.from(calls.filter(c => c.path === "/accounts/activity").at(-1).payload.activeThreads), ["a", "b"]);
  assert.equal(liveDot.dataset.inUse, "true");
  assert.equal(menu2.querySelector('[data-cp-pop-row="two"] .cp-pop-tasks').textContent, "任务 ×2");
  assert.match(menu2.querySelector("[data-cp-pop-detail]").textContent, /任务中 · 研究池 ×2/);
  activity = { recordIds: ["one"], activeTasks: { one: 1 } };
  pollActivity();
  await flush();
  assert.equal(liveDot.dataset.inUse, "false");
  assert.equal(menu2.querySelector('[data-cp-pop-row="two"] .cp-pop-tasks'), null);
  assert.equal(menu2.querySelector('[data-cp-pop-row="one"] .cp-pop-tasks').textContent, "任务 ×1");
  activity = { recordIds: [], activeTasks: {} };
  for (let n = 0; n < 3; n++) {
    pollActivity();
    await flush();
  }
  assert.equal(menu2.querySelector(".cp-pop-tasks"), null);
  assert.equal(calls.filter(call => call.path === "/accounts/usage").length, 6);
  menu2.querySelector("[data-cp-pop-open-accounts]").click();
  await flush(6);
  assert.ok(dom.window.document.getElementById("codex-plus-account-modal"));
  dom.window.close();
});

test("file selection only fills the textarea and import requires the second button", async () => {
  const calls = [];
  const auth = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "a" } });
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/accounts/list") return { status: "ok", accounts: [] };
    if (path === "/accounts/import") return { status: "ok", account: { recordId: "a", accountId: "workspace" } };
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();
  dom.window.document.querySelector("[data-cp-add]").click();
  await flush();
  assert.equal(dom.window.document.querySelector(".cp-import-title")?.textContent, "添加账户");
  assert.equal(dom.window.document.querySelector("[data-cp-view]"), null);
  const fileInput = dom.window.document.querySelector("[data-cp-file]");
  Object.defineProperty(fileInput, "files", {
    configurable: true,
    value: [{ name: "account.txt", text: async () => auth }],
  });
  fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(dom.window.document.querySelector("[data-cp-auth]").value, auth);
  assert.equal(calls.filter((call) => call.path === "/accounts/import").length, 0);
  assert.deepEqual(
    [...dom.window.document.querySelectorAll(".cp-import-actions button")].map((button) => button.textContent),
    ["返回", "选取文件", "导入"],
  );

  dom.window.document.querySelector("[data-cp-import]").click();
  await flush(8);
  const imports = calls.filter((call) => call.path === "/accounts/import");
  assert.equal(imports.length, 1);
  assert.equal(imports[0].payload.authContents, auth);
  assert.equal(dom.window.document.querySelector("[data-cp-add]")?.textContent, "导入 auth.json");
  assert.equal(dom.window.document.querySelector("[data-cp-auth]"), null);
});

test("batch file selection queues multiple auth.json files, validates upfront, and handles partial failures", async () => {
  const calls = [];
  const authA = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "a" } });
  const authB = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "b" } });
  const authBadBackend = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "bad" } });
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/accounts/list") return { status: "ok", accounts: [] };
    if (path === "/accounts/import") {
      if (payload.authContents === authBadBackend) return { status: "failed", message: "令牌格式不受支持" };
      return { status: "ok", account: { recordId: "x", accountId: "workspace" } };
    }
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();
  dom.window.document.querySelector("[data-cp-add]").click();
  await flush();
  const fileInput = dom.window.document.querySelector("[data-cp-file]");
  assert.equal(fileInput.multiple, true);

  // Pick 3 files: 2 valid JSON + 1 invalid JSON
  Object.defineProperty(fileInput, "files", {
    configurable: true,
    value: [
      { name: "a.json", text: async () => authA },
      { name: "broken.json", text: async () => "not-json" },
      { name: "b.json", text: async () => authB },
    ],
  });
  fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await flush(6);
  assert.equal(calls.filter((c) => c.path === "/accounts/import").length, 0);
  assert.equal(dom.window.document.querySelectorAll("[data-cp-batch-row]").length, 3);
  assert.equal(dom.window.document.querySelector("[data-cp-import]").textContent, "批量导入 (2)");

  // Remove the invalid file, then batch import remaining 2 valid files
  dom.window.document.querySelector('[data-cp-batch-remove="1"]').click();
  await flush();
  assert.equal(dom.window.document.querySelectorAll("[data-cp-batch-row]").length, 2);
  dom.window.document.querySelector("[data-cp-import]").click();
  await flush(10);
  const imports = calls.filter((c) => c.path === "/accounts/import");
  assert.equal(imports.length, 2);
  assert.equal(imports[0].payload.authContents, authA);
  assert.equal(imports[1].payload.authContents, authB);
  assert.equal(dom.window.document.querySelector("[data-cp-batch-list]"), null);
  assert.match(dom.window.document.querySelector(".cp-account-status").textContent, /已批量导入 2 个账户/);

  // Partial failure: 1 succeeds, 1 fails backend validation -> keeps only failed file
  dom.window.document.querySelector("[data-cp-add]").click();
  await flush();
  const fileInput2 = dom.window.document.querySelector("[data-cp-file]");
  Object.defineProperty(fileInput2, "files", {
    configurable: true,
    value: [
      { name: "ok.json", text: async () => authA },
      { name: "bad.json", text: async () => authBadBackend },
    ],
  });
  fileInput2.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await flush(6);
  dom.window.document.querySelector("[data-cp-import]").click();
  await flush(10);
  assert.equal(dom.window.document.querySelectorAll("[data-cp-batch-row]").length, 1);
  assert.match(dom.window.document.querySelector('[data-cp-batch-row="0"]').textContent, /bad\.json/);
  assert.match(dom.window.document.querySelector('[data-cp-batch-row="0"]').textContent, /令牌格式不受支持/);
  assert.match(dom.window.document.querySelector(".cp-account-status").textContent, /已导入 1 个账户，1 个失败/);
  dom.window.close();
});

test("account group preview ranks active conversations before weekly quota", async () => {
  const dom = setup(async (path, payload) => {
    if (path === "/accounts/list") return {
      status: "ok",
      accounts: ["a", "b"].map(recordId => ({ recordId, name: "User-" + recordId, email: recordId + "@example.com" })),
      subscription: {
        config: { enabled: true, accountOrder: ["a", "b"], accountPriority: [], models: [] },
        schedulingStates: [{ recordId: "a", activeSessions: 2 }, { recordId: "b", activeSessions: 0 }],
      },
    };
    if (path === "/accounts/usage") return {
      status: "ok", usage: { rate_limit: { secondary_window: {
        used_percent: payload.recordId === "a" ? 10 : 70,
        limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400,
      } } },
    };
    return { status: "ok", models: [] };
  });
  try {
    await flush();
    const { document } = dom.window;
    document.querySelector("[data-codex-plus-account-item]").click();
    await flush(10);
    assert.match(document.querySelector("[data-pool-next]").textContent, /User-b/);
    assert.doesNotMatch(document.querySelector("#codex-plus-account-modal").textContent, /undefined/);
  } finally { dom.window.close(); }
});

test("account management modal unifies pencil rename, schedule groups, fallback rules, and compact single-line rows", async () => {
  const saves = [];
  const renames = [];
  const dom = setup(async (path, payload) => {
    if (path === "/accounts/list") return {
      status: "ok",
      accounts: [
        { recordId: "a", accountId: "w", name: "Alex", alias: "主号", email: "a@example.com", plan: "Plus", active: true },
        { recordId: "b", accountId: "w", name: "Xia", alias: "副号", email: "b@example.com", plan: "Business", active: false },
        { recordId: "c", accountId: "w", name: "Lin", email: "c@example.com", plan: "Plus", active: false },
      ],
      subscription: {
        config: {
          enabled: true,
          autoActivate: false,
          forcePriority: false,
          accountOrder: ["a", "b", "b", "deleted"],
          accountPriority: ["a", "a", "deleted"],
          poolSlots: [],
          accountPriorityExit: {},
          accountTemporary: {},
          accountReserves: {},
          models: [{ modelId: "gpt-5.4", displayName: "GPT-5.4 聚合", visible: true }],
          proxyUrl: "",
        },
        quotaStates: [],
        schedulingStates: [],
        accountStates: [],
        blockedAccounts: [],
      },
    };
    if (path === "/accounts/usage") return {
      status: "ok",
      usage: {
        rate_limit: {
          primary_window: { used_percent: payload.recordId === "a" ? 20 : 10, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 7200 },
          secondary_window: { used_percent: payload.recordId === "a" ? 30 : 15, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400 * 3 },
        },
      },
    };
    if (path === "/accounts/rename") {
      renames.push(structuredClone(payload));
      return { status: "ok", account: { alias: payload.alias || null } };
    }
    if (path === "/api-providers/subscription/save") {
      saves.push(structuredClone(payload));
      return { status: "ok", config: payload, quotaStates: [], accountStates: [], blockedAccounts: [] };
    }
    if (path === "/api-providers/catalog") return { status: "ok", models: [] };
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush(10);

  const modal = dom.window.document.getElementById("codex-plus-account-modal");
  assert.ok(modal);
  // Single page: NO two-tab switcher and NO shared-usage text
  assert.equal(modal.querySelector(".cp-account-tabs"), null);
  assert.equal(modal.querySelector("[data-cp-account-tab]"), null);
  assert.doesNotMatch(modal.textContent, /共享/);
  assert.equal(dom.window.document.getElementById("codex-plus-api-modal"), null);

  // Legacy config materializes as ordered schedule: [Account(a), Group("auto", [b])] + unassigned [c]
  assert.ok(modal.querySelector("[data-pool-enabled]").checked);
  assert.match(modal.querySelector("[data-pool-next]").textContent, /主号 \(Alex\)/);
  assert.equal(modal.querySelector('[data-pool-slot="0"] [data-record-id="a"]') != null, true);
  assert.equal(modal.querySelector('[data-pool-slot="1"][data-group-id="auto"] [data-record-id="b"]') != null, true);
  assert.equal(modal.querySelector('[data-pool-drop-unassigned] [data-record-id="c"]') != null, true);
  // Collapsed rows show compact 5h/周 meters and SVG pencil rename directly on the line
  assert.match(modal.querySelector('[data-cp-meter-slot="a"]').textContent, /80%/);
  assert.ok(modal.querySelector('[data-record-id="c"] [data-cp-rename-start="c"] svg'));
  assert.equal(modal.querySelector('[data-cp-acc-detail="c"]'), null);

  // Pencil inline rename works directly without expanding
  modal.querySelector('[data-cp-rename-start="c"]').click();
  await flush();
  const renameInput = modal.querySelector('[data-cp-rename-input="c"]');
  renameInput.value = "备用号";
  renameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  modal.querySelector('[data-cp-rename-save="c"]').click();
  await flush(6);
  assert.equal(renames.length, 1);
  assert.equal(renames[0].alias, "备用号");
  assert.match(modal.querySelector('[data-record-id="c"] .cp-account-name-line').textContent, /备用号/);

  // Create a new custom automatic group & rename it to "备用组"
  modal.querySelector("[data-pool-new-group]").click();
  await flush(4);
  const groupInput = modal.querySelector("[data-pool-group-rename-input]");
  assert.ok(groupInput);
  const newGroupId = groupInput.dataset.poolGroupRenameInput;
  groupInput.value = "备用组";
  groupInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  modal.querySelector(`[data-pool-group-rename-save="${newGroupId}"]`).click();
  await flush(4);
  assert.match(modal.querySelector(`[data-group-id="${newGroupId}"]`).textContent, /备用组/);

  // Expand account "c", then drag it from the unassigned section into "备用组".
  modal.querySelector('[data-cp-row-toggle="c"]').click();
  await flush(4);
  assert.ok(modal.querySelector('[data-cp-acc-detail="c"]'));
  const dragC = modal.querySelector('[data-drag-account="c"]');
  const dropGroup = modal.querySelector(`[data-group-id="${newGroupId}"] .cp-group-head`);
  dragC.dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
  dropGroup.dispatchEvent(new dom.window.Event("drop", { bubbles: true, cancelable: true }));
  await flush(4);
  assert.equal(modal.querySelector(`[data-group-id="${newGroupId}"] [data-record-id="c"]`) != null, true);

  // Temporary mode remembers the current position. Its condition returns the account there.
  modal.querySelector('[data-cp-row-toggle="a"]').click();
  await flush(4);
  const tempSwitchA = modal.querySelector('[data-pool-temp-switch="a"]');
  tempSwitchA.checked = true;
  tempSwitchA.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await flush(4);
  const shortRemA = modal.querySelector('[data-pool-temp="shortRemainingPercent"][data-pool-temp-account="a"]');
  shortRemA.value = "25";
  shortRemA.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const reserveA = modal.querySelector('[data-pool-reserve="shortTermPercent"][data-pool-reserve-account="a"]');
  reserveA.value = "15";
  reserveA.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

  // Move "auto" group above slot 0 (Account a) by dragging its handle
  const autoHead = modal.querySelector('[data-group-id="auto"] [data-drag-slot]');
  const firstInsert = modal.querySelector('[data-insert="0"]');
  autoHead.dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
  firstInsert.dispatchEvent(new dom.window.Event("drop", { bubbles: true, cancelable: true }));
  await flush(4);

  modal.querySelector(".cp-account-close").click();
  await dom.window.__codexPlusAccounts.flushSaves();
  await flush(6);
  assert.ok(saves.length >= 1);
  const last = saves.at(-1);
  assert.equal(last.poolSlots.length, 3);
  assert.equal(last.poolSlots[0].kind, "group");
  assert.equal(last.poolSlots[0].id, "auto");
  assert.deepEqual(last.poolSlots[0].members, ["b"]);
  assert.deepEqual(last.poolSlots[1], { kind: "account", recordId: "a" });
  assert.equal(last.poolSlots[2].kind, "group");
  assert.equal(last.poolSlots[2].name, "备用组");
  assert.deepEqual(last.poolSlots[2].members, ["c"]);
  assert.equal(last.accountReserves.a.shortTermPercent, 15);
  assert.equal(last.accountTemporary.a.shortRemainingPercent, 25);
  assert.deepEqual(last.accountTemporary.a.fallback, { kind: "position", index: 0 });
  dom.window.close();
});

test("deletes only an inactive saved account after explicit inline confirmation", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/accounts/list") return {
      status: "ok",
      accounts: [
        { recordId: "one", accountId: "workspace", email: "one@example.com", active: true },
        { recordId: "two", accountId: "workspace", email: "two@example.com", active: false },
      ],
    };
    if (path === "/accounts/usage") return { status: "ok", usage: {} };
    if (path === "/accounts/delete") return { status: "ok", recordId: payload.recordId };
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();

  assert.equal(dom.window.document.querySelector('[data-cp-delete="one"]').disabled, true);
  dom.window.document.querySelector('[data-cp-delete="two"]').click();
  await flush();
  assert.equal(calls.filter((call) => call.path === "/accounts/delete").length, 0);
  dom.window.document.querySelector("[data-cp-delete-cancel]").click();
  await flush();
  assert.equal(dom.window.document.querySelector('[data-cp-delete-confirm="two"]'), null);

  dom.window.document.querySelector('[data-cp-delete="two"]').click();
  await flush();
  dom.window.document.querySelector('[data-cp-delete-confirm="two"]').click();
  await flush();

  const deletes = calls.filter((call) => call.path === "/accounts/delete");
  assert.deepEqual(deletes.map((call) => call.payload.recordId), ["two"]);
  assert.equal(dom.window.document.querySelector('[data-record-id="two"]'), null);
  assert.match(dom.window.document.querySelector(".cp-account-status").textContent, /已删除/);
  dom.window.close();
});

test("web login requires inline confirmation and requests the controlled restart", async () => {
  const calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/accounts/list") return { status: "ok", accounts: [] };
    if (path === "/accounts/web-login") return { status: "accepted", message: "正在重启" };
    throw new Error(`unexpected ${path}`);
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();

  dom.window.document.querySelector("[data-cp-web-login]").click();
  await flush();
  assert.equal(calls.filter((call) => call.path === "/accounts/web-login").length, 0);
  dom.window.document.querySelector("[data-cp-web-login-cancel]").click();
  await flush();
  assert.equal(dom.window.document.querySelector("[data-cp-web-login-confirm]"), null);

  dom.window.document.querySelector("[data-cp-web-login]").click();
  await flush();
  dom.window.document.querySelector("[data-cp-web-login-confirm]").click();
  await flush();
  assert.equal(calls.filter((call) => call.path === "/accounts/web-login").length, 1);
  assert.equal(dom.window.document.querySelector("[data-cp-web-login]").textContent, "正在重启…");
  assert.match(dom.window.document.querySelector(".cp-account-status").textContent, /正在重启/);
  dom.window.close();
});

test("temporary toggle shows yellow ghost for group and unassigned origins, hides duplicate quota bars, and auto-returns on toggle off", async () => {
  const saves = [];
  const now = Math.floor(Date.now() / 1000);
  const dom = setup(async (path, payload) => {
    if (path === "/accounts/list") return {
      status: "ok",
      accounts: [
        { recordId: "a", accountId: "w", name: "Alex", alias: "主号", email: "a@example.com", plan: "Plus", active: true },
        { recordId: "b", accountId: "w", name: "Lin", alias: "工作", email: "b@example.com", plan: "Business", active: false },
        { recordId: "c", accountId: "w", name: "Sam", alias: "备用", email: "c@example.com", plan: "Plus", active: false },
      ],
      subscription: {
        config: {
          enabled: true,
          autoActivate: false,
          forcePriority: false,
          accountOrder: ["a", "b"],
          accountPriority: ["a"],
          poolSlots: [
            { kind: "account", recordId: "a" },
            { kind: "group", id: "daily", name: "日常组", members: ["b"] },
          ],
          accountPriorityExit: {},
          accountTemporary: {},
          accountReserves: {},
          models: [],
          proxyUrl: "",
        },
        quotaStates: [], schedulingStates: [], accountStates: [], blockedAccounts: [],
      },
    };
    if (path === "/accounts/usage") return {
      status: "ok",
      usage: {
        credits: { balance: "80" },
        rate_limit_reset_credits: { available_count: 1 },
        rate_limit: {
          primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: now + 3600 },
          secondary_window: { used_percent: 35, limit_window_seconds: 604800, reset_at: now + 86400 * 3 },
        },
      },
    };
    if (path === "/api-providers/subscription/save") {
      saves.push(structuredClone(payload));
      return { status: "ok", config: payload, quotaStates: [], schedulingStates: [], accountStates: [], blockedAccounts: [] };
    }
    return { status: "ok", models: [] };
  });
  try {
    await flush();
    dom.window.document.querySelector("[data-codex-plus-account-item]").click();
    await flush(10);
    const modal = dom.window.document.getElementById("codex-plus-account-modal");

    // Expand "b" inside group "daily": no duplicate .cp-usage-window bars, reserve inputs directly visible (no <details>)
    modal.querySelector('[data-cp-row-toggle="b"]').click();
    await flush(4);
    const detailB = modal.querySelector('[data-cp-acc-detail="b"]');
    assert.equal(detailB.querySelector(".cp-usage-window"), null, "expanded detail must not duplicate 5h/week progress bars");
    assert.equal(detailB.querySelector("details"), null, "reserve inputs should be directly visible without nested details");
    assert.ok(detailB.querySelector('[data-pool-reserve="shortTermPercent"][data-pool-reserve-account="b"]'));

    // Enable temporary on "b" and drag it to top slot 0 -> yellow ghost appears in group "daily"
    const tempB = modal.querySelector('[data-pool-temp-switch="b"]');
    tempB.checked = true;
    tempB.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await flush(4);
    modal.querySelector('[data-drag-account="b"]').dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
    modal.querySelector('[data-insert="0"]').dispatchEvent(new dom.window.Event("drop", { bubbles: true, cancelable: true }));
    await flush(4);
    assert.ok(modal.querySelector('[data-pool-slot="0"] [data-record-id="b"]'));
    assert.ok(modal.querySelector('[data-group-id="daily"] [data-temp-ghost-for="b"]'), "group origin must show yellow ghost");

    // Set a condition so temporary is active, then turn OFF the switch -> must auto-return to group "daily"
    const durB = modal.querySelector('[data-pool-temp="durationMinutes"][data-pool-temp-account="b"]');
    durB.value = "30";
    durB.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(4);
    const tempBOff = modal.querySelector('[data-pool-temp-switch="b"]');
    tempBOff.checked = false;
    tempBOff.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await flush(4);
    assert.ok(modal.querySelector('[data-group-id="daily"] [data-record-id="b"]'), "turning off temporary switch must auto-return to original group");
    assert.equal(modal.querySelector('[data-temp-ghost-for="b"]'), null);

    // Enable temporary on unassigned account "c" and drag it into "daily" -> yellow ghost appears in unassigned section!
    modal.querySelector('[data-cp-row-toggle="c"]').click();
    await flush(4);
    const tempC = modal.querySelector('[data-pool-temp-switch="c"]');
    tempC.checked = true;
    tempC.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await flush(4);
    modal.querySelector('[data-drag-account="c"]').dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
    modal.querySelector('[data-group-id="daily"] .cp-group-head').dispatchEvent(new dom.window.Event("drop", { bubbles: true, cancelable: true }));
    await flush(4);
    assert.ok(modal.querySelector('[data-group-id="daily"] [data-record-id="c"]'));
    assert.ok(modal.querySelector('[data-pool-drop-unassigned] [data-temp-ghost-for="c"]'), "unassigned origin must show yellow ghost");

    // Turn OFF temporary on "c" -> auto-returns to unassigned
    const tempCOff = modal.querySelector('[data-pool-temp-switch="c"]');
    tempCOff.checked = false;
    tempCOff.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await flush(4);
    assert.ok(modal.querySelector('[data-pool-drop-unassigned] [data-record-id="c"]'), "turning off temporary switch must auto-return to unassigned");
    assert.equal(modal.querySelector('[data-temp-ghost-for="c"]'), null);
  } finally { dom.window.close(); }
});

test("invalid JSON preserves the draft and never calls the backend", async () => {
  const calls = [];
  const dom = setup(async (path) => {
    calls.push(path);
    return { status: "ok", accounts: [] };
  });
  await flush();
  dom.window.document.querySelector("[data-codex-plus-account-item]").click();
  await flush();
  dom.window.document.querySelector("[data-cp-add]").click();
  const textarea = dom.window.document.querySelector("[data-cp-auth]");
  textarea.value = "not-json";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  dom.window.document.querySelector("[data-cp-import]").click();
  await flush();
  assert.equal(dom.window.document.querySelector("[data-cp-auth]").value, "not-json");
  assert.match(dom.window.document.querySelector(".cp-account-status").textContent, /有效/);
  assert.equal(calls.filter((path) => path === "/accounts/import").length, 0);
});

const bridgeScript = (
  await readFile(new URL("../assets/bridge.js", import.meta.url), "utf8")
).replace('"__CODEX_PLUS_BINDING_NAME__"', '"codexPlusAccountsBridgeV1"');

function bridgeDom() {
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
    runScripts: "dangerously",
    url: "app://-/index.html",
  });
  return dom;
}

test("bridge fails the promise when the launcher never answers", async () => {
  const dom = bridgeDom();
  const seen = [];
  dom.window.codexPlusAccountsBridgeV1 = (raw) => seen.push(JSON.parse(raw));
  dom.window.eval(coreScript);
  dom.window.eval(bridgeScript);

  await assert.rejects(
    dom.window.codexPlusInvoke("/accounts/list", {}, { timeoutMs: 20 }),
    /请求超时/,
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, "/accounts/list");
  assert.equal(dom.window.__codexPlusPending.size, 0);
});

test("bridge resolves a request when the launcher answers", async () => {
  const dom = bridgeDom();
  let payload = null;
  dom.window.codexPlusAccountsBridgeV1 = (raw) => { payload = JSON.parse(raw); };
  dom.window.eval(coreScript);
  dom.window.eval(bridgeScript);

  const pending = dom.window.codexPlusInvoke("/accounts/list", {});
  await flush();
  assert.equal(payload.path, "/accounts/list");
  assert.equal(dom.window.__codexPlusBridgeResolve(payload.id, { status: "ok" }), true);
  assert.deepEqual(await pending, { status: "ok" });
  assert.equal(dom.window.__codexPlusPending.size, 0);
  assert.equal(dom.window.__codexPlusBridgeResolve(payload.id, { status: "ok" }), false);
});

test("re-injecting the bridge fails requests left over from the dead connection", async () => {
  const dom = bridgeDom();
  dom.window.codexPlusAccountsBridgeV1 = () => {};
  dom.window.eval(coreScript);
  dom.window.eval(bridgeScript);

  const stranded = dom.window.codexPlusInvoke("/accounts/list", {});
  await flush();
  assert.equal(dom.window.__codexPlusPending.size, 1);

  dom.window.eval(coreScript);

  dom.window.eval(bridgeScript);
  await assert.rejects(stranded, /重新连接/);
  assert.equal(dom.window.__codexPlusPending.size, 0);
});

test("fixed subscription API redirects to unified Account Management and saves order & models without switching login", async () => {
  const a="a".repeat(64), b="b".repeat(64), calls=[];
  const models=[{modelId:"gpt-6.2-sol",displayName:"GPT-6.2 Sol",visible:true}];
  const fixed={id:"chatgpt-subscription",kind:"subscription",fixed:true,name:"ChatGPT 订阅",enabled:false,models};
  const subSnapshot={config:{enabled:false,accountOrder:[a,b],accountPriority:[a,b],models,proxyUrl:""},accounts:[{recordId:a,email:"a@example.test"},{recordId:b,email:"b@example.test"}]};
  const dom=setup(async(path,payload)=>{
    calls.push({path,payload:JSON.parse(JSON.stringify(payload||{}))});
    if(path==="/api-providers/list")return {status:"ok",providers:[fixed]};
    if(path==="/api-providers/subscription/get")return {status:"ok",...subSnapshot};
    if(path==="/accounts/list")return {status:"ok",accounts:subSnapshot.accounts,subscription:{config:subSnapshot.config,quotaStates:[],schedulingStates:[],accountStates:[],blockedAccounts:[]}};
    if(path==="/accounts/usage")return {status:"ok",usage:{}};
    if(path==="/api-providers/subscription/save")return {status:"ok",config:{...payload,models:payload.models.map(m=>({...m,displayName:m.displayName || "GPT-6.2 Sol"}))}};
    return {status:"ok",models:[]};
  });
  dom.window.__codexPlusApi.open();await flush();
  assert.equal(dom.window.document.querySelector('[data-api-delete="chatgpt-subscription"]'),null);
  assert.doesNotMatch(dom.window.document.querySelector("[data-api-body]").textContent, /ChatGPT 订阅/);
  dom.window.__codexPlusAccounts.open();await flush(10);
  const modal=dom.window.document.getElementById("codex-plus-account-modal");
  assert.ok(modal);
  assert.equal(modal.querySelector('input[name="apiKey"]'),null);
  assert.equal(modal.querySelector('input[name="baseUrl"]'),null);
  modal.querySelector("[data-pool-models-toggle]").click();await flush(4);
  const aliasInput = () => modal.querySelector('[data-pool-model-name="0"]');
  assert.equal(aliasInput().value,"GPT-6.2 Sol");
  aliasInput().value="Custom name";
  modal.querySelector(`[data-drag-account="${b}"]`).dispatchEvent(new dom.window.Event("dragstart",{bubbles:true}));
  modal.querySelector('[data-insert="0"]').dispatchEvent(new dom.window.Event("drop",{bubbles:true,cancelable:true}));
  await flush(4);
  assert.equal(modal.querySelector('[data-pool-model-name="0"]').value,"Custom name");
  const enabled=modal.querySelector('[data-pool-enabled]');enabled.checked=true;enabled.dispatchEvent(new dom.window.Event("change"));
  await dom.window.__codexPlusAccounts.flushSaves();await flush(6);
  const saved=calls.filter(c=>c.path==="/api-providers/subscription/save").at(-1).payload;
  assert.deepEqual(saved.accountOrder,[b,a]);assert.deepEqual(saved.accountPriority,[b,a]);assert.equal(saved.enabled,true);assert.equal(saved.models[0].displayName,"Custom name");
  assert.equal(calls.some(c=>c.path==="/accounts/switch"),false);
  assert.ok(dom.window.document.querySelector('[data-codex-plus-account-item]'));
  assert.match(modal.textContent,/已自动保存/);
  aliasInput().value = "";
  aliasInput().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await dom.window.__codexPlusAccounts.flushSaves();await flush(6);
  assert.equal(aliasInput().value, "GPT-6.2 Sol");
  dom.window.close();
});

test("subscription account opt-out and failed saves preserve the complete API draft", async () => {
  const a="a".repeat(64),b="b".repeat(64);
  const fixed={id:"chatgpt-subscription",kind:"subscription",name:"ChatGPT 订阅",models:[],enabled:false};
  const subData={config:{enabled:false,accountOrder:[a,b],accountPriority:[a,b],models:[],proxyUrl:"http://127.0.0.1:7897"},accounts:[{recordId:a,email:"a@example.test"},{recordId:b,email:"b@example.test"}],blockedAccounts:[{recordId:a,blocked:true,reason:"凭据失效，请更新"}]};
  let savedPayload=null;
  const dom=setup(async(path,payload)=>{
    if(path==="/api-providers/list")return {status:"ok",providers:[fixed]};
    if(path==="/api-providers/subscription/get")return {status:"ok",...subData};
    if(path==="/accounts/list")return {status:"ok",accounts:subData.accounts,subscription:{config:subData.config,blockedAccounts:subData.blockedAccounts,quotaStates:[],schedulingStates:[],accountStates:[]}};
    if(path==="/accounts/usage")return {status:"ok",usage:{}};
    if(path==="/api-providers/subscription/discover"){assert.deepEqual(JSON.parse(JSON.stringify(payload.accountOrder)),[b]);return {status:"ok",models:[{modelId:"gpt-test",displayName:"gpt-test",visible:true}]};}
    if(path==="/api-providers/subscription/save"){savedPayload=JSON.parse(JSON.stringify(payload));return {status:"failed",message:"账户不存在，请刷新"};}
    return {status:"ok",models:[]};
  });
  dom.window.__codexPlusApi.open();await flush();
  dom.window.__codexPlusAccounts.open();await flush(10);
  const modal=dom.window.document.getElementById("codex-plus-account-modal");
  modal.querySelector(`[data-cp-row-toggle="${a}"]`).click();await flush(4);
  assert.match(modal.textContent,/凭据失效/);
  // Drag account a to unassigned
  modal.querySelector(`[data-drag-account="${a}"]`).dispatchEvent(new dom.window.Event("dragstart",{bubbles:true}));
  modal.querySelector("[data-pool-drop-unassigned]").dispatchEvent(new dom.window.Event("drop",{bubbles:true,cancelable:true}));
  await flush(4);
  modal.querySelector("[data-pool-models-toggle]").click();await flush(4);
  modal.querySelector("[data-pool-discover]").click();await flush(6);
  await dom.window.__codexPlusAccounts.flushSaves();await flush(6);
  assert.match(modal.textContent,/账户不存在/);assert.match(modal.textContent,/gpt-test/);
  assert.equal(savedPayload?.proxyUrl,"http://127.0.0.1:7897");
  dom.window.close();
});

test("subscription controls survive the native input reset and enable discovery after joining", async () => {
  const id = "a".repeat(64), calls = [];
  const dom = setup(async (path, payload) => {
    calls.push({path, payload: structuredClone(payload)});
    if (path === "/api-providers/list") return {status:"ok",providers:[{id:"chatgpt-subscription",kind:"subscription",name:"ChatGPT 订阅",models:[],enabled:false}]};
    if (path === "/api-providers/subscription/get") return {status:"ok",config:{enabled:false,accountOrder:[],models:[],proxyUrl:""},accounts:[{recordId:id,email:"a@example.test"}]};
    if (path === "/accounts/list") return {status:"ok",accounts:[{recordId:id,email:"a@example.test"}],subscription:{config:{enabled:false,accountOrder:[],models:[],proxyUrl:""},quotaStates:[],schedulingStates:[],accountStates:[],blockedAccounts:[]}};
    if (path === "/accounts/usage") return {status:"ok",usage:{}};
    if (path === "/api-providers/subscription/discover") return {status:"ok",models:[{modelId:"gpt-test",displayName:"gpt-test",visible:true}]};
    if (path === "/api-providers/subscription/save") return {status:"ok",config:payload};
    return {status:"ok",models:[]};
  });
  const reset = dom.window.document.createElement("style");
  reset.textContent = 'input,textarea,select,optgroup { appearance:none; background-color:transparent; border-radius:0; }';
  dom.window.document.head.append(reset);
  dom.window.__codexPlusApi.open(); await flush();
  dom.window.__codexPlusAccounts.open(); await flush(10);
  const document = dom.window.document;
  const modal = document.getElementById("codex-plus-account-modal");
  modal.querySelector("[data-pool-models-toggle]").click(); await flush(4);
  assert.equal(modal.querySelector('[data-pool-discover]').disabled, true);
  modal.querySelector('[data-pool-enabled]').click();
  // Drag account from unassigned into schedule slot 0
  modal.querySelector(`[data-drag-account="${id}"]`).dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
  modal.querySelector('[data-insert="0"]').dispatchEvent(new dom.window.Event("drop", { bubbles: true, cancelable: true }));
  await flush(4);
  assert.equal(modal.querySelector('[data-pool-enabled]').checked, true);
  assert.equal(modal.querySelector('[data-pool-discover]').disabled, false);
  modal.querySelector('[data-pool-discover]').click(); await flush(6);
  assert.equal(dom.window.getComputedStyle(modal.querySelector('[data-pool-model-visible="0"]')).appearance, "auto");
  await dom.window.__codexPlusAccounts.flushSaves(); await flush(6);
  const saved = calls.filter(c => c.path === '/api-providers/subscription/save').at(-1).payload;
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.accountOrder, [id]);
  assert.equal(saved.models[0].visible, true);
  dom.window.close();
});

test("account pool uses its native compaction provider for thread starts and subsequent turns", async () => {
  const model={routeId:'cp-pool-test',modelId:'gpt-test',displayName:'账户池 · gpt-test',providerId:'chatgpt-subscription',nativeProviderId:'codex-plus-account-pool'};
  const dom=setup(async()=>({status:'ok',models:[model]}));
  const router=dom.window.__codexPlusModelRouting;
  await router.loadCatalog(true);
  router.setSelectedModel(model.routeId);
  assert.equal(router.state.selectedProvider,'codex-plus-account-pool');
  assert.equal(router.routeParams('thread/start',{model:model.routeId}).modelProvider,'codex-plus-account-pool');
  assert.equal(router.routeParams('turn/start',{model:model.routeId,modelProvider:'codex-plus-account-pool'}).model,model.routeId);
  assert.throws(()=>router.routeParams('turn/start',{model:model.routeId,modelProvider:'openai'}),/先完成 provider 切换/);
  dom.window.close();
});

test("native signed-out heading anchors the new Continue sign-in button", async () => {
  const dom=setupSignedOut(async()=>({status:"ok",accounts:[]}),'<main><h1>登录 ChatGPT</h1><div><button>继续登录</button></div><button>使用其他方式登录</button></main>');
  await flush();assert.equal(dom.window.document.querySelectorAll('[data-codex-plus-signed-out-account]').length,1);dom.window.close();
});

test("signed-out entry follows React text updates but ignores unrelated text churn", async () => {
  const dom=setupSignedOut(async()=>({status:"ok",accounts:[]}),'<main><h1>登录 ChatGPT</h1><div><button>Loading...</button></div></main><section><span>unrelated</span></section>');
  await flush();const button=dom.window.document.querySelector('button');button.firstChild.data='继续登录';await flush();
  assert.equal(dom.window.document.querySelectorAll('[data-codex-plus-signed-out-account]').length,1);
  let scans=0;const original=dom.window.document.querySelectorAll.bind(dom.window.document);dom.window.document.querySelectorAll=selector=>{if(selector==='button,[role="button"]')scans++;return original(selector);};
  for(let i=0;i<100;i++)dom.window.document.querySelector('section span').firstChild.data=String(i);
  await flush();assert.equal(scans,0);dom.window.close();
});

test("native readiness ignores synthetic query rows and recovers only from raw paginated evidence", async t => {
  const id = "cp-pool-astra";
  const model = { routeId: id, modelId: "gpt-6.3-astra", displayName: "Codex/GPT-6.3 Astra", providerId: "chatgpt-subscription", nativeProviderId: "openai" };
  let enabled = true;
  const dom = setup(async path => path === "/api-providers/catalog"
    ? { status: "ok", models: enabled ? [model] : [] }
    : { status: "ok", accounts: [], providers: [] });
  t.after(() => dom.window.close());
  const routing = dom.window.__codexPlusModelRouting;
  const native = { model: id, hidden: true, supportsPersonality: true };
  let mode = "missing";
  const calls = [];
  const client = {
    hostId: "local", requestPromises: new Map(),
    sendRequest(...args) { return this.enqueueRequest(...args); },
    async enqueueRequest(method, params, ...rest) {
      if (method === "model/list") {
        if (!params.includeHidden) return { data: [{ model: "gpt-real", displayName: "GPT-6.2-Sol" }, { model: id }] };
        if (mode === "offline") throw Error("unavailable");
        if (!params.cursor) return { data: [{ model: "gpt-real" }], nextCursor: "two" };
        return { data: mode === "missing" ? [] : [native], nextCursor: mode === "loop" ? "two" : null };
      }
      calls.push({ method, params, rest });
      if (method === "thread/read") return { thread: { id: "old", modelProvider: "openai" } };
      return {};
    },
  };
  routing.installRequestClientForTest(client);
  await routing.loadCatalog(true);
  dom.window.__codexPlusApi.open();
  const status = () => dom.window.document.querySelector("[data-api-model-status]").textContent;
  assert.match(status(), /暂不可用/);
  assert.deepEqual(Array.from(routing.patchModelResult({ models: [id] }).models), []);
  const stale = await client.sendRequest("model/list", {});
  assert.deepEqual(Array.from(stale.data, m => m.model), ["gpt-real"]);
  for (const method of ["thread/start", "thread/fork", "thread/settings/update", "turn/start"]) {
    await assert.rejects(client.sendRequest(method, { threadId: "old", model: id }), /未发送/);
  }
  assert.equal(calls.length, 0);
  mode = "ready";
  const ready = await client.sendRequest("model/list", {});
  assert.equal(ready.data[0].displayName, "GPT-6.2 Sol");
  assert.equal(ready.data[1].displayName, "Codex/GPT-6.3 Astra");
  assert.equal(routing.patchModelResult({ data: [] }).data[0].model, id);
  assert.equal(ready.data[1].hidden, false);
  assert.equal(ready.data[1].supportsPersonality, true);
  assert.equal(native.hidden, true);
  assert.equal(status(), "");
  const signal = new AbortController().signal;
  await client.sendRequest("thread/start", { model: id, allowProviderModelFallback: true }, {}, undefined, null, signal);
  assert.equal(calls.at(-1).params.allowProviderModelFallback, false);
  assert.equal(calls.at(-1).rest.at(-1), signal);
  await client.sendRequest("thread/settings/update", { threadId: "old", model: id });
  for (mode of ["offline", "loop", "missing"]) {
    await assert.rejects(client.sendRequest("turn/start", { threadId: "old" }), /未发送/);
    assert.match(status(), /暂不可用/);
  }
  assert.equal(calls.some(c => c.method === "turn/start"), false);
  mode = "ready";
  await client.sendRequest("turn/start", { threadId: "old", input: [] });
  assert.equal(calls.at(-1).method, "turn/start");
  assert.equal("model" in calls.at(-1).params, false);
  enabled = false;
  await routing.loadCatalog(true);
  await assert.rejects(client.sendRequest("thread/start", { model: id }), /已删除/);
  assert.equal(routing.pendingModels().length, 0);
});

test("pending native aliases appear on retry and a different client cannot reuse their readiness", async t => {
  const model = { routeId: "cp-pool-abc", modelId: "abc", displayName: "ABC", nativeProviderId: "openai" };
  const dom = setup(async () => ({ status: "ok", models: [model] }));
  t.after(() => dom.window.close());
  const routing = dom.window.__codexPlusModelRouting;
  let loaded = false, retry;
  const originalTimeout = dom.window.setTimeout;
  dom.window.setTimeout = (callback, delay, ...args) => {
    if (delay === 1000) { retry = callback; return 1234; }
    return originalTimeout(callback, delay, ...args);
  };
  const client = {
    hostId: "local", requestPromises: new Map(),
    sendRequest(...args) { return this.enqueueRequest(...args); },
    async enqueueRequest(method) {
      assert.equal(method, "model/list");
      return { data: loaded ? [{ model: model.routeId, hidden: true }] : [] };
    },
  };
  const other = { ...client, hostId: "remote", async enqueueRequest(method) {
    assert.equal(method, "model/list");
    return { data: [] };
  } };
  routing.installRequestClientForTest(client);
  await routing.loadCatalog(true);
  assert.equal(routing.pendingModels().length, 1);
  loaded = true;
  retry();
  await flush();
  assert.equal(routing.pendingModels().length, 0);
  routing.installRequestClientForTest(other);
  await assert.rejects(other.sendRequest("thread/start", { model: model.routeId }), /未发送/);
  assert.equal(routing.pendingModels().length, 0);
  assert.deepEqual(Array.from(routing.patchModelResult({ models: [] }).models, m => m.model), [model.routeId]);
});

test("picker separates official and pool entries even with a shared model name and reasoning level", async t => {
  const models = ["GPT-6", "GPT-6 Sol"].map((name, i) => ({
    routeId: `cp-pool-${i}`, displayName: `Codex/${name}`, nativeProviderId: "openai",
  }));
  const dom = setup(async () => ({ status: "ok", models }));
  t.after(() => dom.window.close());
  const routing = dom.window.__codexPlusModelRouting;
  routing.installRequestClientForTest({
    hostId: "local", requestPromises: new Map(), sendRequest() {},
    async enqueueRequest() { return { data: models.map(m => ({ model: m.routeId, hidden: true })) }; },
  });
  await routing.loadCatalog(true);
  const list = routing.patchModelResult({ data: [
    { model: "gpt-6", displayName: "GPT-6" }, { model: "gpt-6-sol", displayName: "gpt-6-sol" },
  ] });
  assert.deepEqual(Array.from(list.data, item => item.displayName),
    ["GPT-6", "GPT-6 Sol", "Codex/GPT-6", "Codex/GPT-6 Sol"]);
  const button = dom.window.document.createElement("button");
  button.setAttribute("role", "option");
  dom.window.document.body.append(button);
  for (const item of list.data.toReversed()) {
    button.textContent = `${item.displayName} 高`;
    button.click();
    assert.equal(routing.selectedModel(), item.model);
  }
});

function apiProfile(id) {
  return { id, name: id, baseUrl: `https://${id}.test/v1`, protocol: "responses", enabled: true, hasApiKey: true, models: [{ modelId: `${id}-model`, displayName: id, visible: true }] };
}

test("late discovery cannot overwrite another provider or submit its data", async () => {
  const discovery = deferred(), saved = [], providers = [apiProfile("api-a"), apiProfile("api-b")];
  const dom = setup(async (path, payload) => {
    if (path === "/api-providers/list") return { status: "ok", providers };
    if (path === "/api-providers/discover") return discovery.promise;
    if (path === "/api-providers/save") { saved.push(payload); return { status: "ok", providers }; }
    return { status: "ok", models: [] };
  });
  dom.window.__codexPlusApi.open(); await flush();
  dom.window.document.querySelector('[data-api-edit="api-a"]').click();
  const oldForm = dom.window.document.querySelector("[data-api-form]");
  dom.window.document.querySelector("[data-api-discover]").click();
  dom.window.document.querySelector("[data-api-back]").click(); await flush();
  dom.window.document.querySelector('[data-api-edit="api-b"]').click();
  discovery.resolve({ status: "ok", models: [{ modelId: "late-a", visible: true }] }); await flush();
  const form = dom.window.document.querySelector("[data-api-form]");
  assert.equal(form.elements.name.value, "api-b");
  assert.equal(form.elements.baseUrl.value, providers[1].baseUrl);
  oldForm.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  assert.equal(saved.length, 0);
  form.dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await flush();
  assert.equal(saved[0].id, "api-b");
  assert.equal(saved[0].name, "api-b");
  assert.equal(saved[0].models[0].modelId, "api-b-model");
  dom.window.close();
});

test("a closed API view ignores both late discovery failures and old list results", async () => {
  const discovery = deferred(), firstList = deferred(); let lists = 0;
  const dom = setup(async (path) => {
    if (path === "/api-providers/list") return ++lists === 1 ? firstList.promise : { status: "ok", providers: [apiProfile("api-current")] };
    if (path === "/api-providers/discover") return discovery.promise;
    return { status: "ok", models: [] };
  });
  dom.window.__codexPlusApi.open(); await flush();
  dom.window.document.querySelector(".cp-api-close").click();
  dom.window.__codexPlusApi.open(); await flush();
  firstList.resolve({ status: "ok", providers: [apiProfile("api-old")] }); await flush();
  assert.equal(dom.window.__codexPlusApi.state.providers[0].id, "api-current");
  dom.window.document.querySelector('[data-api-edit="api-current"]').click();
  dom.window.document.querySelector("[data-api-discover]").click();
  dom.window.document.querySelector(".cp-api-close").click();
  dom.window.__codexPlusApi.open(); await flush();
  dom.window.document.querySelector('[data-api-edit="api-current"]').click();
  discovery.reject(new Error("obsolete error")); await flush();
  assert.equal(dom.window.document.querySelector("[data-api-form]").elements.name.value, "api-current");
  assert.equal(dom.window.__codexPlusApi.state.message, "");
  dom.window.close();
});

test("catalog loads share pending work and ignore an older response after a forced refresh", async () => {
  const requests = [];
  const dom = setup(async (path) => {
    if (path === "/api-providers/catalog") { const request = deferred(); requests.push(request); return request.promise; }
    return { status: "ok" };
  });
  const routing = dom.window.__codexPlusModelRouting;
  const old = routing.loadCatalog(), shared = routing.loadCatalog();
  assert.equal(requests.length, 1);
  const fresh = routing.loadCatalog(true);
  assert.equal(requests.length, 2);
  requests[1].resolve({ status: "ok", models: [] }); await fresh;
  requests[0].resolve({ status: "ok", models: [{ routeId: "cp-deleted", modelId: "old" }] });
  await Promise.all([old, shared]);
  assert.equal(routing.state.catalog.length, 0);
  assert.equal(routing.state.byRoute.has("cp-deleted"), false);
  const olderFailure = routing.loadCatalog(true), newest = routing.loadCatalog(true);
  requests[3].resolve({ status: "ok", models: [{ routeId: "cp-current", modelId: "current" }] }); await newest;
  requests[2].reject(new Error("obsolete catalog failure")); await olderFailure;
  assert.equal(routing.state.byRoute.has("cp-current"), true);
  dom.window.close();
});

test("discovers local requestClient from 0.177.3 Signal Graph familyBindings without a .get() host method", async () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div id="root"></div></body></html>`, {
    runScripts: "dangerously",
    url: "app://-/index.html",
  });
  dom.window.codexPlusInvoke = async (path) => (
    path === "/api-providers/catalog" ? { status: "ok", models: [] } : { status: "ok" }
  );
  const localClient = {
    hostId: "local",
    requestPromises: new dom.window.Map(),
    async sendRequest(method) {
      if (method === "model/list") return { data: [{ slug: "gpt-6.3-astra", displayName: "GPT-6.3 Astra" }] };
      return {};
    },
    async enqueueRequest(method, params) {
      return this.sendRequest(method, params);
    },
  };
  const durableClient = {
    hostId: "durable",
    requestPromises: new dom.window.Map(),
    async sendRequest() { return {}; },
    async enqueueRequest() { return {}; },
  };
  const familyMap = new dom.window.Map([
    ["local", { value: { latest: () => localClient } }],
    ["durable", { value: { latest: () => durableClient } }],
  ]);
  const familyBindings = new dom.window.Map([[{ kind: "request-client-family" }, familyMap]]);
  const queryClient = {
    getQueryCache: () => ({ findAll: () => [] }),
    setQueryData: () => {},
  };
  // Signal Graph scope node: has node.familyBindings + node.queryClient, NO .get() method.
  const scopeNode = {
    chain: {},
    node: { familyBindings, queryClient },
    parent: null,
  };
  const rootEl = dom.window.document.getElementById("root");
  rootEl.__reactContainer$test = {
    memoizedState: { memoizedState: { current: scopeNode }, next: null },
    child: null,
    sibling: null,
  };

  dom.window.eval(coreScript);
  dom.window.eval(routingScript);
  await flush();

  const routing = dom.window.__codexPlusModelRouting;
  assert.equal(routing.requestClient("local"), localClient);
  assert.equal(routing.requestClient("durable"), durableClient);
  dom.window.close();
});

test("native heartbeat skips discovery without a legacy manager and preserves probe checks", async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: "dangerously", url: "app://-/index.html" });
  try {
    const w = dom.window;
    const native = { routeId: "cp-test", nativeProviderId: "openai" };
    let models = [native], reads = 0, probes = 0, yields = 0, now = 0;
    w.codexPlusInvoke = async () => ({ models });
    w.scheduler = { async yield() { yields++; } };
    w.performance.now = () => now++;
    const client = {
      hostId: "local", requestPromises: new w.Map(),
      async enqueueRequest() { probes++; return { data: [{ model: "cp-test" }] }; },
      sendRequest(...args) { return this.enqueueRequest(...args); },
    };
    const entries = new w.Map();
    for (let i = 0; i < 2048; i++) entries.set(i, { value: { latest() { reads++; return i === 2047 ? client : null; } } });
    const bindings = new w.Map([[{}, entries]]);
    const root = w.document.getElementById("root");
    let tree = null;
    for (let i = 0; i < 500; i++) tree = { memoizedProps: { value: { node: { familyBindings: bindings } } }, child: tree };
    root.__reactContainer$test = tree;
    w.eval(coreScript);
    w.eval(routingScript);
    const routing = w.__codexPlusModelRouting;
    await Promise.all([routing.install(), routing.install()]);
    assert.ok(yields > 0);
    assert.equal(reads, 2048);
    assert.equal(probes, 1);
    assert.equal(routing.health().managerReady, false);
    assert.equal(routing.health().ready, true);
    for (let i = 0; i < 20; i++) await routing.install();
    assert.equal(reads, 2048);
    assert.equal(probes, 1);
    routing.state.modelProbe = false;
    assert.equal(routing.health().ready, false);
    assert.equal(await routing.install(), true);
    assert.equal(probes, 2);
    assert.equal(reads, 2048);

    models = [native, { routeId: "cp-old", nativeProviderId: "codex-plus-api" }];
    await routing.loadCatalog(true);
    assert.equal(routing.health().ready, false);
    entries.set("late", { value: { requestClient: client, clearPrewarmedThreads() {}, forkConversationFromLatest() {} } });
    assert.equal(await routing.install(), true);
    assert.equal(routing.health().managerReady, true);
  } finally { dom.window.close(); }
});

test("failed model probes rediscover a replaced local client without trusting cached routes", async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: "dangerously", url: "app://-/index.html" });
  try {
    const w = dom.window;
    const model = { routeId: "cp-pool-test", nativeProviderId: "openai" };
    w.codexPlusInvoke = async () => ({ models: [model] });
    let reads = 0;
    const client = (ok) => ({
      hostId: "local", requestPromises: new w.Map(),
      sendRequest(...args) { return this.enqueueRequest(...args); },
      async enqueueRequest(method) {
        assert.equal(method, "model/list");
        if (!ok) throw Error("Timeout");
        return { data: [{ model: model.routeId }] };
      },
    });
    let active = client(false);
    const entries = new w.Map([["client", { value: { latest() { reads++; return active; } } }]]);
    const familyBindings = new w.Map([[{}, entries]]);
    w.document.getElementById("root").__reactContainer$test = { memoizedProps: { value: { familyBindings } } };
    w.eval(coreScript);
    w.eval(routingScript);
    const routing = w.__codexPlusModelRouting;
    await routing.install();
    assert.equal(routing.health().ready, false);
    assert.equal(routing.pendingModels().length, 1);
    active = client(true);
    await routing.loadCatalog(true);
    assert.equal(routing.pendingModels().length, 1);
    assert.equal(await routing.install(), true);
    assert.equal(routing.requestClient(), active);
    assert.equal(routing.pendingModels().length, 0);
    await routing.install();
    assert.equal(reads, 2);
  } finally { dom.window.close(); }
});

test("a remote-only binding cannot satisfy a local model probe", async () => {
  const dom = setup(async () => ({ models: [] }));
  try {
    const w = dom.window;
    const root = w.document.createElement("div");
    root.id = "root";
    w.document.body.prepend(root);
    let probes = 0;
    const remote = { hostId: "remote", requestPromises: new w.Map(), enqueueRequest() {}, sendRequest() { probes++; return { data: [] }; } };
    root.__reactContainer$test = { memoizedProps: { value: remote } };
    await flush();
    const routing = w.__codexPlusModelRouting;
    await routing.install();
    assert.equal(routing.requestClient("remote"), remote);
    assert.equal(probes, 0);
    assert.equal(routing.health().ready, false);
  } finally { dom.window.close(); }
});

test("model discovery ignores RPC stubs and finds the local client in a parent context", async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: "dangerously", url: "app://-/index.html" });
  const w = dom.window;
  try {
    const native = { routeId: "cp-pool-test", displayName: "Codex/GPT Test", nativeProviderId: "openai" };
    w.codexPlusInvoke = async () => ({ models: [native] });
    let writes = 0;
    const stub = new Proxy({}, {
      get: () => new Proxy(() => {}, { get: () => () => {} }),
      set() { writes++; throw Error("Can't assign properties on RPC stubs."); }
    });
    const client = {
      hostId: "local", requestPromises: new w.Map(),
      async enqueueRequest() { return { data: [{ model: native.routeId }] }; },
      sendRequest(...args) { return this.enqueueRequest(...args); },
    };
    const bindings = new w.Map([[{}, new w.Map([["local", { value: { latest: () => ({ requestClient: client }) } }]])]]);
    const node = { familyBindings: new w.Map(), parent: { familyBindings: bindings } };
    w.document.getElementById("root").__reactContainer$test = {
      memoizedProps: { value: stub },
      dependencies: { firstContext: { memoizedValue: { node } } },
    };
    w.eval(coreScript);
    w.eval(routingScript);
    const routing = w.__codexPlusModelRouting;
    await routing.install();
    assert.equal(writes, 0);
    assert.equal(routing.requestClient("local"), client);
    assert.equal(routing.health().ready, true);
    assert.equal(routing.pendingModels().length, 0);
    const menu = routing.patchModelResult({ data: [{ model: "gpt-test" }] });
    assert.ok(menu.data.some(row => row.model === native.routeId));
  } finally { w.close(); }
});

test("model test reopens a running job and rescores locally without starting another", async () => {
  let active = false;
  const calls = [];
  const row = {
    modelId: "requested", status: "ok", successfulProbes: 3, effort: "low",
    probes: [{ reportedModel: "server-name", validNumbers: 300 }],
    dubiasFingerprint: {
      method: "shared-detector-v2", bankSize: 88, status: "RANKED", model: "candidate",
      stable: false, hits: 1, expectedModelMatch: false,
      rounds: [{candidates: [{model:"candidate",probability:0.98}],dropOne:["candidate","other","candidate"]}],
    },
  };
  const dom = setup(async (path, payload) => {
    calls.push({path, payload});
    if (path === "/accounts/list") return { accounts: [{recordId:"a".repeat(64), name:"Seat"}] };
    if (path === "/api-providers/subscription/get") return {config:{models:[{modelId:"requested"}]}};
    if (path === "/model-test/history") return {
      running:active ? [{jobId:"j"}] : [],
      history:[{jobId:"j",completedAt:1,targetCount:1,rounds:1,canRescore:true},{jobId:"old",completedAt:0,targetCount:1}],
    };
    if (path === "/model-test/start") { active = true; return {jobId:"j"}; }
    if (path === "/model-test/status") return {state:"running",done:2,total:9};
    if (path === "/model-test/rescore") return {completedAt:1,result:{results:[row]}};
    if (path === "/model-test/detail") return {completedAt:0,result:{results:[{modelId:"old",status:"ok",dubiasFingerprint:{model:"prior",method:"legacy"}}]}};
    return {};
  });
  try {
    await flush();
    const el = selector => dom.window.document.querySelector(selector);
    const open = async () => { el("[data-codex-plus-model-test-item]").click(); await flush(6); };
    await open();
    el("[data-test-select-sources]").click();
    el("[data-test-select-all]").click();
    el("[data-test-clear-sources]").click();
    assert.equal(el("[data-test-source]").checked,false);
    assert.equal(el("[data-test-run]").disabled,true);
    el("[data-test-select-sources]").click();
    el("[data-test-select-all]").click();
    for (const [selector,value] of [["[data-test-effort]","low"],["[data-test-rounds]","3"]]) {
      el(selector).value = value;
      el(selector).dispatchEvent(new dom.window.Event("change"));
    }
    el("[data-test-run]").click();
    await flush();
    const sent = calls.find(c => c.path === "/model-test/start").payload;
    assert.equal(sent.effort,"low");
    assert.equal(sent.rounds,3);
    el(".cp-api-close").click();
    await open();
    assert.match(el("[data-test-status]").textContent,/2\/9/);
    assert.equal(el("[data-test-run]").disabled,true);
    active = false;
    el(".cp-api-close").click();
    await open();
    assert.equal(el("[data-test-rescore=old]"),null);
    el("[data-test-detail=old]").click();
    await flush();
    assert.match(el(".cp-model-test-result").textContent,/旧版记录/);
    el("[data-test-rescore=j]").click();
    await flush();
    assert.match(el(".cp-model-test-result").textContent,/请求 requested.*返回 server-name/s);
    assert.match(el(".cp-model-test-result").textContent,/指纹首选 candidate.*98.00%.*排名对样本敏感/s);
    assert.equal(calls.filter(c => c.path === "/model-test/start").length,1);
    assert.equal(calls.some(c => c.path === "/model-test/run"),false);
  } finally { dom.window.close(); }
});

test("model test only offers assigned models shared by selected seats", async () => {
  const dom = setup(async (path) => {
    if (path === "/api-providers/list") return { status: "ok", providers: [] };
    if (path === "/api-providers/subscription/get") return { status: "ok", config: {
      modelAccounts: { astra: ["a"] },
      models: ["astra", "luna"].map((modelId) => ({ modelId, visible: true })),
    } };
    if (path === "/accounts/list") return { status: "ok", accounts: [{ recordId: "a" }, { recordId: "b" }] };
    return { status: "ok" };
  });
  try {
    await flush();
    const doc = dom.window.document;
    doc.querySelector("[data-codex-plus-model-test-item]").click();
    await flush(6);
    doc.querySelector("[data-test-source]").click();
    assert.equal(doc.querySelectorAll("[data-test-model]").length, 2);
    doc.querySelector("[data-test-select-sources]").click();
    assert.equal(doc.querySelectorAll("[data-test-model]").length, 1);
    assert.match(doc.querySelector("[data-test-model]").parentElement.textContent, /luna/);
  } finally { dom.window.close(); }
});
