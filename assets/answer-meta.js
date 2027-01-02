(() => {
  "use strict";

  const core = window.__codexPlusCore;
  const VERSION = 3;
  const ANSWER_SELECTOR = '[data-transcript-key="assistant-item"][data-turn-response="answer"]';
  const ACTION_ROW_SELECTOR = '[data-markdown-copy="exclude"].turn-action-controls';
  const ATTR = "data-codex-plus-answer-meta";
  const CLASS = "cp-answer-account-meta";
  const WARNING = "cp-astra-warning";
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
      .${WARNING} {
        margin-left: 8px;
        color: light-dark(#a14a04, #ffc477);
        font-size: 12px;
        white-space: nowrap;
      }
      .${CLASS} {
        display: inline-block;
        margin-left: 8px;
        color: inherit;
        opacity: .62;
        font-family: inherit;
        font-size: 11px !important;
        font-weight: 400;
        line-height: 16px;
        white-space: nowrap;
      }
    `;
    document.head.appendChild(style);
  }

  function threadIdForRow(row) {
    const holder = row?.closest?.("[data-response-update-thread]");
    const fromDom = holder?.getAttribute("data-response-update-thread")?.trim();
    if (fromDom) return fromDom;

    const key = row && Object.getOwnPropertyNames(row).find((name) => name.startsWith("__reactFiber$"));
    if (key) {
      for (let fiber = row[key], depth = 0; fiber && depth < 150; fiber = fiber.return, depth += 1) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== "object") continue;
        const id = props.conversationId || props.threadId || props.value?.conversationId;
        if (typeof id === "string" && id) return id;
      }
    }
    return window.location.pathname.match(/\/threads?\/([a-f0-9-]{36})(?:\/|$)/i)?.[1] || null;
  }

  function timestampForRow(row) {
    if (!row) return null;
    return Array.from(row.querySelectorAll("time, span, div"))
      .filter((element) => !element.closest?.(`[${ATTR}]`))
      .filter((element) => element.children.length === 0)
      .find((element) => TIME_RE.test(String(element.textContent || "").trim())) || null;
  }

  function turnIdForRow(row) {
    return row.closest("[data-response-update-turn]")?.getAttribute("data-response-update-turn") || "";
  }

  async function loadMetadata(threadId, turnId) {
    const previous = cache.get(threadId);
    if (previous?.promise) {
      previous.turns.add(turnId);
      return previous.promise;
    }
    // A new turn can finish within the account cache TTL. Fetch its own warnings.
    if (previous?.turns.has(turnId) && Date.now() - previous.at < 30_000) return previous;
    const entry = { turns: new Set(previous?.turns).add(turnId), at: Date.now() };
    entry.promise = Promise.resolve()
      .then(() => core?.invoke?.("/answers/account", { threadId }))
      .then((result) => {
        entry.accounts = Array.isArray(result?.accounts)
          ? result.accounts.map((value) => String(value).trim()).filter(Boolean)
          : [];
        entry.warnings = result?.astraWarnings ?? {};
        delete entry.promise;
        return entry;
      })
      .catch(() => { cache.delete(threadId); return null; });
    cache.set(threadId, entry);
    return entry.promise;
  }

  function paint(row, timestamp, className, text) {
    let node = row.querySelector(`.${className}`);
    if (!text) {
      node?.remove();
      return;
    }
    if (!node) {
      node = document.createElement("span");
      node.className = className;
      node.setAttribute(ATTR, "true");
      if (timestamp) timestamp.insertAdjacentElement("afterend", node);
      else row.appendChild(node);
    }
    if (node.textContent !== text) node.textContent = text;
  }

  async function decorate(row) {
    if (destroyed || !row?.isConnected || !row.closest(ANSWER_SELECTOR)) return;
    const threadId = threadIdForRow(row);
    const turnId = turnIdForRow(row);
    const timestamp = timestampForRow(row);
    if (!threadId || (!turnId && !timestamp)) return;
    const data = await loadMetadata(threadId, turnId);
    if (!data || destroyed || !row.isConnected || threadIdForRow(row) !== threadId || turnIdForRow(row) !== turnId) return;
    const p = data.warnings[turnId];
    paint(row, timestamp, CLASS, timestamp ? data.accounts.join("、") : "");
    paint(row, timestamp, WARNING, turnId && Number.isFinite(p) && p !== 1 ? `⚠ Astra top_p ${p}` : "");
  }

  function scan(root = document) {
    if (destroyed) return;
    const rows = [];
    if (root.matches?.(ACTION_ROW_SELECTOR)) rows.push(root);
    rows.push(...Array.from(root.querySelectorAll?.(ACTION_ROW_SELECTOR) || []));
    rows.forEach((row) => void decorate(row));
  }

  function onPointerOver(event) {
    const row = event.target?.closest?.(ACTION_ROW_SELECTOR);
    if (!row) return;
    void decorate(row);
    setTimeout(() => void decorate(row), 0);
  }

  function destroy() {
    destroyed = true;
    observer?.disconnect();
    observer = null;
    document.removeEventListener("mouseover", onPointerOver, true);
    document.querySelectorAll(`.${CLASS}, .${WARNING}`).forEach((node) => node.remove());
    document.getElementById(STYLE_ID)?.remove();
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
  observer.observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ["data-response-update-turn", "data-response-update-thread"] });
  document.addEventListener("mouseover", onPointerOver, true);
  scan();

  window.__codexPlusAnswerMeta = {
    version: VERSION,
    destroy,
    health: () => ({ ready: !destroyed, answerSelector: ANSWER_SELECTOR, actionRowSelector: ACTION_ROW_SELECTOR }),
  };
})();
