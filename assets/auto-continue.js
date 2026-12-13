(() => {
  "use strict";
  const core = window.__codexPlusCore;
  const VERSION = 1;
  if (window.__codexPlusAutoContinue?.version === VERSION) return;
  window.__codexPlusAutoContinue?.destroy?.();

  const ATTR = "data-codex-plus-auto-continue";
  const STYLE_ID = "codex-plus-auto-continue-style";
  const CONTINUE_PROMPT = "刚才因为额度耗尽任务中断，现已自动恢复（由 codex-plus 自动发送）。请直接从中断处继续未完成的任务，不要重复已完成的工作。";
  const POLL_MS = 15000;
  const STAGGER_MS = 3000;
  const MAX_CONSECUTIVE_FAILURES = 5;
  const QUOTA_ERROR_RE = /usage.?limit|rate.?limit|subscription_exhausted|subscription_reserve_reached|额度已达|额度耗尽|没有可用账户|保留或临时使用额度|limit_reached/i;
  const MODEL_TEXT_RE = /^(?:GPT-\d|Codex\/|o[1-9](?:\b|-)|Claude\b|Gemini\b)/i;
  const MODEL_LABEL_RE = /select\s+model|model\s+picker|切换模型|选择模型|模型/i;

  const enabledThreads = new Set();
  // threadId -> { channel, failedAt, lastResetVersion, attempts, nextCheckAt }
  const waitingThreads = new Map();
  const recentAutoDispatches = new Map();
  const inFlightDispatches = new Set();
  const buttons = new Map();
  const diagnostics = [];

  let destroyed = false;
  let pendingDraftArmed = false;
  let stateLoaded = false;
  let lastKnownResetVersion = 0;
  let subscribedManager = null;
  let unsubscribeManager = null;
  let pollTimer = null;
  let managerTimer = null;
  let scanQueued = false;
  let polling = false;
  let observer = null;

  function diagnostic(event, detail = {}) {
    core?.pushDiagnostic?.(diagnostics, 60, event, detail);
  }

  function installStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .cp-auto-continue-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 26px;
        padding: 0 9px;
        margin-left: 4px;
        border: 1px solid rgba(128, 128, 136, 0.28);
        border-radius: 999px;
        background: transparent;
        color: inherit;
        opacity: 0.72;
        font: inherit;
        font-size: 12px;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
      }
      .cp-auto-continue-btn:hover {
        opacity: 1;
        background: rgba(128, 128, 136, 0.14);
      }
      .cp-auto-continue-btn[data-active="true"] {
        opacity: 1;
        color: #339cff;
        border-color: rgba(51, 156, 255, 0.48);
        background: rgba(51, 156, 255, 0.12);
      }
      .cp-auto-continue-btn[data-waiting="true"] {
        color: #60b0ff;
        border-color: rgba(51, 156, 255, 0.65);
        background: rgba(51, 156, 255, 0.18);
      }
      .cp-auto-continue-btn svg {
        width: 13px;
        height: 13px;
        flex: 0 0 auto;
      }
      .cp-auto-continue-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: currentColor;
        flex: 0 0 auto;
      }
    `;
    document.head.appendChild(style);
  }

  function iconSvg() {
    return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>';
  }

  function getManager() {
    return window.__codexPlusModelRouting?.conversationManager?.("local") || null;
  }

  function threadIdForElement(element) {
    const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith("__reactFiber$"));
    if (key) {
      for (let fiber = element[key], depth = 0; fiber && depth < 120; fiber = fiber.return, depth += 1) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== "object") continue;
        const id = props.conversationId || props.threadId;
        if (typeof id === "string" && id) return id;
      }
    }
    return location.pathname.match(/\/threads?\/([a-f0-9-]{36})(?:\/|$)/i)?.[1] || null;
  }

  function isQuotaError(error) {
    if (!error) return false;
    const info = typeof error === "string" ? error : (error.codexErrorInfo || error.errorInfo || error.code || error.type || "");
    if (info === "usageLimitExceeded") {
      if (error.limitId === "image_gen") return false;
      return true;
    }
    const text = [
      typeof error === "string" ? error : "",
      typeof info === "string" ? info : "",
      typeof error.message === "string" ? error.message : "",
      typeof error.additionalDetails === "string" ? error.additionalDetails : "",
    ].join(" ");
    if (/image_gen/i.test(text)) return false;
    return QUOTA_ERROR_RE.test(text);
  }

  function channelForThread(threadId, fallbackChannel = "") {
    const manager = getManager();
    const conv = manager?.getConversation?.(threadId);
    const model = String(
      conv?.latestModel
      || conv?.latestCollaborationMode?.settings?.model
      || window.__codexPlusModelRouting?.threadModel?.(threadId)
      || "",
    );
    if (model.startsWith("cp-pool-")) return "subscription";
    if (model.startsWith("cp-")) return "external";
    if (fallbackChannel === "subscription" || fallbackChannel === "official") return fallbackChannel;
    return "official";
  }

  function isThreadIdle(manager, threadId) {
    if (!manager || !threadId) return false;
    const conv = manager.getConversation?.(threadId);
    if (!conv) return true;
    const status = String(conv.status?.type || conv.status || "idle").toLowerCase();
    if (["inprogress", "in_progress", "running", "active", "streaming"].includes(status)) return false;
    if (conv.hasActiveTurn === true || conv.isStreaming === true) return false;
    if (Array.isArray(conv.pendingApprovals) && conv.pendingApprovals.length > 0) return false;
    if (Array.isArray(conv.turns) && conv.turns.length > 0) {
      const last = conv.turns[conv.turns.length - 1];
      const lastStatus = String(last?.status || "").toLowerCase();
      if (["inprogress", "in_progress", "running", "pending"].includes(lastStatus)) return false;
    }
    return true;
  }

  function armWaiting(threadId, channel, source) {
    if (!threadId || !enabledThreads.has(threadId)) return;
    const resolvedChannel = channelForThread(threadId, channel);
    if (resolvedChannel === "external") {
      diagnostic("auto-continue-external-unsupported", { threadId, source });
      return;
    }
    const now = Date.now();
    const previous = waitingThreads.get(threadId);
    const lastAuto = recentAutoDispatches.get(threadId) || 0;
    const immediateRefail = lastAuto > 0 && now - lastAuto < 90_000;
    const attempts = immediateRefail ? (previous?.attempts || 0) + 1 : 0;
    if (attempts >= MAX_CONSECUTIVE_FAILURES) {
      waitingThreads.delete(threadId);
      diagnostic("auto-continue-max-retries-reached", { threadId, attempts });
      refreshButtons();
      return;
    }
    const backoffMs = attempts === 0 ? 5000 : Math.min(600_000, 60_000 * Math.pow(2, attempts - 1));
    waitingThreads.set(threadId, {
      channel: resolvedChannel,
      failedAt: now,
      lastResetVersion: lastKnownResetVersion,
      attempts,
      nextCheckAt: now + backoffMs,
    });
    diagnostic("auto-continue-waiting", { threadId, channel: resolvedChannel, source, attempts });
    ensurePolling();
    refreshButtons();
  }

  function clearWaiting(threadId, reason) {
    if (waitingThreads.delete(threadId)) {
      diagnostic("auto-continue-cleared", { threadId, reason });
      refreshButtons();
    }
  }

  async function setThreadEnabled(threadId, enabled) {
    if (!threadId) {
      pendingDraftArmed = enabled;
      refreshButtons();
      return;
    }
    if (enabled) {
      enabledThreads.add(threadId);
    } else {
      enabledThreads.delete(threadId);
      waitingThreads.delete(threadId);
    }
    refreshButtons();
    try {
      await core.invoke("/automation/auto-continue/set", { threadId, enabled });
    } catch (error) {
      diagnostic("auto-continue-save-failed", { threadId, message: String(error?.message || error) });
    }
    if (enabled) {
      ensurePolling();
      void pollOnce();
    }
  }

  async function loadPersistedState() {
    if (stateLoaded) return;
    stateLoaded = true;
    try {
      const result = await core.invoke("/automation/auto-continue/get", {});
      const threads = result?.threads;
      if (threads && typeof threads === "object") {
        for (const [id, on] of Object.entries(threads)) {
          if (on === true) enabledThreads.add(id);
        }
      }
      refreshButtons();
      if (enabledThreads.size > 0) void pollOnce();
    } catch (error) {
      stateLoaded = false;
      diagnostic("auto-continue-load-failed", { message: String(error?.message || error) });
    }
  }

  function handleNotification(notification) {
    if (destroyed || !notification || typeof notification !== "object") return;
    const method = String(notification.method || "");
    const params = notification.params || {};
    const threadId = String(params.threadId || params.conversationId || params.turn?.threadId || "");
    if (!threadId) return;

    if (method === "turn/started") {
      if (pendingDraftArmed && !enabledThreads.has(threadId)) {
        pendingDraftArmed = false;
        void setThreadEnabled(threadId, true);
      }
      if (!inFlightDispatches.has(threadId)) {
        clearWaiting(threadId, "user-turn-started");
      }
      return;
    }

    if (method === "error") {
      if (params.willRetry === true) return;
      if (isQuotaError(params.error)) {
        armWaiting(threadId, "", "notification-error");
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = params.turn || {};
      const status = String(turn.status || "").toLowerCase();
      if (status === "failed" && isQuotaError(turn.error)) {
        armWaiting(threadId, "", "turn-completed-failed");
      } else if (status === "completed" || status === "interrupted" || status === "cancelled") {
        clearWaiting(threadId, `turn-${status}`);
      }
    }
  }

  function bindManager() {
    const manager = getManager();
    if (!manager || manager === subscribedManager) return !!subscribedManager;
    if (unsubscribeManager) {
      try { unsubscribeManager(); } catch {}
      unsubscribeManager = null;
    }
    subscribedManager = manager;
    const addCb = manager.events?.addNotificationCallback;
    if (typeof addCb === "function") {
      unsubscribeManager = addCb.call(
        manager.events,
        ["error", "turn/completed", "turn/started"],
        handleNotification,
      );
      diagnostic("auto-continue-manager-bound");
    }
    return true;
  }

  async function dispatchContinue(threadId) {
    if (inFlightDispatches.has(threadId) || !enabledThreads.has(threadId)) return false;
    const manager = getManager();
    if (!manager) return false;
    if (!isThreadIdle(manager, threadId)) {
      diagnostic("auto-continue-deferred-busy", { threadId });
      return false;
    }
    inFlightDispatches.add(threadId);
    recentAutoDispatches.set(threadId, Date.now());
    try {
      if (typeof manager.sendFollowUpMessage === "function") {
        await manager.sendFollowUpMessage(threadId, { prompt: CONTINUE_PROMPT });
      } else if (typeof manager.requestClient?.sendRequest === "function") {
        await manager.requestClient.sendRequest("turn/start", {
          threadId,
          input: [{ type: "text", text: CONTINUE_PROMPT }],
        });
      } else {
        throw new Error("当前客户端缺少发送续跑消息接口");
      }
      waitingThreads.delete(threadId);
      diagnostic("auto-continue-sent", { threadId });
      refreshButtons();
      return true;
    } catch (error) {
      diagnostic("auto-continue-send-failed", { threadId, message: String(error?.message || error) });
      const entry = waitingThreads.get(threadId);
      if (entry) {
        entry.attempts += 1;
        entry.nextCheckAt = Date.now() + Math.min(300_000, 30_000 * entry.attempts);
      }
      return false;
    } finally {
      inFlightDispatches.delete(threadId);
    }
  }

  async function pollOnce() {
    if (destroyed || polling) return;
    if (enabledThreads.size === 0 && waitingThreads.size === 0) return;
    polling = true;
    try {
      bindManager();
      let checkOfficial = false;
      let checkPool = false;
      for (const entry of waitingThreads.values()) {
        if (entry.channel === "official") checkOfficial = true;
        if (entry.channel === "subscription") checkPool = true;
      }
      const status = await core.invoke("/automation/status", { checkOfficial, checkPool });
      if (!status || status.status !== "ok") return;
      const resetVer = Number(status.resetCreditVersion || 0);
      if (Number.isFinite(resetVer) && resetVer > lastKnownResetVersion) {
        lastKnownResetVersion = resetVer;
      }
      // Absorb backend-recorded 429 quota failures for enabled threads that are currently idle.
      const failures = status.threadFailures && typeof status.threadFailures === "object"
        ? status.threadFailures
        : {};
      const manager = getManager();
      for (const threadId of enabledThreads) {
        if (waitingThreads.has(threadId) || inFlightDispatches.has(threadId)) continue;
        const failure = failures[threadId];
        if (!failure) continue;
        const failedAtMs = Number(failure.at || 0) * 1000;
        const lastAuto = recentAutoDispatches.get(threadId) || 0;
        if (failedAtMs > lastAuto && isThreadIdle(manager, threadId)) {
          armWaiting(threadId, failure.channel, "backend-429");
        }
      }

      // If we newly detected a waiting thread, refresh readiness immediately on next cycle.
      const now = Date.now();
      const readyIds = [];
      for (const [threadId, entry] of waitingThreads.entries()) {
        if (!enabledThreads.has(threadId)) {
          waitingThreads.delete(threadId);
          continue;
        }
        const resetBumped = resetVer > entry.lastResetVersion;
        if (!resetBumped && now < entry.nextCheckAt) continue;
        if (entry.channel === "subscription") {
          if (status.poolReady === true) readyIds.push(threadId);
        } else if (entry.channel === "official") {
          const nativeBlocked = window.__codexPlusQuotaRouting?.isLoginQuotaBlocked?.();
          if (status.officialReady === true || (nativeBlocked === false && resetBumped)) {
            readyIds.push(threadId);
          }
        }
      }

      for (let i = 0; i < readyIds.length; i += 1) {
        if (destroyed) break;
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, STAGGER_MS));
        await dispatchContinue(readyIds[i]);
      }
    } catch (error) {
      diagnostic("auto-continue-poll-failed", { message: String(error?.message || error) });
    } finally {
      polling = false;
      if (waitingThreads.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      refreshButtons();
    }
  }

  function ensurePolling() {
    if (destroyed || pollTimer) return;
    pollTimer = setInterval(() => {
      if (waitingThreads.size > 0 || enabledThreads.size > 0) void pollOnce();
    }, POLL_MS);
  }

  function knownModelNames() {
    const names = new Set();
    const state = window.__codexPlusModelRouting?.state;
    if (state?.officialNames instanceof Map) {
      for (const name of state.officialNames.keys()) names.add(name);
    }
    if (Array.isArray(state?.catalog)) {
      for (const entry of state.catalog) {
        if (entry?.displayName) names.add(String(entry.displayName).trim());
      }
    }
    return names;
  }

  function isModelPickerButton(button, modelNames) {
    if (!button || button.hasAttribute(ATTR) || button.closest(`[${ATTR}]`)) return false;
    if (button.closest(".cp-account-dialog, .cp-api-dialog")) return false;
    const text = core.text(button);
    const label = `${button.getAttribute("aria-label") || ""} ${button.getAttribute("title") || ""}`.trim();
    const hasPopup = button.hasAttribute("aria-haspopup")
      || button.hasAttribute("aria-expanded")
      || button.hasAttribute("data-state");
    if (!hasPopup && !MODEL_LABEL_RE.test(label)) return false;
    if (MODEL_LABEL_RE.test(label)) return true;
    if (!text || text.length > 64) return false;
    if (MODEL_TEXT_RE.test(text)) return true;
    for (const name of modelNames) {
      if (name && (text === name || text.startsWith(`${name} `))) return true;
    }
    return false;
  }

  function hasComposerSibling(button) {
    let cur = button.parentElement;
    for (let depth = 0; cur && depth < 8; depth += 1, cur = cur.parentElement) {
      if (cur.querySelector('textarea, [contenteditable="true"], [role="textbox"]')) return cur;
    }
    return null;
  }

  function updateButton(button, anchor) {
    const threadId = threadIdForElement(anchor) || threadIdForElement(button);
    button.dataset.threadId = threadId || "";
    const active = threadId ? enabledThreads.has(threadId) : pendingDraftArmed;
    const waiting = !!(threadId && waitingThreads.has(threadId));
    button.setAttribute("data-active", active ? "true" : "false");
    button.setAttribute("data-waiting", waiting ? "true" : "false");
    button.setAttribute("aria-pressed", active ? "true" : "false");
    const label = waiting ? "待续跑" : "自动继续";
    const title = waiting
      ? "当前任务因额度不足中断，额度恢复后将自动发送继续"
      : active
        ? "已开启：当前任务若因额度不足中断，额度恢复后自动发送继续"
        : "开启后：当前任务若因额度不足中断，额度恢复后自动发送继续";
    if (button.title !== title) button.title = title;
    const textEl = button.querySelector(".cp-auto-continue-label");
    if (textEl && textEl.textContent !== label) textEl.textContent = label;
    const dot = button.querySelector(".cp-auto-continue-dot");
    if (dot) dot.style.display = waiting ? "inline-block" : "none";
  }

  function refreshButtons() {
    for (const [anchor, button] of buttons.entries()) {
      if (!anchor.isConnected || !button.isConnected) {
        button.remove();
        buttons.delete(anchor);
        continue;
      }
      updateButton(button, anchor);
    }
  }

  function scanComposerButtons() {
    if (destroyed) return;
    scanQueued = false;
    installStyle();
    const modelNames = knownModelNames();
    const seenComposers = new Set();
    for (const button of document.querySelectorAll("button")) {
      if (!isModelPickerButton(button, modelNames)) continue;
      const composer = hasComposerSibling(button);
      if (!composer || seenComposers.has(composer)) continue;
      seenComposers.add(composer);
      let toggle = buttons.get(button);
      if (!toggle || !toggle.isConnected) {
        // Avoid duplicates inside the same composer toolbar.
        const existing = composer.querySelector(`button[${ATTR}]`);
        if (existing && existing !== toggle) existing.remove();
        toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "cp-auto-continue-btn";
        toggle.setAttribute(ATTR, "true");
        toggle.innerHTML = `${iconSvg()}<span class="cp-auto-continue-label">自动继续</span><span class="cp-auto-continue-dot" style="display:none"></span>`;
        toggle.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const threadId = threadIdForElement(button) || threadIdForElement(toggle);
          const next = threadId ? !enabledThreads.has(threadId) : !pendingDraftArmed;
          void setThreadEnabled(threadId, next);
        });
        button.insertAdjacentElement("afterend", toggle);
        buttons.set(button, toggle);
      }
      updateButton(toggle, button);
    }
    refreshButtons();
  }

  function scheduleScan() {
    if (destroyed || scanQueued) return;
    scanQueued = true;
    queueMicrotask(scanComposerButtons);
  }

  function install() {
    if (destroyed) return;
    installStyle();
    void loadPersistedState();
    bindManager();
    if (!subscribedManager && !managerTimer) {
      let attempts = 0;
      managerTimer = setInterval(() => {
        attempts += 1;
        if (destroyed || bindManager() || attempts >= 60) {
          clearInterval(managerTimer);
          managerTimer = null;
        }
      }, 1000);
    }
    if (!observer && document.body) {
      observer = new MutationObserver((changes) => {
        if (scanQueued) return;
        const relevant = changes.some((change) =>
          [...change.addedNodes].some((node) => node.nodeType === 1 && !node.closest?.(`[${ATTR}]`)),
        );
        if (relevant) scheduleScan();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    scheduleScan();
  }

  window.__codexPlusAutoContinue = {
    version: VERSION,
    CONTINUE_PROMPT,
    install,
    pollOnce,
    scan: scanComposerButtons,
    setThreadEnabled,
    handleNotificationForTest: handleNotification,
    state: {
      enabledThreads,
      waitingThreads,
      diagnostics,
    },
    health: () => ({
      installed: !destroyed,
      managerBound: !!subscribedManager,
      enabledCount: enabledThreads.size,
      waitingCount: waitingThreads.size,
      buttonCount: buttons.size,
    }),
    destroy() {
      destroyed = true;
      if (observer) { observer.disconnect(); observer = null; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (managerTimer) { clearInterval(managerTimer); managerTimer = null; }
      if (unsubscribeManager) { try { unsubscribeManager(); } catch {} unsubscribeManager = null; }
      for (const button of buttons.values()) button.remove();
      buttons.clear();
      document.getElementById(STYLE_ID)?.remove();
    },
  };

  install();
})();
