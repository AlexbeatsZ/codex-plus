import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const script = await readFile(new URL("../assets/answer-meta.js", import.meta.url), "utf8");
const threadId = "11111111-1111-1111-1111-111111111111";

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function createDom({ accountResponse = ["工作主号 (Beats Alex)"], bodyTime = "19:54", actionTime = "20:35" } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div data-response-update-thread="${threadId}">
      <div data-transcript-key="assistant-item" data-turn-response="answer">
        <pre><code>${bodyTime}</code></pre>
        <div class="turn-action-controls actionRow-test" data-markdown-copy="exclude">
          <button>copy</button><button>like</button><button>more</button>
          <span class="time-wrapper"><span class="text-xs text-tertiary">${actionTime}</span></span>
        </div>
      </div>
    </div>
  </body></html>`, { runScripts: "dangerously", url: "app://-/index.html" });
  const calls = [];
  dom.window.__codexPlusCore = {
    invoke: async (path, payload) => {
      calls.push({ path, payload });
      return { status: "ok", accounts: accountResponse };
    },
  };
  return { dom, answer: dom.window.document.querySelector('[data-transcript-key="assistant-item"]'), row: dom.window.document.querySelector(".turn-action-controls"), calls };
}

test("shows the account display name next to the real answer action timestamp", async () => {
  const { dom, answer, row, calls } = createDom();
  dom.window.eval(script);
  row.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(answer.querySelector(".cp-answer-account-meta")?.textContent, "工作主号 (Beats Alex)");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/answers/account");
  assert.equal(calls[0].payload.threadId, threadId);
});

test("keeps a response without an account unchanged and uses the cache", async () => {
  const { dom, answer, row, calls } = createDom({ accountResponse: [] });
  dom.window.eval(script);
  row.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  row.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(answer.querySelector(".cp-answer-account-meta"), null);
  assert.equal(calls.length, 1);
});

test("only decorates the action-row timestamp, never a timestamp in the answer body", async () => {
  const { dom, answer, row } = createDom();
  dom.window.eval(script);
  row.querySelector(".text-tertiary").dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(answer.querySelector("pre .cp-answer-account-meta"), null);
  assert.equal(answer.querySelector(".turn-action-controls .cp-answer-account-meta")?.textContent, "工作主号 (Beats Alex)");
});

test("ignores an unrelated timestamp outside an assistant action row", async () => {
  const { dom, calls } = createDom();
  dom.window.document.body.insertAdjacentHTML("beforeend", '<div class="unrelated">21:07</div>');
  dom.window.eval(script);
  dom.window.document.querySelector(".unrelated").dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(dom.window.document.querySelector(".unrelated .cp-answer-account-meta"), null);
  assert.equal(calls.length, 1);
});

test("late Astra warnings follow only the affected turn, including recycled rows and a warm cache", async () => {
  const { dom, answer, row } = createDom();
  const calls = [];
  dom.window.__codexPlusCore.invoke = async (_, payload) => {
    calls.push(payload);
    return { accounts: [], astraWarnings: calls.length === 1 ? {} : { bad: 0.87 } };
  };
  answer.setAttribute("data-response-update-turn", "good");
  dom.window.eval(script);
  await flush();
  assert.equal(answer.querySelector(".cp-astra-warning"), null);
  answer.setAttribute("data-response-update-turn", "bad");
  await flush();
  assert.equal(row.querySelector(".cp-astra-warning")?.textContent, "⚠ Astra top_p 0.87");
  assert.equal(answer.querySelector("pre").textContent, "19:54");
  assert.equal(calls.length, 2);
  answer.setAttribute("data-response-update-turn", "good");
  await flush();
  assert.equal(row.querySelector(".cp-astra-warning"), null);
});

test("a warning still appears at the end of the action row without a visible timestamp", async () => {
  const { dom, answer, row } = createDom({ actionTime: "" });
  dom.window.__codexPlusCore.invoke = async () => ({ astraWarnings: { affected: 0 } });
  answer.setAttribute("data-response-update-turn", "affected");
  dom.window.eval(script);
  await flush();
  assert.equal(row.lastElementChild.textContent, "⚠ Astra top_p 0");
  assert.equal(answer.querySelector("pre").textContent, "19:54");
});
