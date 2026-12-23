import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const coreScript = await readFile(new URL("../assets/core.js", import.meta.url), "utf8");
const rendererScript = await readFile(new URL("../assets/renderer.js", import.meta.url), "utf8");
const apiScript = await readFile(new URL("../assets/api-providers.js", import.meta.url), "utf8");
const flush = async (times = 6) => { for (let i = 0; i < times; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

async function setupAccounts(config = {}, quotaStates = [], usages = {}, schedulingStates = [], accountStates = []) {
  const saves = [];
  const baseConfig = {
    enabled: true,
    accountPriority: ["a", "b"],
    accountOrder: ["a", "b"],
    poolSlots: [],
    models: [],
    proxyUrl: "",
    accountReserves: {},
    accountTemporary: {},
    accountPriorityExit: {},
    ...config,
  };
  const accountIds = [...new Set(["a", "b", ...(baseConfig.accountOrder || [])])];
  const accounts = accountIds.map(recordId => ({ recordId, email: `${recordId}@example.test` }));
  const dom = new JSDOM("<!doctype html><html><head><style>input { appearance:none }</style></head><body></body></html>", { runScripts: "dangerously", url: "app://-/index.html" });
  dom.window.codexPlusInvoke = async (path, payload) => {
    if (path === "/accounts/list") return {
      status: "ok",
      accounts,
      subscription: { config: baseConfig, quotaStates, schedulingStates, accountStates, blockedAccounts: [] },
    };
    if (path === "/accounts/usage") return { status: "ok", usage: usages[payload.recordId] };
    if (path === "/api-providers/subscription/save") {
      saves.push(structuredClone(payload));
      return { status: "ok", config: payload, quotaStates: [], schedulingStates, accountStates: [], blockedAccounts: [] };
    }
    return { status: "ok", models: [] };
  };
  dom.window.eval(coreScript);
  dom.window.eval(rendererScript);
  dom.window.__codexPlusAccounts.open();
  await flush(10);
  const doc = dom.window.document;
  const expand = async (id) => {
    const row = doc.querySelector(`[data-cp-row-toggle="${id}"]`);
    if (row && row.getAttribute("aria-expanded") !== "true") {
      row.click();
      await flush(4);
    }
  };
  const input = (id, key) => doc.querySelector(`[data-pool-reserve-account="${id}"][data-pool-reserve="${key}"]`);
  const set = async (id, key, value) => {
    await expand(id);
    const node = input(id, key);
    node.value = value;
    node.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  const dragAccountTo = async (id, selector) => {
    doc.querySelector(`[data-drag-account="${id}"]`).dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
    doc.querySelector(selector).dispatchEvent(new dom.window.Event("drop", { bubbles: true, cancelable: true }));
    await flush(4);
  };
  return { dom, saves, expand, input, set, dragAccountTo };
}

test("API overview reflects poolSlots groups and standalone order and routes configuration to Account Management", async () => {
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", { runScripts: "dangerously", url: "app://-/index.html" });
  const resetSec = Math.floor(Date.UTC(2026, 10, 19, 10, 31, 0) / 1000);
  const config = {
    enabled: true,
    accountOrder: ["e", "deleted", "d", "c", "a", "a"],
    accountPriority: ["deleted", "e", "e", "d"],
    poolSlots: [
      { kind: "account", recordId: "deleted" },
      { kind: "account", recordId: "e" },
      { kind: "account", recordId: "e" },
      { kind: "account", recordId: "d" },
      { kind: "group", id: "daily", name: "日常组", members: ["c", "deleted", "a", "a", "e"] },
    ],
    models: [],
    proxyUrl: "",
  };
  const accounts = ["a", "b", "c", "d", "e"].map(recordId => ({ recordId, email: `${recordId}@example.test` }));
  dom.window.codexPlusInvoke = async (path) => {
    if (path === "/api-providers/list") return { status: "ok", providers: [{ id: "chatgpt-subscription", kind: "subscription", name: "ChatGPT 订阅", enabled: true, models: [] }] };
    if (path === "/api-providers/subscription/get") return { status: "ok", config, accounts, quotaStates: [], schedulingStates: [] };
    if (path === "/accounts/list") return { status: "ok", accounts, subscription: { config, quotaStates: [], schedulingStates: [], accountStates: [], blockedAccounts: [] } };
    if (path === "/accounts/usage") return {
      status: "ok",
      usage: {
        rate_limit: {
          primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: resetSec },
          secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: resetSec + 86400 },
        },
      },
    };
    return { status: "ok", models: [] };
  };
  try {
    dom.window.eval(coreScript);
    dom.window.eval(rendererScript);
    dom.window.eval(apiScript);
    dom.window.__codexPlusApi.open();
    await flush(10);
    const { document } = dom.window;
    assert.equal(document.querySelector("[data-api-sub-overview]"), null);
    assert.doesNotMatch(document.querySelector("[data-api-body]").textContent, /ChatGPT 订阅/);
    dom.window.__codexPlusAccounts.open();
    await flush(10);
    assert.ok(document.getElementById("codex-plus-account-modal"));
  } finally { dom.window.close(); }
});

test("auto activation defaults off, persists through reorder and saves explicit opt-in", async () => {
  const { dom, saves, dragAccountTo } = await setupAccounts();
  try {
    const doc = dom.window.document;
    doc.querySelector("[data-pool-advanced-toggle]").click();
    await flush(4);
    const toggle = () => doc.querySelector("[data-pool-auto-activate]");
    assert.match(toggle().closest("label").textContent, /5h 和每周计时.*当前账户.*极短消息/);
    assert.equal(toggle().checked, false);
    toggle().checked = true;
    toggle().dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await dragAccountTo("b", '[data-insert="0"]');
    assert.equal(toggle().checked, true);
    assert.doesNotMatch(doc.body.textContent, /UTC\+8|HTTP 代理/);
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(6);
    assert.equal(saves.at(-1).autoActivate, true);
  } finally { dom.window.close(); }
});

test("auto activation can be disabled from an enabled configuration", async () => {
  const { dom, saves } = await setupAccounts({ autoActivate: true });
  try {
    const doc = dom.window.document;
    doc.querySelector("[data-pool-advanced-toggle]").click();
    await flush(4);
    const toggle = doc.querySelector("[data-pool-auto-activate]");
    assert.equal(toggle.checked, true);
    toggle.click();
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(6);
    assert.equal(saves.at(-1).autoActivate, false);
  } finally { dom.window.close(); }
});

test("legacy configs leave reserve inputs blank and each account saves independent thresholds", async () => {
  const { dom, saves, expand, input, set, dragAccountTo } = await setupAccounts();
  try {
    await expand("a");
    assert.equal(input("a", "shortTermPercent").value, "");
    await set("a", "shortTermPercent", "21");
    await set("a", "longTermPercent", "30");
    await set("b", "longTermPercent", "0");
    await dragAccountTo("b", '[data-insert="0"]');
    assert.equal(input("a", "shortTermPercent").value, "21");
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(6);
    assert.deepEqual(saves.at(-1).accountOrder, ["b", "a"]);
    assert.deepEqual(saves.at(-1).accountPriority, ["b", "a"]);
    assert.deepEqual(saves.at(-1).accountReserves, { a: { shortTermPercent: 21, longTermPercent: 30 }, b: { longTermPercent: 0 } });
  } finally { dom.window.close(); }
});

test("clearing a threshold disables it and moving an account to unassigned preserves its settings", async () => {
  const { dom, saves, input, set, dragAccountTo } = await setupAccounts({
    accountReserves: { a: { shortTermPercent: 21, longTermPercent: 35 }, deleted: { longTermPercent: 90 } },
  });
  try {
    await set("a", "shortTermPercent", "");
    await dragAccountTo("a", "[data-pool-drop-unassigned]");
    assert.equal(input("a", "longTermPercent").disabled, true);
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(6);
    assert.deepEqual(saves.at(-1).accountOrder, ["b"]);
    assert.deepEqual(saves.at(-1).accountReserves, { a: { shortTermPercent: null, longTermPercent: 35 } });
  } finally { dom.window.close(); }
});

test("invalid reserve percentages are blocked before any save and valid edits survive retry", async () => {
  const { dom, saves, set } = await setupAccounts();
  try {
    for (const value of ["-1", "101", "20.5"]) {
      await set("a", "shortTermPercent", value);
      await dom.window.__codexPlusAccounts.flushSaves();
      await flush(4);
      assert.equal(saves.length, 0);
    }
    await set("a", "shortTermPercent", "100");
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(4);
    assert.equal(saves.at(-1).accountReserves.a.shortTermPercent, 100);
  } finally { dom.window.close(); }
});

test("reserve status is rendered separately from cooldown timestamps", async () => {
  const { dom, expand } = await setupAccounts(
    { accountReserves: { a: { longTermPercent: 21 } } },
    [{ recordId: "a", status: "reserved", reason: "长期额度剩余 21.0% ≤ 保留 21%" }],
  );
  try {
    await expand("a");
    const doc = dom.window.document;
    const text = doc.querySelector("[data-cp-body]").textContent;
    assert.match(text, /长期额度剩余 21.0% ≤ 保留 21%/);
    assert.doesNotMatch(text, /Invalid Date|undefined：/);
    doc.querySelector("[data-pool-advanced-toggle]").click();
    await flush(4);
    doc.querySelector("[data-pool-auto-activate]").click();
    await dom.window.__codexPlusAccounts.flushSaves();
    await flush(6);
    assert.doesNotMatch(doc.querySelector("[data-cp-body]").textContent, /长期额度剩余 21.0%/);
  } finally { dom.window.close(); }
});

test("every subscription change is saved automatically without a save button and flushes on close", async () => {
  const { dom, saves, set, dragAccountTo } = await setupAccounts();
  try {
    const doc = dom.window.document;
    assert.equal(doc.querySelector("[data-sub-save]"), null);
    await dragAccountTo("b", '[data-insert="0"]');
    await flush(6);
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].accountOrder, ["b", "a"]);
    assert.match(doc.querySelector("[data-cp-pool-save-state]").textContent, /已自动保存/);
    await set("a", "shortTermPercent", "15");
    await flush(2);
    assert.equal(saves.length, 1, "typing is debounced");
    doc.querySelector(".cp-account-close").click();
    await flush(6);
    assert.equal(saves.length, 2);
    assert.equal(saves[1].accountReserves.a.shortTermPercent, 15);
  } finally { dom.window.close(); }
});

test("external API edits save automatically and delete uses inline confirmation", async () => {
  const saves = [];
  const deletes = [];
  let providers = [];
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { runScripts: "dangerously", url: "app://-/index.html" });
  dom.window.codexPlusInvoke = async (path, payload) => {
    if (path === "/api-providers/list") return { status: "ok", providers };
    if (path === "/api-providers/save") {
      saves.push(structuredClone(payload));
      const id = payload.id || "p1";
      providers = [{ id: "concurrent", name: "Other", baseUrl: "https://other.test/v1", protocol: "responses", enabled: true, models: [] }, { id, name: payload.name, baseUrl: payload.baseUrl, protocol: payload.protocol, enabled: payload.enabled, hasApiKey: true, models: [] }];
      return { status: "ok", providerId: id, providers };
    }
    if (path === "/api-providers/delete") {
      deletes.push(payload.providerId);
      providers = providers.filter(p => p.id !== payload.providerId);
      return { status: "ok", providers };
    }
    return { status: "ok", models: [] };
  };
  try {
    dom.window.eval(coreScript);
    dom.window.eval(apiScript);
    dom.window.__codexPlusApi.open(); await flush();
    dom.window.document.querySelector("[data-api-new]").click();
    const field = (name) => dom.window.document.querySelector(`[data-api-form] [name="${name}"]`);
    const type = (name, value) => { field(name).value = value; field(name).dispatchEvent(new dom.window.Event("input", { bubbles: true })); };
    type("name", "Demo");
    await dom.window.__codexPlusApi.flushSaves();
    assert.equal(saves.length, 0, "a new API waits for name, URL and key");
    type("baseUrl", "https://example.test/v1");
    type("apiKey", "sk-test");
    await dom.window.__codexPlusApi.flushSaves(); await flush();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].id, null);
    type("name", "Demo 2");
    await dom.window.__codexPlusApi.flushSaves(); await flush();
    assert.equal(saves.length, 2);
    assert.equal(saves[1].id, "p1", "later edits update the created API instead of creating another");
    assert.equal(saves[1].name, "Demo 2");
    assert.equal(dom.window.document.querySelector('[data-api-form] button[type="submit"]'), null);

    // Return to list and test inline delete confirmation
    dom.window.document.querySelector("[data-api-back]").click();
    await flush();
    dom.window.document.querySelector('[data-api-delete="p1"]').click();
    assert.equal(deletes.length, 0);
    dom.window.document.querySelector('[data-api-delete-confirm="p1"]').click();
    await flush();
    assert.deepEqual(deletes, ["p1"]);
  } finally { dom.window.close(); }
});

test("automatic group ranks weekly quotas, previews new sessions and keeps exhausted standalone slots", async () => {
  const now = Math.floor(Date.now() / 1000);
  const usage = (short, week, days) => ({ rate_limit: {
    primary_window: { used_percent: short, limit_window_seconds: 18000, reset_at: now + 3600 },
    secondary_window: { used_percent: week, limit_window_seconds: 604800, reset_at: now + days * 86400 },
  } });
  const { dom, dragAccountTo } = await setupAccounts({ accountPriority: [] }, [], { a: usage(20, 40, 1), b: usage(10, 20, 4) });
  try {
    const doc = dom.window.document;
    const next = () => doc.querySelector("[data-pool-next]").textContent;
    assert.match(next(), /a@example.test/);
    assert.match(next(), /小组/);
    assert.match(doc.querySelector('[data-pool-routing="a"]').textContent, /60.0%\/天/);
    await dragAccountTo("b", '[data-insert="0"]');
    assert.match(next(), /b@example.test/);
    assert.match(next(), /顺序位 #1/);
  } finally { dom.window.close(); }

  const exhausted = await setupAccounts({ accountPriority: ["b"] }, [], { a: usage(20, 40, 1), b: usage(100, 20, 4) });
  try {
    assert.match(exhausted.dom.window.document.querySelector("[data-pool-next]").textContent, /a@example.test/);
    assert.match(exhausted.dom.window.document.querySelector('[data-pool-routing="b"]').textContent, /额度耗尽/);
  } finally { exhausted.dom.window.close(); }
});

test("short reserve excludes a weekly-only account from the next-session preview", async () => {
  const week = { used_percent: 12, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400 };
  const { dom, set } = await setupAccounts({}, [], {
    a: { rate_limit: { primary_window: week } },
    b: { rate_limit: { primary_window: week } },
  });
  try {
    const doc = dom.window.document;
    const next = () => doc.querySelector("[data-pool-next]").textContent;
    assert.match(next(), /a@example.test/);
    await set("a", "shortTermPercent", "50");
    assert.match(next(), /b@example.test/);
    assert.match(doc.querySelector('[data-pool-routing="a"]').textContent, /额度待确认/);
    await set("a", "shortTermPercent", "");
    assert.match(next(), /a@example.test/);
  } finally { dom.window.close(); }
});

test("new session preview prefers fewer active conversations over a higher weekly score", async () => {
  const now = Math.floor(Date.now() / 1000);
  const usage = days => ({ rate_limit: {
    secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: now + days * 86400 },
  } });
  const { dom } = await setupAccounts({ accountPriority: [] }, [], { a: usage(1), b: usage(4) },
    [{ recordId: "a", activeSessions: 2 }, { recordId: "b", activeSessions: 1 }]);
  try {
    const { document } = dom.window;
    assert.match(document.querySelector("[data-pool-next]").textContent, /b@example.test/);
    assert.match(document.querySelector('[data-pool-routing="a"]').textContent, /2 个活跃对话/);
    assert.doesNotMatch(document.body.textContent, /undefined/);
  } finally { dom.window.close(); }
});

test("one shared picker limits a model to one seat and edits mixed selections without changing other models or order", async () => {
  const models = [
    { modelId: "astra", displayName: "Astra", visible: true },
    { modelId: "luna", displayName: "Luna", visible: true },
  ];
  const { dom, saves, dragAccountTo } = await setupAccounts({ models, accountOrder: ["b", "a", "c"], accountPriority: ["b", "a", "c"] });
  try {
    const find = (selector) => dom.window.document.querySelector(selector);
    const save = async () => {
      await dom.window.__codexPlusAccounts.flushSaves();
      await flush(4);
      return saves.at(-1);
    };
    find("[data-pool-advanced-toggle]").click();
    assert.equal(find("[data-model-picker]"), null);
    find('[data-pool-model-account="a"]').click();
    assert.equal(find("[data-model-seat]:checked").dataset.modelSeat, "a");
    assert.equal(find('[data-pool-model-visible="0"]').checked, true);
    assert.equal(saves.length, 0);
    find('[data-model-only="0"]').click();
    const first = await save();
    assert.deepEqual(first.modelAccounts, { astra: ["a"] });
    assert.deepEqual(first.accountOrder, ["b", "a", "c"]);
    assert.equal(first.models[1].visible, true);
    find('[data-model-seat="b"]').click();
    assert.equal(find('[data-pool-model-visible="0"]').indeterminate, true);
    find('[data-pool-model-visible="0"]').click();
    find('[data-pool-model-visible="1"]').click();
    assert.deepEqual((await save()).modelAccounts, { astra: ["a", "b"], luna: ["c"] });
    find("[data-model-clear]").click();
    assert.equal(find('[data-pool-model-visible="0"]').disabled, true);
    find("[data-model-all]").click();
    find('[data-pool-model-name="1"]').value = "Custom";
    await dragAccountTo("c", '[data-insert="0"]');
    const final = await save();
    assert.deepEqual(final.accountOrder, ["c", "b", "a"]);
    assert.deepEqual(final.modelAccounts, { astra: ["a", "b"], luna: ["c"] });
    assert.equal(final.models[1].displayName, "Custom");
    find("[data-pool-models-toggle]").click();
    assert.equal(find("[data-model-picker]"), null);
    assert.ok(find("[data-pool-advanced]"));
  } finally { dom.window.close(); }
});

test("model assignment survives an absent seat, removing the last seat and assigning an unpooled account", async () => {
  const { dom, saves } = await setupAccounts({
    accountOrder: ["a"], accountPriority: ["a"],
    models: [{ modelId: "astra", displayName: "Astra", visible: true }],
    modelAccounts: { astra: ["a", "deleted"] },
  });
  try {
    const find = (selector) => dom.window.document.querySelector(selector);
    find('[data-pool-model-account="a"]').click();
    find('[data-pool-model-visible="0"]').click();
    await dom.window.__codexPlusAccounts.flushSaves();
    assert.deepEqual(saves.at(-1).modelAccounts, { astra: [] });
    assert.equal(saves.at(-1).models[0].visible, false);
    find('[data-pool-model-account="b"]').click();
    assert.equal(find('[data-pool-model-visible="0"]').checked, false);
    find('[data-pool-model-visible="0"]').click();
    await dom.window.__codexPlusAccounts.flushSaves();
    assert.deepEqual(saves.at(-1).modelAccounts, { astra: ["b"] });
    assert.deepEqual(saves.at(-1).accountOrder, ["a"]);
    assert.match(find("[data-pool-next]").textContent, /暂无可调度模型/);
  } finally { dom.window.close(); }
});

test("Astra quick checks are manual, cover every saved account and never infer from generic errors", async () => {
  const { dom, saves } = await setupAccounts({
    accountOrder: ["a", "c"], accountPriority: ["a", "c"],
    models: [{ modelId: "gpt-6.3-astra", visible: true }],
    modelAccounts: { "gpt-6.3-astra": ["a", "b"] },
  });
  try {
    const calls = [];
    const find = (selector) => dom.window.document.querySelector(selector);
    const result = (id) => find(`[data-record-id="${id}"] [data-astra-result]`).textContent;
    const prior = dom.window.codexPlusInvoke;
    let reply = { status: "ok", topP: { value: 0.98 }, audio: { status: "rejected", http: 400 } };
    dom.window.codexPlusInvoke = async (path, payload) => {
      if (path !== "/accounts/astra-check") return prior(path, payload);
      calls.push([payload.recordId, payload.batch]);
      return reply;
    };
    find("[data-pool-refresh-all]").click();
    await flush();
    assert.deepEqual(calls, []);
    assert.equal(find('[data-astra-check="b"]').disabled, false);
    assert.equal(find('[data-astra-check="c"]').disabled, false);
    find("[data-astra-all]").click();
    await flush();
    assert.deepEqual(new Set(calls.map(([id, batch]) => `${id}:${batch}`)), new Set(["a:true", "b:true", "c:true"]));
    assert.equal(result("a"), "top_p 0.98（异常） · 1 秒静音被拒（HTTP 400）");
    reply = { topP: { value: 1 }, audio: { status: "ok", http: 200 } };
    find('[data-astra-check="b"]').click();
    find('[data-astra-check="b"]').click();
    await flush();
    assert.equal(calls.filter(([id]) => id === "b").length, 2);
    assert.equal(calls.at(-1)[0], "b");
    assert.equal(calls.at(-1)[1], false);
    assert.equal(result("b"), "top_p 1.0 · 1 秒静音通过（HTTP 200）");
    reply = { topP: { value: 1 }, audio: { status: "rejected", http: 200, stream: true } };
    find('[data-astra-check="a"]').click();
    await flush();
    assert.equal(result("a"), "top_p 1.0 · 1 秒静音被拒（HTTP 200，流内拒绝）");
    reply = { topP: { value: 0.98 }, audio: { status: "error", message: "HTTP 400" } };
    find('[data-astra-check="a"]').click();
    await flush();
    assert.equal(result("a"), "top_p 0.98（异常） · 1 秒静音请求失败（HTTP 400）");
    assert.equal(saves.length, 0);
  } finally { dom.window.close(); }
});

test("move menu lists every group, keeps row dragging and saves group, unassigned and standalone moves", async () => {
  const { dom, saves } = await setupAccounts({
    accountPriority: [],
    poolSlots: [
      { kind: "group", id: "first", name: "常用", members: ["a", "b"] },
      { kind: "group", id: "second", name: "备用 <组>", members: [] },
    ],
    accountReserves: { a: { shortTermPercent: 12 } },
  });
  try {
    const find = (selector) => dom.window.document.querySelector(selector);
    const button = () => find('[data-move-account="a"]');
    const open = () => {
      button().click();
      return [...find(".cp-move-menu").querySelectorAll('[role="menuitem"]')];
    };
    assert.equal(find(".cp-grip"), null);
    assert.equal(find('[data-drag-account="a"]').draggable, true);
    const items = open();
    assert.deepEqual(items.map((b) => b.textContent), ["单独排在最前", "单独排在最后", "常用", "备用 <组>", "未参与"]);
    assert.equal(items[2].disabled, true);
    items[0].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(find(".cp-move-menu"), null);
    assert.equal(dom.window.document.activeElement, button());
    open()[3].click();
    await flush();
    assert.deepEqual(saves.at(-1).poolSlots.map((s) => s.members), [["b"], ["a"]]);
    open().at(-1).click();
    await flush();
    assert.deepEqual(saves.at(-1).accountOrder, ["b"]);
    assert.equal(saves.at(-1).accountReserves.a.shortTermPercent, 12);
    open()[0].click();
    await flush();
    assert.deepEqual(saves.at(-1).accountPriority, ["a"]);
    assert.deepEqual(saves.at(-1).accountOrder, ["a", "b"]);
  } finally { dom.window.close(); }
});
