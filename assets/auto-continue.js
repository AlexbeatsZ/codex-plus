(() => {
  "use strict";
  const core = window.__codexPlusCore;
  const String = window.String;
  const VERSION = 4;
  if (window.__codexPlusAutoContinue?.version === VERSION) return;
  window.__codexPlusAutoContinue?.destroy?.();

  const ATTR = "data-codex-plus-auto-continue";
  const STYLE_ID = "codex-plus-auto-continue-style";
  const CONTINUE_PROMPT = "刚才因为额度耗尽任务中断，现已自动恢复（由 codex-plus 自动发送）。请直接从中断处继续未完成的任务，不要重复已完成的工作。";
  const POLL_MS = 15000;
  const STAGGER_MS = 3000;
  const MAX_CONSECUTIVE_FAILURES = 5;
  const QUOTA_ERROR_RE = /usage.?limit|rate.?limit|subscription_exhausted|subscription_reserve_reached|subscription_reserve_busy|subscription_quota_unknown|额度已达|额度耗尽|没有可用账户|保留或临时使用额度|账户接近保留额度|保留额度暂无法确认|limit_reached/i;
  const MODEL_TEXT_RE = /^(?:GPT-\d|Codex\/|o[1-9](?:\b|-)|Claude\b|Gemini\b)/i;
  const MODEL_LABEL_RE = /select\s+model|model\s+picker|切换模型|选择模型|模型/i;

  const enabledThreads = new Set();
  // threadId -> { channel, failedAt, lastResetVersion, attempts, nextCheckAt }
  const waitingThreads = new Map();
  const consecutiveFailures = new Map();
  const recentAutoDispatches = new Map();
  const inFlightDispatches = new Set();
  const handledTurns = new Map();
  const chatStates = new Map();
  const buttons = new Map();
  const diagnostics = [];

  let destroyed = false;
  let draftPicker = null;
  let chatTimer = null;
  let scanTimer = null;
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
        flex: 0 0 auto;
        gap: 5px;
        height: 26px;
        padding: 0 9px;
        margin: 0 4px;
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
        pointer-events: auto;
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
      form[data-chatgpt-composer] .cp-auto-continue-btn {
        align-self: center;
        margin: 0 3px;
        padding: 0 6px;
      }
      @media (max-width: 600px) {
        form[data-chatgpt-composer] .cp-auto-continue-label { display: none; }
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

  function getRequestClient() {
    return window.__codexPlusModelRouting?.requestClient?.("local") || getManager()?.requestClient || null;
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

  function isQuotaError(error) {
    if (!error) return false;
    const info = typeof error === "string" ? error : (error.codexErrorInfo || error.errorInfo || error.code || error.type || "");
    if (/image_gen|pool_disabled/i.test([error.limitId, info, error.message, error.additionalDetails].join(" "))) return false;
    if (info === "usageLimitExceeded") return true;
    const text = [
      typeof error === "string" ? error : "",
      typeof info === "string" ? info : "",
      typeof error.message === "string" ? error.message : "",
      typeof error.additionalDetails === "string" ? error.additionalDetails : "",
    ].join(" ");
    if (/image_gen/i.test(text)) return false;
    return QUOTA_ERROR_RE.test(text);
  }

  function channelForModel(model, fallbackChannel = "") {
    const id = String(model || "");
    if (id.startsWith("cp-pool-")) return "subscription";
    if (id.startsWith("cp-")) return "external";
    if (!id && (fallbackChannel === "subscription" || fallbackChannel === "official")) return fallbackChannel;
    return "official";
  }

  function channelForThread(threadId, fallbackChannel = "", threadRecord = null) {
    const manager = getManager();
    const conv = manager?.getConversation?.(threadId);
    const model = String(
      threadRecord?.model
      || conv?.latestModel
      || conv?.latestCollaborationMode?.settings?.model
      || window.__codexPlusModelRouting?.threadModel?.(threadId)
      || "",
    );
    return channelForModel(model, fallbackChannel);
  }

  function isThreadObjectIdle(thread) {
    if (!thread) return true;
    const status = String(thread.status?.type || thread.status || "idle").toLowerCase();
    if (["inprogress", "in_progress", "running", "active", "streaming"].includes(status)) return false;
    if (Array.isArray(thread.status?.activeFlags) && thread.status.activeFlags.length > 0) return false;
    if (thread.hasActiveTurn === true || thread.isStreaming === true) return false;
    if (Array.isArray(thread.pendingApprovals) && thread.pendingApprovals.length > 0) return false;
    if (Array.isArray(thread.turns) && thread.turns.length > 0) {
      const last = thread.turns[thread.turns.length - 1];
      const lastStatus = String(last?.status || "").toLowerCase();
      if (["inprogress", "in_progress", "running", "pending"].includes(lastStatus)) return false;
    }
    return true;
  }

  function isThreadIdle(manager, threadId) {
    if (!threadId) return false;
    const conv = manager?.getConversation?.(threadId);
    if (!conv) return true;
    return isThreadObjectIdle(conv);
  }

  async function readThreadLive(threadId, includeTurns = true) {
    const client = getRequestClient();
    if (!client || typeof client.sendRequest !== "function") return null;
    try {
      const res = await client.sendRequest("thread/read", { threadId, includeTurns }, { priority: "background", timeoutMs: 8000 });
      return res?.thread || res || null;
    } catch {
      return null;
    }
  }

  async function readLatest(threadId) {
    const live = await readThreadLive(threadId, false);
    if (!live || (live.id && live.id !== threadId) || !isThreadObjectIdle(live)) return null;
    // Current clients can page the latest turn without serializing every attachment.
    if (live.turns?.length) return live;
    try {
      const res = await getRequestClient().sendRequest("thread/turns/list",
        { threadId, limit: 1, sortDirection: "desc" }, { priority: "background", timeoutMs: 8000 });
      if (Array.isArray(res?.data)) return { ...live, turns: res.data };
    } catch (error) {
      if (!/unknown method|method not found|unsupported|-32601/i.test(String(error?.message || error))) return null;
    }
    const full = await readThreadLive(threadId, true);
    return full?.id === threadId ? full : null;
  }

  function armWaiting(threadId, channel, source, threadRecord = null) {
    if (!threadId || !enabledThreads.has(threadId)) return;
    const turnId = threadRecord?.turns?.at(-1)?.id;
    if (waitingThreads.has(threadId) || (turnId && handledTurns.get(threadId) === turnId)) return;
    const resolvedChannel = channelForThread(threadId, channel, threadRecord);
    if (resolvedChannel === "external") {
      diagnostic("auto-continue-external-unsupported", { threadId, source });
      return;
    }
    const now = Date.now();
    const lastAuto = recentAutoDispatches.get(threadId) || 0;
    const immediateRefail = lastAuto > 0 && now - lastAuto < 90_000;
    const attempts = immediateRefail ? (consecutiveFailures.get(threadId) || 0) + 1 : 0;
    if (attempts >= MAX_CONSECUTIVE_FAILURES) {
      waitingThreads.delete(threadId);
      void setThreadEnabled(threadId, false);
      diagnostic("auto-continue-max-retries-reached", { threadId, attempts });
      refreshButtons();
      return;
    }
    consecutiveFailures.set(threadId, attempts);
    const backoffMs = attempts === 0 ? 5000 : Math.min(600_000, 60_000 * Math.pow(2, attempts - 1));
    waitingThreads.set(threadId, {
      turnId, channel: resolvedChannel,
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
    consecutiveFailures.delete(threadId);
    if (waitingThreads.delete(threadId)) {
      diagnostic("auto-continue-cleared", { threadId, reason });
      refreshButtons();
    }
  }

  async function setThreadEnabled(threadId, enabled) {
    if (!threadId) {
      if (!enabled) draftPicker = null;
      refreshButtons();
      return;
    }
    if (enabled) {
      enabledThreads.add(threadId);
    } else {
      enabledThreads.delete(threadId);
      chatStates.delete(threadId);
      if (chatTimer && ![...enabledThreads].some(id => id.startsWith("chat:"))) {
        clearInterval(chatTimer);
        chatTimer = null;
      }
      if (pollTimer && ![...enabledThreads].some(id => !id.startsWith("chat:"))) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      recentAutoDispatches.delete(threadId);
      waitingThreads.delete(threadId);
      consecutiveFailures.delete(threadId);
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
      if (enabledThreads.size > 0) {
        ensurePolling();
        void pollOnce();
      }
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
      if (draftPicker && !isChat(draftPicker) && !enabledThreads.has(threadId)
          && (!draftPicker.isConnected || !threadIdForElement(draftPicker) || threadIdForElement(draftPicker) === threadId)) {
        draftPicker = null;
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
    if (manager && manager !== subscribedManager) {
      if (unsubscribeManager) {
        try { unsubscribeManager(); } catch {}
        unsubscribeManager = null;
      }
      subscribedManager = null;
      const addCb = manager.events?.addNotificationCallback;
      if (typeof addCb === "function") {
        unsubscribeManager = addCb.call(
          manager.events,
          ["error", "turn/completed", "turn/started"],
          handleNotification,
        );
        subscribedManager = manager;
        diagnostic("auto-continue-manager-bound");
      }
    }
    if (!getRequestClient() && typeof window.__codexPlusModelRouting?.install === "function") {
      try { void window.__codexPlusModelRouting.install(); } catch {}
    }
    return !!subscribedManager || !!getRequestClient();
  }

  async function dispatchContinue(threadId) {
    const pending = waitingThreads.get(threadId);
    if (destroyed || !pending || inFlightDispatches.has(threadId) || !enabledThreads.has(threadId)) return false;
    const manager = getManager();
    const client = getRequestClient();
    if (!manager && !client) return false;
    if (manager && (!manager.getConversation?.(threadId) || !isThreadIdle(manager, threadId))) {
      diagnostic("auto-continue-deferred-busy", { threadId });
      return false;
    }
    if (!subscribedManager && client) {
      const live = await readLatest(threadId);
      if (!live || !isThreadObjectIdle(live) || live.canAcceptDirectInput === false) return false;
      const last = live.turns?.at(-1);
      if (!last || last.status !== "failed" || (pending.turnId && last.id !== pending.turnId)
          || channelForThread(threadId, pending.channel, live) !== pending.channel) {
        clearWaiting(threadId, "turn-or-channel-changed");
        return false;
      }
      pending.turnId = last.id;
    }
    if (destroyed || !enabledThreads.has(threadId) || waitingThreads.get(threadId) !== pending) return false;
    inFlightDispatches.add(threadId);
    recentAutoDispatches.set(threadId, Date.now());
    try {
      if (typeof manager?.sendFollowUpMessage === "function") {
        await manager.sendFollowUpMessage(threadId, { prompt: CONTINUE_PROMPT });
      } else if (typeof client?.sendRequest === "function") {
        await client.sendRequest("turn/start", {
          threadId,
          input: [{ type: "text", text: CONTINUE_PROMPT }],
        });
      } else {
        throw new Error("当前客户端缺少发送续跑消息接口");
      }
      if (pending.turnId) handledTurns.set(threadId, pending.turnId);
      if (waitingThreads.get(threadId) === pending) waitingThreads.delete(threadId);
      diagnostic("auto-continue-sent", { threadId, transport: manager ? "manager" : "requestClient" });
      refreshButtons();
      return true;
    } catch (error) {
      diagnostic("auto-continue-send-failed", { threadId, message: String(error?.message || error) });
      const entry = waitingThreads.get(threadId);
      if (entry) {
        if (++entry.attempts >= MAX_CONSECUTIVE_FAILURES) {
          void setThreadEnabled(threadId, false);
          return false;
        }
        entry.nextCheckAt = Date.now() + Math.min(300_000, 30_000 * entry.attempts);
      }
      return false;
    } finally {
      inFlightDispatches.delete(threadId);
    }
  }

  async function inspectEnabledThreadsViaClient(failures) {
    const manager = getManager();
    const client = getRequestClient();
    for (const threadId of enabledThreads) {
      if (inFlightDispatches.has(threadId)) continue;
      if (threadId.startsWith("chat:") || waitingThreads.has(threadId)) continue;
      const failure = failures[threadId];
      const fresh = Number(failure?.at || 0) * 1000 > (recentAutoDispatches.get(threadId) || 0);
      if (subscribedManager) {
        if (fresh && isThreadIdle(manager, threadId)) {
          const conv = manager.getConversation?.(threadId);
          if (conv?.turns?.at(-1)?.status === "failed") armWaiting(threadId, failure.channel, "backend", conv);
        }
        continue;
      }
      if (!client) continue;
      const live = await readLatest(threadId);
      if (destroyed) return;
      if (!live || !isThreadObjectIdle(live)) continue;
      const last = live.turns?.at(-1);
      if (last?.status !== "failed") {
        if (last?.status === "completed") consecutiveFailures.delete(threadId);
        continue;
      }
      const matchesFailure = fresh && last.startedAt && Number(last.startedAt) <= failure.at
        && (!last.completedAt || failure.at <= Number(last.completedAt) + 2);
      if (isQuotaError(last.error) || (matchesFailure && !/image_gen|pool_disabled/i.test(JSON.stringify(last.error)))) {
        armWaiting(threadId, failure?.channel, "latest-turn", live);
      }
    }
  }

  async function pollOnce() {
    if (destroyed || polling) return;
    if (![...enabledThreads].some(id => !id.startsWith("chat:"))) return;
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
      const failures = status.threadFailures && typeof status.threadFailures === "object"
        ? status.threadFailures
        : {};
      await inspectEnabledThreadsViaClient(failures);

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
          if (status.officialReady === true) {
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
      if (waitingThreads.size === 0 && enabledThreads.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      refreshButtons();
    }
  }

  function ensurePolling() {
    if (destroyed) return;
    if (!chatTimer && [...enabledThreads].some(id => id.startsWith("chat:"))) {
      chatTimer = setInterval(refreshButtons, 1500);
    }
    if (pollTimer || ![...enabledThreads].some(id => !id.startsWith("chat:"))) return;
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
    if (button.getAttribute("data-composer-navigation-target") === "reasoning") return true;
    const text = core.text(button);
    const label = `${button.getAttribute("aria-label") || ""} ${button.getAttribute("title") || ""}`.trim();
    const hasPopup = button.hasAttribute("aria-haspopup")
      || button.hasAttribute("aria-expanded")
      || button.hasAttribute("data-state");
    if (!hasPopup && !MODEL_LABEL_RE.test(label)) return false;
    if (MODEL_LABEL_RE.test(label)) return true;
    if (!text || text.length > 80) return false;
    if (MODEL_TEXT_RE.test(text)) return true;
    for (const name of modelNames) {
      if (name && (text === name || text.startsWith(`${name} `))) return true;
    }
    return false;
  }

  function hasComposerSibling(button) {
    let cur = button.parentElement;
    // Modern Codex wraps the model picker inside nested @container and display:contents
    // elements (depth ~11 to ComposerLayoutFooter), so allow up to 20 levels.
    for (let depth = 0; cur && depth < 20; depth += 1, cur = cur.parentElement) {
      if (cur.querySelector('textarea, [contenteditable="true"], [role="textbox"]')) return cur;
    }
    return null;
  }

  function insertionAnchorForPicker(button) {
    // In 0.177+, the reasoning/model picker button sits inside an `absolute inset-0`
    // span inside an `@container/composer-control` wrapper inside a `relative flex`
    // slot. Step out of those internal layout spans so the injected toggle sits cleanly
    // in the Composer footer flex row right beside the model picker.
    const chatSlot = button.closest("[data-composer-model-picker]");
    if (chatSlot && isChat(button)) return chatSlot;
    let anchor = button;
    let cur = button.parentElement;
    for (let depth = 0; cur && depth < 4; depth += 1, cur = cur.parentElement) {
      const cls = String(cur.className || "");
      const isInternalWrapper =
        cur.tagName === "SPAN"
        && (cls.includes("absolute") || cls.includes("@container") || cls.includes("min-w-token-button-composer"));
      if (isInternalWrapper) {
        anchor = cur;
      } else {
        break;
      }
    }
    return anchor;
  }

  function isChat(picker) {
    return !!picker.closest("form[data-chatgpt-composer]");
  }

  // React retains alternate fibers. Read the committed props, including on a
  // reused picker when the user switches conversations without remounting.
  function chatProps(picker) {
    const key = Object.getOwnPropertyNames(picker).find(name => name.startsWith("__reactFiber$"));
    let fiber = picker[key];
    let root = fiber;
    while (root?.return) root = root.return;
    if (root?.stateNode?.current && root.stateNode.current !== root) fiber = fiber?.alternate;
    for (; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.composerController && "rateLimitSendBlocked" in props) return props;
    }
    return null;
  }

  function keyForPicker(picker) {
    if (!isChat(picker)) return threadIdForElement(picker);
    const props = chatProps(picker);
    const id = props ? props.conversationId : threadIdForElement(picker);
    return id ? "chat:" + id : null;
  }

  function chatSafe(props, controller) {
    return props?.composerController === controller && !props.isSubmitting && !props.isStreaming
      && !props.rateLimitSendBlocked && !props.rateLimitConversationSendBlocked
      && !props.rateLimitIsWorkPolicyViolation && !props.submissionBlocked
      && !props.isWaitingForFileUploads && !props.hasExternalAttachmentIntent
      && ![props.attachments, props.mcpAppAttachments, props.commentAttachments,
        props.selectedTextAttachments].some(items => items?.length);
  }

  function observeChat(picker, id) {
    const props = chatProps(picker);
    const visible = () => !destroyed && picker.isConnected && picker.getClientRects().length > 0
      && document.visibilityState !== "hidden" && enabledThreads.has(id) && keyForPicker(picker) === id;
    if (!props || !visible()) {
      if (chatStates.get(id)?.picker === picker) chatStates.delete(id);
      return;
    }
    const controller = props.composerController;
    const state = chatStates.get(id);
    const model = props.selectedModel?.slug;
    const blocked = props.rateLimitSendBlocked === true || props.rateLimitConversationSendBlocked === true;
    if (props.rateLimitIsWorkPolicyViolation || (state && (state.model !== model || state.controller !== controller))) {
      chatStates.delete(id);
      return;
    }
    if (props.isStreaming && !blocked) {
      chatStates.set(id, { picker, controller, model, streaming: true });
      return;
    }
    if (!state) return;
    if (blocked && state.streaming) state.waiting = true;
    if (props.isStreaming) return;
    if (!state.waiting || controller.hasText?.() !== false || controller.pendingSubmit
        || props.isSubmitting || props.isWaitingForFileUploads || props.attachments?.length) {
      chatStates.delete(id);
      return;
    }
    if (blocked) return;
    chatStates.delete(id);
    if (!chatSafe(props, controller) || !controller.setText || !controller.requestSubmitWhenReady) return;
    // Use the Chat composer's own submission lifecycle. Never send its id to the local app-server.
    const deadline = Date.now() + 3000;
    const current = () => Date.now() <= deadline && visible() && chatSafe(chatProps(picker), controller)
      && chatProps(picker)?.selectedModel?.slug === model && controller.getText?.() === CONTINUE_PROMPT;
    try {
      controller.setText(CONTINUE_PROMPT);
      if (!current()) return;
      controller.requestSubmitWhenReady(current, () => diagnostic("auto-continue-chat-cancelled"));
      diagnostic("auto-continue-chat-requested");
    } catch {
      diagnostic("auto-continue-chat-failed");
    }
  }

  function updateButton(button, picker) {
    const threadId = keyForPicker(picker);
    const chat = isChat(picker);
    if (draftPicker === picker && threadId) {
      draftPicker = null;
      if (!enabledThreads.has(threadId)) void setThreadEnabled(threadId, true);
    }
    const old = button.dataset.threadId;
    if (old && old !== threadId && chatStates.get(old)?.picker === picker) chatStates.delete(old);
    button.dataset.threadId = threadId || "";
    const active = threadId ? enabledThreads.has(threadId) : draftPicker === picker;
    if (chat && active && threadId) observeChat(picker, threadId);
    const waiting = !!(threadId && (waitingThreads.has(threadId) || chatStates.get(threadId)?.waiting));
    button.setAttribute("data-active", active ? "true" : "false");
    button.setAttribute("data-waiting", waiting ? "true" : "false");
    button.setAttribute("aria-pressed", active ? "true" : "false");
    const label = waiting ? "待续跑" : "自动继续";
    const title = waiting
      ? "当前任务因额度不足中断，额度恢复后将自动发送继续"
      : active
        ? "已开启：当前任务若因额度不足中断，额度恢复后自动发送继续"
        : "开启后：当前任务若因额度不足中断，额度恢复后自动发送继续";
    const hint = chat ? title + "（仅当前可见聊天，需检测到生成中断和限额解除，草稿或附件会取消续跑）" : title;
    if (button.title !== hint) button.title = hint;
    if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
    const textEl = button.querySelector(".cp-auto-continue-label");
    if (textEl && textEl.textContent !== label) textEl.textContent = label;
    const dot = button.querySelector(".cp-auto-continue-dot");
    if (dot) dot.style.display = waiting ? "inline-block" : "none";
  }

  function refreshButtons() {
    for (const [picker, button] of buttons.entries()) {
      if (!picker.isConnected || !button.isConnected) {
        const old = button.dataset.threadId;
        if (chatStates.get(old)?.picker === picker) chatStates.delete(old);
        button.remove();
        buttons.delete(picker);
        continue;
      }
      updateButton(button, picker);
    }
  }

  function scanComposerButtons() {
    if (destroyed) return;
    scanQueued = false;
    installStyle();
    const modelNames = knownModelNames();
    const seenComposers = new Set();
    const candidates = new Set(document.querySelectorAll('button[data-composer-navigation-target="reasoning"]'));
    for (const editor of document.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"]')) {
      const scope = editor.closest('[data-composer-footer-responsive],form,[data-composer-layout],.composer') || editor.parentElement?.parentElement;
      if (scope) for (const picker of scope.querySelectorAll("button")) candidates.add(picker);
    }
    for (const picker of candidates) {
      if (!isModelPickerButton(picker, modelNames)) continue;
      const composer = hasComposerSibling(picker);
      if (!composer || seenComposers.has(composer)) continue;
      seenComposers.add(composer);
      let toggle = buttons.get(picker);
      if (!toggle || !toggle.isConnected) {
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
          const threadId = keyForPicker(picker);
          const next = threadId ? !enabledThreads.has(threadId) : draftPicker !== picker;
          if (!threadId) draftPicker = next ? picker : null;
          void setThreadEnabled(threadId, next);
        });
        const anchor = insertionAnchorForPicker(picker);
        anchor.insertAdjacentElement("afterend", toggle);
        buttons.set(picker, toggle);
      }
      updateButton(toggle, picker);
    }
    refreshButtons();
  }

  function scheduleScan() {
    if (destroyed || scanQueued) return;
    scanQueued = true;
    scanTimer = setTimeout(scanComposerButtons, 60);
  }

  function install() {
    if (destroyed) return;
    installStyle();
    void loadPersistedState();
    bindManager();
    if (!managerTimer) {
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
          [...change.addedNodes].some((node) => node.nodeType === 1 && !node.closest?.(`[${ATTR}]`)
            && (node.matches("button,textarea,[contenteditable=true],[role=textbox]")
              || node.querySelector("button,textarea,[contenteditable=true],[role=textbox]"))),
        );
        if (relevant) scheduleScan();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    scanComposerButtons();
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
      clientBound: !!getRequestClient(),
      enabledCount: enabledThreads.size,
      waitingCount: waitingThreads.size,
      buttonCount: buttons.size,
    }),
    destroy() {
      destroyed = true;
      if (scanTimer) clearTimeout(scanTimer);
      if (chatTimer) clearInterval(chatTimer);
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
