(() => {
  "use strict";
  const core = window.__codexPlusCore;
  const VERSION = 1;
  const ATTR = "data-codex-plus-answer-meta";
  const CLASS = "cp-answer-account-meta";
  const STYLE_ID = "codex-plus-answer-meta-style";
  const TIME_RE = /^(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[AP]M)?$/i;
  const cache = new Map();
  let observer = null;
  let destroyed = false;

  if (window.__codexPlusAnswerMeta?.version === VERSION) return;
  window.__codexPlusAnswerMeta?.destroy?.();

  function installStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .${CLASS} {
        display: inline-block;
        margin-left: 8px;
        color: inherit;
        opacity: .62;
        font: inherit;
        white-space: nowrap;
      }
    `;
    document.head.appendChild(style);
  }

  function threadIdForElement(element) {
    if (!element) return null;
    const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith("__reactFiber$"));
    if (key) {
      for (let fiber = element[key], depth = 0; fiber && depth < 150; fiber = fiber.return, depth += 1) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== "object") continue;
        const id = props.conversationId || props.threadId || props.value?.conversationId;
        if (typeof id === "string" && id) return id;
      }
    }
    return location.pathname.match(/\/threads?\/([a-f0-9-]{36})(?:\/|$)/i)?.[1] || null;
  }

  function isTimestamp(element) {
    if (!element || element.closest?.(`[${ATTR}]`)) return false;
    const text = String(element.textContent || "").trim();
    if (text.length > 12 || !TIME_RE.test(text)
      || (element.tagName !== "TIME" && element.children.length > 0)) return false;
    return actionRowFor(element) !== null;
  }

  function actionRowFor(element) {
    let current = element?.parentElement;
    for (let depth = 0; current && depth < 5; current = current.parentElement, depth += 1) {
      if (current.querySelector("pre, code")) continue;
      const controls = current.querySelectorAll("button, [role=button]");
      if (controls.length >= 2) return current;
    }
    return null;
  }

  function timestamps(answer) {
    if (!answer) return [];
    return Array.from(answer.querySelectorAll("time, span, div, p"))
      .filter(isTimestamp)
      .filter((element) => !element.closest?.("button, [role=button]") && element.parentElement);
  }

  async function loadAccounts(threadId) {
    const previous = cache.get(threadId);
    if (previous?.accounts && Date.now() - previous.at < 30_000) return previous.accounts;
    if (previous?.promise) return previous.promise;
    const promise = Promise.resolve()
      .then(() => core?.invoke?.("/answers/account", { threadId }))
      .then((result) => {
        const accounts = Array.isArray(result?.accounts)
          ? result.accounts.map((value) => String(value).trim()).filter(Boolean)
          : [];
        cache.set(threadId, { accounts, at: Date.now() });
        return accounts;
      })
      .catch(() => [])
      .finally(() => {
        const entry = cache.get(threadId);
        if (entry?.promise) delete entry.promise;
      });
    cache.set(threadId, { ...(previous || {}), promise });
    return promise;
  }

  function paint(timestamp, accounts) {
    if (!accounts.length || !timestamp.parentElement) return;
    let node = timestamp.parentElement.querySelector(`.${CLASS}`);
    if (!node) {
      node = document.createElement("span");
      node.className = CLASS;
      node.setAttribute(ATTR, "true");
      timestamp.insertAdjacentElement("afterend", node);
    }
    node.textContent = accounts.join("、");
  }

  async function decorate(answer) {
    if (destroyed || !answer?.isConnected) return;
    const threadId = threadIdForElement(answer);
    if (!threadId) return;
    const found = timestamps(answer);
    if (!found.length) return;
    const accounts = await loadAccounts(threadId);
    if (!destroyed && answer.isConnected) found.forEach((timestamp) => paint(timestamp, accounts));
  }

  function scan(root = document) {
    if (destroyed) return;
    const answers = root.matches?.('[data-message-author-role="assistant"], [data-testid*="assistant"]')
      ? [root]
      : Array.from(root.querySelectorAll?.('[data-message-author-role="assistant"], [data-testid*="assistant"]') || []);
    answers.forEach((answer) => void decorate(answer));
  }

  function onPointerOver(event) {
    const answer = event.target?.closest?.('[data-message-author-role="assistant"], [data-testid*="assistant"]');
    if (!answer) return;
    void decorate(answer);
    setTimeout(() => void decorate(answer), 0);
  }

  function destroy() {
    destroyed = true;
    observer?.disconnect();
    observer = null;
    document.removeEventListener("mouseover", onPointerOver, true);
    document.querySelectorAll(`.${CLASS}`).forEach((node) => node.remove());
    delete window.__codexPlusAnswerMeta;
  }

  installStyle();
  destroyed = false;
  observer = new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of change.addedNodes) if (node.nodeType === 1) scan(node);
      if (change.target?.nodeType === 1) scan(change.target);
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("mouseover", onPointerOver, true);
  scan();

  window.__codexPlusAnswerMeta = { version: VERSION, destroy, health: () => ({ ready: !destroyed }) };
})();
