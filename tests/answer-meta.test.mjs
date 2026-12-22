import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const script = await readFile(new URL("../assets/answer-meta.js", import.meta.url), "utf8");

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

test("shows the account display name next to an assistant answer timestamp", async () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <article data-message-author-role="assistant"><div class="actions"><button>copy</button><button>like</button><time>19:54</time></div></article>
  </body></html>`, { runScripts: "dangerously", url: "app://-/index.html" });
  const answer = dom.window.document.querySelector("article");
  answer.__reactFiber$test = { memoizedProps: { conversationId: "11111111-1111-1111-1111-111111111111" }, return: null };
  const calls = [];
  dom.window.__codexPlusCore = {
    invoke: async (path, payload) => {
      calls.push({ path, payload });
      return { status: "ok", accounts: ["工作主号 (Beats Alex)"] };
    },
  };
  dom.window.eval(script);
  answer.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(answer.querySelector(".cp-answer-account-meta")?.textContent, "工作主号 (Beats Alex)");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/answers/account");
});

test("keeps a response without an account unchanged and uses the cache", async () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <article data-message-author-role="assistant"><div class="actions"><button>copy</button><button>like</button><time>09:03</time></div></article>
  </body></html>`, { runScripts: "dangerously", url: "app://-/index.html" });
  const answer = dom.window.document.querySelector("article");
  answer.__reactFiber$test = { memoizedProps: { threadId: "22222222-2222-2222-2222-222222222222" }, return: null };
  let calls = 0;
  dom.window.__codexPlusCore = { invoke: async () => { calls += 1; return { status: "ok", accounts: [] }; } };
  dom.window.eval(script);
  answer.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  answer.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(answer.querySelector(".cp-answer-account-meta"), null);
  assert.equal(calls, 1);
});

test("only decorates the action-row timestamp, never a timestamp in the answer body", async () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <article data-message-author-role="assistant">
      <pre><code>19:54</code></pre>
      <div class="actions">
        <button>copy</button><button>like</button><button>more</button><span>20:35</span>
      </div>
    </article>
  </body></html>`, { runScripts: "dangerously", url: "app://-/index.html" });
  const answer = dom.window.document.querySelector("article");
  answer.__reactFiber$test = { memoizedProps: { conversationId: "33333333-3333-3333-3333-333333333333" }, return: null };
  dom.window.__codexPlusCore = {
    invoke: async () => ({ status: "ok", accounts: ["工作主号 (Beats Alex)"] }),
  };
  dom.window.eval(script);
  answer.querySelector(".actions span").dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
  await flush();
  assert.equal(answer.querySelector("pre .cp-answer-account-meta"), null);
  assert.equal(answer.querySelector(".actions .cp-answer-account-meta")?.textContent, "工作主号 (Beats Alex)");
});
