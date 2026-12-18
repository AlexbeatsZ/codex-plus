(() => {
  "use strict";
  window.__codexPlusContextUsage?.destroy?.();

  const ATTR = "data-codex-plus-context-usage";
  const WARNING = "data-codex-plus-context-warning";
  const RING_LABEL = /context (?:usage|window)|上下文用量|背景信息用量|背景資訊用量/i;
  const warningText = "上下文窗口为 258k。这个值也可能来自默认回退，请核对模型能力；部分 Astra 模型的官方窗口本来就是 258k。";
  const LABEL = /^(?:Context window|背景信息窗口|上下文窗口|上下文視窗|背景資訊視窗)\s*[:：]?$/i;
  const panels = new Set();
  const rings = new Set();
  const originals = new Map();
  const style = document.createElement("style");
  style.textContent = `[${WARNING}] { color: #ef4444 !important; }`;
  document.head.append(style);
  let destroyed = false;
  let queued = false;
  let timer = null;

  function isTokenUsage(value) {
    return value && typeof value === "object" && value.total && value.last
      && typeof value.total === "object" && typeof value.last === "object"
      && ("inputTokens" in value.total || "outputTokens" in value.total);
  }

  function nativeUsage(fiber, summary) {
    const seen = new Set();
    for (let hook = fiber.memoizedState; hook && !seen.has(hook) && seen.size < 80; hook = hook.next) {
      seen.add(hook);
      if (!isTokenUsage(hook.memoizedState) && !isTokenUsage(hook.queue?.value)) continue;
      // The accessory and the hook may be from the previous render. Verify
      // their relationship before reading the newer shared snapshot.
      if (summary && ![hook.memoizedState, hook.queue?.value].some(info =>
        isTokenUsage(info) && info.last.totalTokens === summary.usedTokens
        && info.modelContextWindow === summary.contextWindow)) continue;
      // useSyncExternalStore's shared queue reads the current subscription even
      // when the DOM's fiber pointer refers to the previous React alternate.
      try {
        const value = typeof hook.queue?.getSnapshot === "function"
          ? hook.queue.getSnapshot() : hook.memoizedState;
        return { found: true, info: isTokenUsage(value) ? value : null };
      } catch { return { found: true, info: null }; }
    }
    return { found: false, info: null };
  }

  function context(element) {
    const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith("__reactFiber$"));
    let hostId = null;
    let threadId = null;
    let summary = null;
    let native = { found: false, info: null };
    for (let fiber = element[key], depth = 0; fiber && depth < 100; fiber = fiber.return, depth++) {
      const props = fiber.memoizedProps;
      const host = props?.hostId || props?.permissionsHostId;
      const id = props?.conversationId || props?.threadId;
      if (threadId && ((id && id !== threadId) || (host && host !== hostId))) break;
      if (!hostId && typeof host === "string" && host) hostId = host;
      if (!native.found) native = nativeUsage(fiber, summary);
      if (!threadId && typeof id === "string" && id) {
        threadId = id;
        // New composers pass the ring through the model picker. Its own
        // conversationId precedes the component subscribing to token usage.
        const usage = props.leadingAccessory?.props?.contextUsage;
        if (!hostId || count(usage?.usedTokens) == null || !count(usage?.contextWindow)) break;
        summary = usage;
      }
      if (threadId && native.found) break;
    }
    threadId ||= location.pathname.match(/\/threads?\/([a-f0-9-]{36})(?:\/|$)/i)?.[1];
    const ref = threadId ? { threadId, hostId: hostId || "local" } : null;
    return {
      ref,
      info: ref ? (native.found ? native.info
        : window.__codexPlusModelRouting?.tokenUsage?.(ref.threadId, ref.hostId)) : null,
    };
  }

  function count(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function restoreRing(ring) {
    ring.removeAttribute(WARNING);
    const previous = originals.get(ring);
    if (previous) {
      for (const [key, value] of Object.entries(previous)) {
        if (value == null) ring.removeAttribute(key);
        else ring.setAttribute(key, value);
      }
      originals.delete(ring);
    }
  }

  function renderRing(ring) {
    if (!ring.isConnected) { restoreRing(ring); rings.delete(ring); return; }
    const { info } = context(ring);
    if (count(info?.modelContextWindow) !== 258400) { restoreRing(ring); return; }
    if (!originals.has(ring)) originals.set(ring, { title: ring.getAttribute("title"), "aria-description": ring.getAttribute("aria-description") });
    ring.setAttribute(WARNING, "");
    if (ring.getAttribute("title") !== warningText) ring.setAttribute("title", warningText);
    if (ring.getAttribute("aria-description") !== warningText) ring.setAttribute("aria-description", warningText);
  }

  function render(panel) {
    if (!panel.isConnected) { panels.delete(panel); return; }
    const { ref, info } = context(panel);
    let block = panel.querySelector(`[${ATTR}]`);
    if (!block) {
      block = document.createElement("div");
      block.setAttribute(ATTR, "");
      block.style.cssText = "margin-top:6px;padding-top:6px;border-top:1px solid currentColor;text-align:left;font:inherit;font-variant-numeric:tabular-nums;line-height:1.5";
      panel.append(block);
    }
    const zh = /zh/i.test(document.documentElement.lang || navigator.language) || /背景|上下文/.test(panel.firstElementChild?.textContent || "");
    const format = (n) => n == null ? "—" : n.toLocaleString(zh ? "zh-CN" : "en-US");
    const input = count(info?.total?.inputTokens);
    const cached = count(info?.total?.cachedInputTokens);
    const output = count(info?.total?.outputTokens);
    const reasoning = count(info?.total?.reasoningOutputTokens);
    const hit = input > 0 && cached != null && cached <= input ? `${(cached / input * 100).toFixed(1)}%` : "—";
    const lines = zh
      ? [["会话累计", ""], ["输入", format(input)], ["缓存输入", format(cached)], ["缓存命中", hit], ["输出", format(output)], ...(reasoning == null ? [] : [["其中推理", format(reasoning)]])]
      : [["Conversation total", ""], ["Input", format(input)], ["Cached input", format(cached)], ["Cache hit", hit], ["Output", format(output)], ...(reasoning == null ? [] : [["Reasoning", format(reasoning)]])];
    const warning = count(info?.modelContextWindow) === 258400;
    const signature = JSON.stringify([ref, lines, warning]);
    if (block.dataset.signature === signature) return;
    block.dataset.signature = signature;
    block.replaceChildren(...lines.map(([label, value], index) => {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;gap:16px;white-space:nowrap";
      const name = document.createElement("span"); name.textContent = label;
      const number = document.createElement("span"); number.textContent = value;
      if (index === 0) { row.style.opacity = ".6"; row.style.marginBottom = "2px"; }
      row.append(name, number);
      return row;
    }));
    if (warning) {
      const note = document.createElement("div");
      note.textContent = warningText;
      note.style.cssText = "color:#ef4444;max-width:280px;white-space:normal;margin-top:6px";
      block.append(note);
    }
    panel.style.minWidth = "220px";
  }

  function scan() {
    if (destroyed) return;
    queued = false;
    for (const ring of document.querySelectorAll('[role="img"][aria-label]')) {
      if (RING_LABEL.test(ring.getAttribute("aria-label")) && ring.querySelector("svg circle")) rings.add(ring);
    }
    for (const tooltip of document.querySelectorAll('[role="tooltip"], [data-radix-popper-content-wrapper]')) {
      for (const label of tooltip.querySelectorAll("span")) {
        if (!LABEL.test(label.textContent.trim())) continue;
        const panel = label.parentElement;
        if (panel && panel.children.length >= 2) panels.add(panel);
      }
    }
    for (const panel of panels) render(panel);
    for (const ring of rings) renderRing(ring);
    if ((panels.size || rings.size) && !timer) timer = setInterval(() => {
      for (const panel of panels) render(panel);
      for (const ring of rings) renderRing(ring);
      if (!panels.size && !rings.size) { clearInterval(timer); timer = null; }
    }, 750);
  }

  const observer = new MutationObserver((changes) => {
    if (queued || !changes.some((change) => change.type === "attributes" || [...change.addedNodes].some((node) => node.nodeType === 1 && !node.closest?.(`[${ATTR}]`)))) return;
    queued = true;
    queueMicrotask(scan);
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
  window.__codexPlusContextUsage = {
    destroy() {
      destroyed = true;
      observer.disconnect();
      if (timer) clearInterval(timer);
      for (const block of document.querySelectorAll(`[${ATTR}]`)) block.remove();
      for (const ring of rings) restoreRing(ring);
      style.remove();
      panels.clear();
      rings.clear();
    },
  };
  scan();
})();
