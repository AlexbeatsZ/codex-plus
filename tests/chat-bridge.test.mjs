import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const script = await readFile(new URL("../assets/chat-bridge.js", import.meta.url), "utf8");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createChatFixture({
  conversationId = "local-chatgpt:test-1",
  isTemporaryChat = true,
  placement = "home",
  modelSlug = "gpt-6-2-instant",
  draftText = "",
  isStreaming = false,
  rateLimitSendBlocked = false,
  onSubmitBehavior = "reply",
} = {}) {
  const dom = new JSDOM(
    `<!doctype html><body>
      <button id="new-chat">新聊天</button>
      <button id="temp-chat" aria-label="临时聊天"></button>
      <div id="stale-hidden" data-chatgpt-selection-conversation-id="other-conv" data-chatgpt-selection-message-id="stale-msg">
        <div data-markdown-text-style="assistant-message"><p>STALE_HIDDEN_TEXT</p></div>
      </div>
      <div id="messages"></div>
      <form data-chatgpt-composer="" data-composer-placement="${placement}">
        <div data-composer-model-picker>
          <button id="picker" type="button" data-composer-navigation-target="reasoning">即时</button>
        </div>
      </form>
    </body>`,
    { runScripts: "dangerously", url: "app://-/index.html" },
  );
  const { window } = dom;
  const events = [];
  const state = {
    text: draftText,
    conversationId,
    isTemporaryChat,
    modelSlug,
    isStreaming,
    isSubmitting: false,
    rateLimitSendBlocked,
    modelChanges: [],
    cancelled: false,
  };

  const ctrl = {
    pendingSubmit: false,
    hasText: () => state.text.trim().length > 0,
    getText: () => state.text,
    setText: (value) => { state.text = value; },
    cancelPendingSubmit: () => { state.cancelled = true; },
    requestSubmitWhenReady: (guard, onCancel) => {
      if (!guard()) {
        onCancel?.();
        return false;
      }
      state.text = "";
      if (onSubmitBehavior === "reply") {
        state.isStreaming = true;
        const msg = window.document.createElement("div");
        msg.setAttribute("data-chatgpt-selection-conversation-id", state.conversationId);
        msg.setAttribute("data-chatgpt-selection-message-id", "msg-1");
        const md = window.document.createElement("div");
        md.setAttribute("data-markdown-text-style", "assistant-message");
        md.innerHTML = "<p>Hello </p>";
        msg.appendChild(md);
        const item = { completed: false, content: "::chatgpt-content-reference{index=\"0\"}" };
        msg.__reactFiber$test = {
          memoizedProps: { item, turnId: "turn-1", turn: { status: "in_progress" }, responseError: null },
          return: null,
        };
        window.document.getElementById("messages").appendChild(msg);
        setTimeout(() => {
          md.innerHTML = "<p>Hello <strong>world</strong></p><div data-chatgpt-copy-code=\"const x = 1;\"><div data-code-block=\"true\" data-markdown-copy=\"code-block\" data-language=\"js\"><div data-markdown-copy=\"exclude\">JS</div><code>const x = 1;</code></div></div>";
          item.completed = true;
          msg.__reactFiber$test.memoizedProps.turn.status = "complete";
          state.isStreaming = false;
        }, 240);
      }
      return true;
    },
  };

  const picker = window.document.getElementById("picker");
  const modelProps = {
    models: {
      versionOptions: [
        {
          id: "6.2",
          options: [{ slug: "gpt-6-2-instant", title: "即时", isAvailable: true, thinkingEffort: null }],
        },
      ],
    },
    onModelChange: (next) => {
      state.modelChanges.push(next);
      state.modelSlug = next?.slug || next;
    },
  };
  const submitFiber = {
    get memoizedProps() {
      return {
        composerController: ctrl,
        rateLimitSendBlocked: state.rateLimitSendBlocked,
        rateLimitConversationSendBlocked: false,
        rateLimitIsWorkPolicyViolation: false,
        submissionBlocked: false,
        isStreaming: state.isStreaming,
        isSubmitting: state.isSubmitting,
        isTemporaryChat: state.isTemporaryChat,
        conversationId: state.conversationId,
        selectedModel: { slug: state.modelSlug },
        attachments: [],
        onStop: () => { state.isStreaming = false; state.cancelled = true; },
      };
    },
    return: {
      memoizedProps: modelProps,
      return: null,
    },
  };
  picker.__reactFiber$test = submitFiber;

  window.document.getElementById("new-chat").addEventListener("click", () => {
    window.document.querySelector("form").setAttribute("data-composer-placement", "home");
    state.conversationId = "local-chatgpt:fresh";
  });
  window.document.getElementById("temp-chat").addEventListener("click", () => {
    state.isTemporaryChat = true;
  });

  window.codexPlusInvoke = async (path, payload) => {
    if (path === "/chat-bridge/event") events.push(payload);
    return { status: "ok" };
  };

  window.eval(script);
  return {
    dom,
    state,
    events,
    bridge: window.__codexPlusChatBridge,
    close() {
      window.__codexPlusChatBridge?.destroy();
      window.close();
    },
  };
}

test("switches to gpt-6-2-instant, streams deltas, converts markdown, and ignores hidden tabs", async () => {
  const f = createChatFixture({ isTemporaryChat: false, modelSlug: "other-model" });
  try {
    f.bridge.command({
      type: "start",
      requestId: "req-1",
      prompt: "test prompt",
      preferredModel: "gpt-6-2-instant",
      temporary: true,
    });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !f.events.some((e) => e.kind === "done" || e.kind === "error")) {
      await sleep(50);
    }
    assert.equal(f.state.isTemporaryChat, true);
    assert.equal(f.state.modelSlug, "gpt-6-2-instant");
    assert.equal(f.state.modelChanges.length, 1);

    const deltas = f.events.filter((e) => e.kind === "delta").map((e) => e.text).join("");
    assert.ok(deltas.includes("Hello"), `expected Hello in deltas: ${deltas}`);
    assert.ok(deltas.includes("**world**"), `expected bold markdown in deltas: ${deltas}`);
    assert.ok(deltas.includes("```js\nconst x = 1;\n```"), `expected fenced code in deltas: ${deltas}`);
    assert.ok(!deltas.includes("STALE_HIDDEN_TEXT"), "must ignore messages from other conversations");
    assert.ok(f.events.some((e) => e.kind === "done"));
  } finally {
    f.close();
  }
});

test("refuses to send when composer has an unsent draft", async () => {
  const f = createChatFixture({ draftText: "user is typing..." });
  try {
    f.bridge.command({
      type: "start",
      requestId: "req-draft",
      prompt: "should not overwrite",
      preferredModel: "gpt-6-2-instant",
      temporary: true,
    });
    await sleep(60);
    const err = f.events.find((e) => e.kind === "error");
    assert.ok(err);
    assert.equal(err.code, "chat_composer_busy");
    assert.equal(f.state.text, "user is typing...");
  } finally {
    f.close();
  }
});

test("reports rate_limit_exceeded cleanly when send is blocked", async () => {
  const f = createChatFixture({ rateLimitSendBlocked: true });
  try {
    f.bridge.command({
      type: "start",
      requestId: "req-rl",
      prompt: "hello",
      preferredModel: "gpt-6-2-instant",
      temporary: true,
    });
    await sleep(60);
    const err = f.events.find((e) => e.kind === "error");
    assert.ok(err);
    assert.equal(err.status, 429);
    assert.equal(err.code, "rate_limit_exceeded");
  } finally {
    f.close();
  }
});

test("cancel command stops active streaming turn", async () => {
  const f = createChatFixture({ onSubmitBehavior: "hang" });
  try {
    f.bridge.command({
      type: "start",
      requestId: "req-cancel",
      prompt: "hello",
      preferredModel: "gpt-6-2-instant",
      temporary: true,
    });
    await sleep(60);
    f.state.isStreaming = true;
    f.bridge.command({ type: "cancel", requestId: "req-cancel" });
    await sleep(40);
    assert.equal(f.state.cancelled, true);
    assert.equal(f.bridge.health().active, false);
  } finally {
    f.close();
  }
});
