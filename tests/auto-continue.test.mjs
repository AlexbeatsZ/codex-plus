import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const coreScript = await readFile(new URL("../assets/core.js", import.meta.url), "utf8");
const script = await readFile(new URL("../assets/auto-continue.js", import.meta.url), "utf8");

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function createFixture({
  threadId = "11111111-2222-3333-4444-555555555555",
  model = "gpt-6.3-astra",
  initialEnabled = {},
  statusHandler = () => ({ status: "ok", resetCreditVersion: 0, officialReady: false, poolReady: false, threadFailures: {} }),
  conversation = { status: "idle", latestModel: model, turns: [] },
} = {}) {
  const dom = new JSDOM(
    `<!doctype html><body>
      <div class="composer">
        <textarea placeholder="Ask Codex"></textarea>
        <div class="toolbar">
          <button id="model-picker" type="button" aria-haspopup="menu">GPT-6.3 Astra</button>
        </div>
      </div>
    </body>`,
    { runScripts: "dangerously", url: threadId ? `http://localhost/threads/${threadId}` : "http://localhost/" },
  );
  const picker = dom.window.document.getElementById("model-picker");
  if (threadId) {
    picker.__reactFiber$test = { memoizedProps: { conversationId: threadId }, return: null };
  }

  const calls = [];
  const listeners = new Map();
  const sent = [];
  const conversations = new Map();
  if (threadId) conversations.set(threadId, { ...conversation });

  const manager = {
    getConversation: (id) => conversations.get(id) || null,
    events: {
      addNotificationCallback(methods, notify) {
        for (const m of Array.isArray(methods) ? methods : [methods]) {
          const list = listeners.get(m) || [];
          list.push(notify);
          listeners.set(m, list);
        }
        return () => {};
      },
    },
    async sendFollowUpMessage(id, options) {
      sent.push({ threadId: id, options });
    },
  };

  dom.window.codexPlusInvoke = async (path, payload) => {
    calls.push({ path, payload });
    if (path === "/automation/auto-continue/get") return { status: "ok", threads: { ...initialEnabled } };
    if (path === "/automation/auto-continue/set") return { status: "ok", ...payload };
    if (path === "/automation/status") return statusHandler(payload);
    return { status: "ok" };
  };
  dom.window.__codexPlusModelRouting = {
    state: { officialNames: new Map([["GPT-6.3 Astra", "gpt-6.3-astra"]]), catalog: [{ routeId: "cp-pool-test", displayName: "Codex/GPT-6.3 Astra" }] },
    conversationManager: () => manager,
    threadModel: (id) => conversations.get(id)?.latestModel || "",
  };
  dom.window.__codexPlusQuotaRouting = {
    isLoginQuotaBlocked: () => true,
  };

  dom.window.eval(coreScript);
  dom.window.eval(script);

  function emit(method, params) {
    for (const fn of listeners.get(method) || []) fn({ method, params });
  }

  return {
    dom,
    picker,
    calls,
    sent,
    conversations,
    emit,
    ctrl: dom.window.__codexPlusAutoContinue,
    close() {
      dom.window.__codexPlusAutoContinue?.destroy();
      dom.window.close();
    },
  };
}

test("injects per-task toggle beside model picker and persists state", async () => {
  const f = createFixture();
  try {
    await flush();
    const toggle = f.dom.window.document.querySelector("button[data-codex-plus-auto-continue]");
    assert.ok(toggle, "toggle button should be injected beside the model picker");
    assert.equal(toggle.previousElementSibling, f.picker);
    assert.equal(toggle.getAttribute("data-active"), "false");

    toggle.click();
    await flush();
    assert.equal(toggle.getAttribute("data-active"), "true");
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    const save = f.calls.find((c) => c.path === "/automation/auto-continue/set");
    assert.deepEqual({ ...save.payload }, { threadId: "11111111-2222-3333-4444-555555555555", enabled: true });
  } finally {
    f.close();
  }
});

test("waits on usageLimitExceeded and automatically sends continue prompt once quota recovers", async () => {
  const threadId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  let recovered = false;
  let resetVersion = 0;
  const f = createFixture({
    threadId,
    model: "cp-pool-test",
    initialEnabled: { [threadId]: true },
    conversation: { status: "idle", latestModel: "cp-pool-test", turns: [] },
    statusHandler: () => ({
      status: "ok",
      resetCreditVersion: resetVersion,
      officialReady: null,
      poolReady: recovered,
      threadFailures: {},
    }),
  });
  try {
    await flush();
    // Simulate quota exhaustion notification
    f.emit("error", { threadId, willRetry: false, error: { codexErrorInfo: "usageLimitExceeded" } });
    assert.equal(f.ctrl.state.waitingThreads.has(threadId), true);
    const toggle = f.dom.window.document.querySelector("button[data-codex-plus-auto-continue]");
    assert.equal(toggle.getAttribute("data-waiting"), "true");
    assert.match(toggle.textContent, /待续跑/);

    // Poll while still exhausted -> must not send
    await f.ctrl.pollOnce();
    assert.equal(f.sent.length, 0);

    // Reset credit consumed + pool becomes ready -> sends continue prompt immediately!
    recovered = true;
    resetVersion = 1;
    await f.ctrl.pollOnce();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].threadId, threadId);
    assert.equal(f.sent[0].options.prompt, f.ctrl.CONTINUE_PROMPT);
    assert.equal(f.ctrl.state.waitingThreads.has(threadId), false);
    assert.equal(toggle.getAttribute("data-waiting"), "false");
  } finally {
    f.close();
  }
});

test("ignores image_gen limit, clears waiting on manual user turn, and defers when busy", async () => {
  const threadId = "12345678-1234-1234-1234-1234567890ab";
  const f = createFixture({
    threadId,
    initialEnabled: { [threadId]: true },
    conversation: { status: "idle", latestModel: "gpt-6.3-astra", pendingApprovals: [{ id: "a1" }] },
    statusHandler: () => ({
      status: "ok",
      resetCreditVersion: 2,
      officialReady: true,
      poolReady: null,
      threadFailures: {},
    }),
  });
  try {
    await flush();
    // Image generation limit must NOT arm auto-continue
    f.emit("error", { threadId, willRetry: false, error: { codexErrorInfo: "usageLimitExceeded", limitId: "image_gen" } });
    assert.equal(f.ctrl.state.waitingThreads.has(threadId), false);

    // Real quota exhaustion arms waiting, but pending approval defers sending
    f.emit("turn/completed", { threadId, turn: { status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } } });
    assert.equal(f.ctrl.state.waitingThreads.has(threadId), true);
    await f.ctrl.pollOnce();
    assert.equal(f.sent.length, 0, "must not auto-continue while pending approval exists");

    // Manual user turn clears waiting state
    f.emit("turn/started", { threadId });
    assert.equal(f.ctrl.state.waitingThreads.has(threadId), false);
  } finally {
    f.close();
  }
});

test("draft toggle transfers automatically to the new thread on first turn/started", async () => {
  const newId = "99999999-8888-7777-6666-555555555555";
  const f = createFixture({ threadId: null });
  try {
    await flush();
    const toggle = f.dom.window.document.querySelector("button[data-codex-plus-auto-continue]");
    assert.ok(toggle);
    toggle.click();
    await flush();
    assert.equal(toggle.getAttribute("data-active"), "true");

    f.emit("turn/started", { threadId: newId });
    await flush();
    assert.equal(f.ctrl.state.enabledThreads.has(newId), true);
    assert.ok(f.calls.some((c) => c.path === "/automation/auto-continue/set" && c.payload.threadId === newId && c.payload.enabled === true));
  } finally {
    f.close();
  }
});

test("supports deeply nested 0.177.3 reasoning picker and requestClient-only thread/read + turn/start flow", async () => {
  const threadId = "01a26f56-77c3-7402-8694-c934060031b0";
  const dom = new JSDOM(
    `<!doctype html><body>
      <div class="ComposerLayoutFooter">
        <div contenteditable="true" role="textbox"></div>
        <div class="col-span-full row-start-2 flex min-w-0 items-center">
          <div class="contents col-start-3 row-start-2">
            <div class="contents">
              <div class="contents">
                <div class="contents">
                  <span class="contents">
                    <span class="contents">
                      <span id="picker-outer" class="relative flex min-w-token-button-composer items-center flex-row-reverse">
                        <span class="@container/composer-control h-token-button-composer w-px min-w-0 grow">
                          <span class="pointer-events-none absolute inset-0 flex items-center">
                            <button id="reasoning-btn" type="button" data-composer-navigation-target="reasoning" aria-haspopup="menu">Codex/GPT-6.3 Astra 高</button>
                          </span>
                        </span>
                      </span>
                    </span>
                  </span>
                </div>
              </div>
            </div>
          </div>
          <button aria-label="听写"></button>
        </div>
      </div>
    </body>`,
    { runScripts: "dangerously", url: "http://localhost/index.html" },
  );
  const picker = dom.window.document.getElementById("reasoning-btn");
  const outer = dom.window.document.getElementById("picker-outer");
  picker.__reactFiber$live = { memoizedProps: { conversationId: threadId }, return: null };

  const rpcCalls = [];
  let poolReady = false;
  let resetVersion = 0;
  const fakeClient = {
    async sendRequest(method, params) {
      rpcCalls.push({ method, params });
      if (method === "thread/read") {
        return {
          thread: {
            id: threadId,
            model: "cp-pool-Z3B0LTYuMy1hc3RyYQ",
            status: { type: "idle", activeFlags: [] },
            turns: [{ status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } }],
          },
        };
      }
      return {};
    },
  };

  dom.window.codexPlusInvoke = async (path, payload) => {
    if (path === "/automation/auto-continue/get") return { status: "ok", threads: { [threadId]: true } };
    if (path === "/automation/auto-continue/set") return { status: "ok", ...payload };
    if (path === "/automation/status") {
      return { status: "ok", resetCreditVersion: resetVersion, officialReady: null, poolReady, threadFailures: {} };
    }
    return { status: "ok" };
  };
  dom.window.__codexPlusModelRouting = {
    state: { officialNames: new Map(), catalog: [] },
    conversationManager: () => null,
    requestClient: () => fakeClient,
    threadModel: () => "",
  };

  dom.window.eval(coreScript);
  dom.window.eval(script);
  try {
    await flush();
    const toggle = dom.window.document.querySelector("button[data-codex-plus-auto-continue]");
    assert.ok(toggle, "toggle should be injected even when picker is nested 11 levels deep");
    assert.equal(toggle.previousElementSibling, outer, "toggle should be placed outside internal absolute/@container spans");
    assert.equal(toggle.getAttribute("data-active"), "true");
    assert.equal(dom.window.__codexPlusAutoContinue.health().clientBound, true);

    // First poll detects quota failure via thread/read -> waiting
    await dom.window.__codexPlusAutoContinue.pollOnce();
    assert.equal(dom.window.__codexPlusAutoContinue.state.waitingThreads.has(threadId), true);
    assert.equal(rpcCalls.filter((c) => c.method === "turn/start").length, 0);

    // Pool recovers + reset credit consumed -> dispatches turn/start via requestClient
    poolReady = true;
    resetVersion = 1;
    await dom.window.__codexPlusAutoContinue.pollOnce();
    const starts = rpcCalls.filter((c) => c.method === "turn/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.threadId, threadId);
    assert.equal(starts[0].params.input[0].text, dom.window.__codexPlusAutoContinue.CONTINUE_PROMPT);
  } finally {
    dom.window.__codexPlusAutoContinue?.destroy();
    dom.window.close();
  }
});

test("retries 503 subscription_reserve_busy failures via thread/read and nudges model-routing discovery when client binds late", async () => {
  const threadId = "01a26f56-77c3-7402-8694-c934060031b0";
  const dom = new JSDOM(
    `<!doctype html><body>
      <div class="composer">
        <textarea></textarea>
        <button id="picker" type="button" data-composer-navigation-target="reasoning">Codex/GPT-6.3 Astra 高</button>
      </div>
    </body>`,
    { runScripts: "dangerously", url: "http://localhost/index.html" },
  );
  dom.window.document.getElementById("picker").__reactFiber$live = { memoizedProps: { conversationId: threadId }, return: null };

  const rpcCalls = [];
  let clientReady = false;
  let installCalls = 0;
  let poolReady = false;
  let resetVersion = 0;
  const fakeClient = {
    async sendRequest(method, params) {
      rpcCalls.push({ method, params });
      if (method === "thread/read") {
        return {
          thread: {
            id: threadId,
            model: "cp-pool-Z3B0LTYuMy1hc3RyYQ",
            status: { type: "idle", activeFlags: [] },
            turns: [{
              status: "failed",
              error: {
                message: "unexpected status 503 Service Unavailable: 账户接近保留额度且仍有请求进行中，请稍后重试, url: http://127.0.0.1:43121/native/abc/backend-api/codex/responses",
                codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
              },
            }],
          },
        };
      }
      return {};
    },
  };

  dom.window.codexPlusInvoke = async (path) => {
    if (path === "/automation/auto-continue/get") return { status: "ok", threads: { [threadId]: true } };
    if (path === "/automation/status") {
      return { status: "ok", resetCreditVersion: resetVersion, officialReady: null, poolReady, threadFailures: {} };
    }
    return { status: "ok" };
  };
  dom.window.__codexPlusModelRouting = {
    state: { officialNames: new Map(), catalog: [] },
    conversationManager: () => null,
    requestClient: () => (clientReady ? fakeClient : null),
    install: () => { installCalls += 1; clientReady = true; return Promise.resolve(true); },
    threadModel: () => "",
  };

  dom.window.eval(coreScript);
  dom.window.eval(script);
  try {
    await flush();
    assert.ok(installCalls >= 1, "should nudge model-routing install when local requestClient is missing");
    assert.equal(dom.window.__codexPlusAutoContinue.health().clientBound, true);

    // Poll detects 503 subscription_reserve_busy via thread/read -> arms waiting
    await dom.window.__codexPlusAutoContinue.pollOnce();
    assert.equal(dom.window.__codexPlusAutoContinue.state.waitingThreads.has(threadId), true);
    assert.equal(rpcCalls.filter((c) => c.method === "turn/start").length, 0);

    // Pool becomes ready -> sends turn/start
    poolReady = true;
    resetVersion = 1;
    await dom.window.__codexPlusAutoContinue.pollOnce();
    const starts = rpcCalls.filter((c) => c.method === "turn/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.threadId, threadId);
  } finally {
    dom.window.__codexPlusAutoContinue?.destroy();
    dom.window.close();
  }
});

test("Chat keeps reasoning and toggle in one row, uses its own quota and protects drafts", async () => {
  const dom = new JSDOM(`<form data-chatgpt-composer>
    <div contenteditable="true"></div><div class="flex min-w-0 items-center" id="row">
      <div data-composer-model-picker><span class="max-w-full">
        <button data-composer-navigation-target="reasoning">高</button>
      </span></div>
    </div></form>`, { runScripts: "dangerously", pretendToBeVisual: true });
  const { window } = dom;
  const picker = window.document.querySelector("button");
  picker.getClientRects = () => [{}];
  let text = "";
  const sent = [], rpc = [];
  const props = {
    conversationId: "chat-a", isStreaming: false, rateLimitSendBlocked: false,
    selectedModel: { slug: "chat-model" },
    composerController: {
      getText: () => text, hasText: () => !!text, setText: value => { text = value; },
      requestSubmitWhenReady(check) { if (check()) sent.push(text); },
    },
  };
  picker.__reactFiber$test = { memoizedProps: props };
  window.codexPlusInvoke = async () => ({ status: "ok" });
  window.__codexPlusModelRouting = { requestClient: () => ({ sendRequest: m => rpc.push(m) }) };
  window.eval(coreScript);
  window.eval(script);
  const ctrl = window.__codexPlusAutoContinue;
  try {
    const toggle = window.document.querySelector("[data-codex-plus-auto-continue]");
    assert.equal(toggle.parentElement.id, "row");
    assert.ok(toggle.previousElementSibling.hasAttribute("data-composer-model-picker"));
    toggle.click();
    await flush();
    const change = fields => { Object.assign(props, fields); ctrl.scan(); };
    const interrupt = () => {
      change({ isStreaming: true });
      change({ isStreaming: false, rateLimitSendBlocked: true });
    };
    interrupt();
    assert.equal(toggle.dataset.waiting, "true");
    change({ rateLimitSendBlocked: false });
    ctrl.scan();
    assert.deepEqual(sent, [ctrl.CONTINUE_PROMPT]);
    text = "";
    interrupt();
    text = "unsent draft";
    change({ rateLimitSendBlocked: false });
    assert.equal(text, "unsent draft");
    text = "";
    interrupt();
    change({ rateLimitSendBlocked: false, attachments: [{}] });
    assert.equal(text, "");
    change({ attachments: [] });
    interrupt();
    change({ conversationId: "chat-b", rateLimitSendBlocked: false });
    change({ conversationId: "chat-a" });
    await ctrl.pollOnce();
    assert.equal(sent.length, 1);
    assert.deepEqual(rpc, []);
  } finally { ctrl.destroy(); window.close(); }
});

test("paged latest turn prevents stale, unreadable and duplicate auto-dispatch", async () => {
  const dom = new JSDOM("<body/>", { runScripts: "dangerously" });
  const { window } = dom;
  const threadId = "local-a", sent = [];
  let reset = 0, unreadable = false, fullReads = 0;
  let turn = { id: "one", status: "failed", error: { code: "usageLimitExceeded" } };
  const client = { async sendRequest(method, params) {
    if (method === "thread/read") {
      if (unreadable) throw Error("thread not loaded");
      if (params.includeTurns) fullReads++;
      return { thread: { id: threadId, model: "cp-pool-test", status: "idle", turns: [] } };
    }
    if (method === "thread/turns/list") {
      assert.equal(params.limit, 1);
      assert.equal(params.sortDirection, "desc");
      return { data: [turn] };
    }
    if (method === "turn/start") sent.push(params.threadId);
  } };
  window.__codexPlusModelRouting = { requestClient: () => client };
  window.codexPlusInvoke = async () => ({ status: "ok", threads: { [threadId]: true },
    resetCreditVersion: reset, poolReady: true, threadFailures: {} });
  window.eval(coreScript);
  window.eval(script);
  const ctrl = window.__codexPlusAutoContinue;
  try {
    await flush();
    assert.ok(ctrl.state.waitingThreads.has(threadId));
    unreadable = true;
    reset++;
    await ctrl.pollOnce();
    assert.equal(sent.length, 0);
    unreadable = false;
    turn = { id: "manual", status: "completed" };
    await ctrl.pollOnce();
    assert.equal(sent.length, 0);
    assert.equal(ctrl.state.waitingThreads.size, 0);
    turn = { id: "two", status: "failed", error: { code: "usageLimitExceeded" } };
    await ctrl.pollOnce();
    reset++;
    await ctrl.pollOnce();
    await ctrl.pollOnce();
    reset++;
    await ctrl.pollOnce();
    assert.deepEqual(sent, [threadId]);
    assert.equal(ctrl.state.waitingThreads.size, 0);
    assert.equal(fullReads, 0);
  } finally { ctrl.destroy(); window.close(); }
});
