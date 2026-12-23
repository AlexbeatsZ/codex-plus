(() => {
  "use strict";
  // Remote-controls the ChatGPT desktop Chat composer via its existing
  // React composerController lifecycle. Renders no UI elements.
  const String = window.String;
  const VERSION = 4;
  if (window.__codexPlusChatBridge?.version === VERSION) return;
  window.__codexPlusChatBridge?.destroy?.();

  const EVENT_PATH = "/chat-bridge/event";
  const POLL_MS = 180;
  const SETTLE_MS = 180;
  const IDLE_TIMEOUT_MS = 180_000;
  const START_RESPONSE_TIMEOUT_MS = 60_000;
  const PREFERRED_SLUGS = ["gpt-6-2-instant", "gpt-6-2"];

  let active = null;
  let destroyed = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function sendEvent(payload) {
    if (typeof window.codexPlusInvoke !== "function") return;
    Promise.resolve(window.codexPlusInvoke(EVENT_PATH, payload, { timeoutMs: 10000 })).catch(() => {});
  }

  function findChatForm() {
    return document.querySelector("form[data-chatgpt-composer]");
  }

  function findModelPicker(form) {
    if (!form) return null;
    return form.querySelector('button[data-composer-navigation-target="reasoning"]')
      || form.querySelector("[data-composer-model-picker] button")
      || form.querySelector("button[aria-haspopup='menu']");
  }

  function getCommittedFiber(el) {
    if (!el) return null;
    const key = Object.getOwnPropertyNames(el).find((name) => name.startsWith("__reactFiber$"));
    if (!key) return null;
    let fiber = el[key];
    let root = fiber;
    while (root?.return) root = root.return;
    if (root?.stateNode?.current && root.stateNode.current !== root) fiber = fiber?.alternate;
    return fiber;
  }

  function getComposerProps(form) {
    const target = findModelPicker(form) || form?.querySelector("[contenteditable],textarea") || form;
    let fiber = getCommittedFiber(target);
    let submitProps = null;
    let pickerProps = null;
    for (let depth = 0; fiber && depth < 180; fiber = fiber.return, depth += 1) {
      const p = fiber.memoizedProps;
      if (!p || typeof p !== "object") continue;
      if (!submitProps && p.composerController && "rateLimitSendBlocked" in p) submitProps = p;
      if (!pickerProps && p.models?.versionOptions && typeof p.onModelChange === "function") pickerProps = p;
      if (submitProps && pickerProps) break;
    }
    return { submitProps, pickerProps };
  }

  function isComposerUnsafe(props) {
    if (!props) return "Chat 输入框尚未就绪";
    const ctrl = props.composerController;
    if (props.isStreaming || props.isSubmitting) return "桌面端 Chat 正在生成回答";
    if (ctrl?.pendingSubmit) return "桌面端 Chat 有待发送的消息";
    if (ctrl?.hasText?.() === true || String(ctrl?.getText?.() || "").trim()) {
      return "桌面端 Chat 输入框中有未发送的草稿";
    }
    if (props.isWaitingForFileUploads || props.hasExternalAttachmentIntent
      || [props.attachments, props.mcpAppAttachments, props.commentAttachments, props.selectedTextAttachments]
        .some((items) => Array.isArray(items) && items.length > 0)) {
      return "桌面端 Chat 输入框中包含附件";
    }
    return null;
  }

  function getSendBlockReason(props, { ignoreSubmissionBlocked = false } = {}) {
    if (!props) return { status: 503, code: "chat_unavailable", message: "Chat 输入框尚未就绪" };
    if (props.rateLimitIsWorkPolicyViolation) {
      return { status: 403, code: "policy_violation", message: "当前账号受策略限制，无法发送 Chat 消息" };
    }
    if (props.rateLimitSendBlocked || props.rateLimitConversationSendBlocked) {
      return { status: 429, code: "rate_limit_exceeded", message: "当前账号 Chat 额度已达限额" };
    }
    if (!ignoreSubmissionBlocked && props.submissionBlocked) {
      return { status: 409, code: "chat_blocked", message: "桌面端 Chat 当前阻止发送" };
    }
    return null;
  }

  function clickButton(matcher) {
    const buttons = Array.from(document.querySelectorAll("button"));
    const target = buttons.find(matcher);
    if (!target) return false;
    target.click();
    return true;
  }

  function isNewChatButton(btn) {
    const text = String(btn.textContent || "").replace(/\s+/g, " ").trim();
    return /^(新聊天|New chat)$/i.test(text);
  }

  function isTempChatButton(btn) {
    const aria = String(btn.getAttribute("aria-label") || "").trim();
    return /^(临时聊天|Temporary chat)$/i.test(aria);
  }

  function isStopButton(btn) {
    const aria = String(btn.getAttribute("aria-label") || "").trim();
    return /^(停止生成|停止|Stop generating|Stop streaming|Stop)$/i.test(aria);
  }

  async function waitFor(fn, timeoutMs, isCancelled) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (destroyed || isCancelled()) return null;
      const result = fn();
      if (result) return result;
      await sleep(100);
    }
    return null;
  }

  function assistantNodesForConversation(conversationId) {
    if (!conversationId) return [];
    const selector = `[data-chatgpt-selection-conversation-id=${JSON.stringify(String(conversationId))}]`;
    return Array.from(document.querySelectorAll(selector));
  }

  function ensureFreshTemporaryChat(preferredModel, temporary, isCancelled) {
    return (async () => {
      let form = findChatForm();
      let { submitProps, pickerProps } = getComposerProps(form);

      // Guard against overwriting an active draft or interrupting a live Chat turn.
      if (submitProps) {
        const unsafe = isComposerUnsafe(submitProps);
        if (unsafe) {
          throw { status: 409, code: "chat_composer_busy", message: unsafe };
        }
      }

      const alreadyEmptyTemp = submitProps
        && (!temporary || submitProps.isTemporaryChat === true)
        && form?.getAttribute("data-composer-placement") === "home"
        && assistantNodesForConversation(submitProps.conversationId).length === 0;

      if (!alreadyEmptyTemp) {
        if (!clickButton(isNewChatButton)) {
          throw { status: 503, code: "chat_nav_missing", message: "未找到桌面端“新聊天”按钮" };
        }
        const ready = await waitFor(() => {
          const f = findChatForm();
          if (!f) return null;
          const p = getComposerProps(f);
          if (!p.submitProps?.composerController?.setText) return null;
          if (f.getAttribute("data-composer-placement") !== "home"
            && assistantNodesForConversation(p.submitProps.conversationId).length > 0) {
            return null;
          }
          return { form: f, ...p };
        }, 6000, isCancelled);
        if (!ready) {
          if (isCancelled()) return null;
          throw { status: 503, code: "chat_unavailable", message: "未能切换到 Chat 新对话界面" };
        }
        form = ready.form;
        submitProps = ready.submitProps;
        pickerProps = ready.pickerProps;
      }

      if (temporary && submitProps.isTemporaryChat !== true) {
        if (clickButton(isTempChatButton)) {
          const tempReady = await waitFor(() => {
            const f = findChatForm();
            const p = getComposerProps(f);
            return p.submitProps?.isTemporaryChat === true ? { form: f, ...p } : null;
          }, 5000, isCancelled);
          if (tempReady) {
            form = tempReady.form;
            submitProps = tempReady.submitProps;
            pickerProps = tempReady.pickerProps;
          }
        }
      }

      await ensurePreferredModel(preferredModel, isCancelled);
      // Wait briefly for ChatGPT's new/temporary session toggle to finish
      // clearing its transient `submissionBlocked` guard before submitting.
      const unblocked = await waitFor(() => {
        const f = findChatForm();
        const p = getComposerProps(f);
        if (!p.submitProps?.composerController?.setText) return null;
        if (p.submitProps.rateLimitIsWorkPolicyViolation
          || p.submitProps.rateLimitSendBlocked
          || p.submitProps.rateLimitConversationSendBlocked) {
          return { form: f, ...p };
        }
        return p.submitProps.submissionBlocked ? null : { form: f, ...p };
      }, 3000, isCancelled);
      if (unblocked) return unblocked;
      form = findChatForm();
      const latest = getComposerProps(form);
      return { form, submitProps: latest.submitProps || submitProps, pickerProps: latest.pickerProps || pickerProps };
    })();
  }

  async function ensurePreferredModel(preferredModel, isCancelled) {
    const targets = [];
    if (preferredModel) targets.push(String(preferredModel));
    for (const slug of PREFERRED_SLUGS) {
      if (!targets.includes(slug)) targets.push(slug);
    }

    const { submitProps, pickerProps } = getComposerProps(findChatForm());
    const currentSlug = submitProps?.selectedModel?.slug;
    if (currentSlug && targets.includes(currentSlug)) return true;

    const versionGroups = pickerProps?.models?.versionOptions;
    if (!Array.isArray(versionGroups) || typeof pickerProps?.onModelChange !== "function") {
      return false;
    }
    let chosen = null;
    for (const slug of targets) {
      for (const group of versionGroups) {
        const hit = (group?.options || []).find((opt) => opt?.slug === slug && opt?.isAvailable !== false);
        if (hit) {
          chosen = { group, opt: hit };
          break;
        }
      }
      if (chosen) break;
    }
    if (!chosen) return false;

    try {
      pickerProps.onModelChange({
        slug: chosen.opt.slug,
        versionId: chosen.group.id,
        thinkingEffort: chosen.opt.thinkingEffort ?? null,
      });
    } catch {
      try { pickerProps.onModelChange(chosen.opt.slug); } catch { return false; }
    }
    await waitFor(() => {
      const p = getComposerProps(findChatForm()).submitProps;
      return targets.includes(p?.selectedModel?.slug) ? true : null;
    }, 1000, isCancelled);
    return targets.includes(getComposerProps(findChatForm()).submitProps?.selectedModel?.slug);
  }

  function domToMarkdown(root) {
    if (!root) return "";
    function walk(node, listDepth = 0) {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toUpperCase();
      if (["BUTTON", "SVG", "STYLE", "SCRIPT", "NOSCRIPT"].includes(tag)) return "";
      if (node.getAttribute?.("data-markdown-copy") === "exclude") return "";
      const cls = String(node.className || "");
      if (/\bsr-only\b/.test(cls)) return "";
      if (node.getAttribute?.("aria-hidden") === "true" && tag !== "PRE" && tag !== "CODE") {
        // Keep visible text inside decorative-free prose; skip icon badges.
        if (!node.textContent?.trim()) return "";
      }
      if (node.getAttribute?.("data-code-block") === "true"
        || node.getAttribute?.("data-markdown-copy") === "code-block") {
        const lang = node.getAttribute("data-language") || "";
        const copyHost = node.closest?.("[data-chatgpt-copy-code]");
        const raw = copyHost?.getAttribute("data-chatgpt-copy-code");
        const codeEl = node.querySelector("code, pre");
        const body = String(raw ?? (codeEl || node).textContent ?? "").replace(/\n$/, "");
        return `\n\n\`\`\`${lang}\n${body}\n\`\`\`\n\n`;
      }
      if (tag === "BR") return "\n";
      if (tag === "HR") return "\n\n---\n\n";
      if (tag === "PRE") {
        const code = node.querySelector("code");
        const langMatch = String(code?.className || "").match(/language-([a-zA-Z0-9_+-]+)/);
        const lang = langMatch ? langMatch[1] : "";
        const body = String((code || node).textContent || "").replace(/\n$/, "");
        return `\n\n\`\`\`${lang}\n${body}\n\`\`\`\n\n`;
      }
      if (tag === "CODE") {
        return `\`${node.textContent || ""}\``;
      }
      const children = Array.from(node.childNodes);
      const inner = () => children.map((child) => walk(child, listDepth)).join("");
      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        return `\n\n${"#".repeat(level)} ${inner().trim()}\n\n`;
      }
      if (tag === "STRONG" || tag === "B") return `**${inner()}**`;
      if (tag === "EM" || tag === "I") return `*${inner()}*`;
      if (tag === "A") {
        const label = inner().trim();
        const href = node.getAttribute("href");
        if (href && /^https?:\/\//i.test(href) && label && label !== href) {
          return `[${label}](${href})`;
        }
        return label || href || "";
      }
      if (tag === "UL" || tag === "OL") {
        let index = 1;
        const lines = [];
        for (const child of children) {
          if (child.nodeType !== 1 || child.tagName.toUpperCase() !== "LI") continue;
          const prefix = tag === "OL" ? `${index++}. ` : "- ";
          const indent = "  ".repeat(listDepth);
          const itemText = Array.from(child.childNodes)
            .map((c) => walk(c, listDepth + 1))
            .join("")
            .trim();
          if (itemText) lines.push(`${indent}${prefix}${itemText}`);
        }
        return `\n\n${lines.join("\n")}\n\n`;
      }
      if (tag === "BLOCKQUOTE") {
        const quoted = inner().trim().split("\n").map((line) => `> ${line}`).join("\n");
        return `\n\n${quoted}\n\n`;
      }
      if (tag === "P") {
        const text = inner().trim();
        return text ? `\n\n${text}\n\n` : "";
      }
      if (tag === "TR") {
        const cells = Array.from(node.children)
          .map((c) => walk(c, listDepth).replace(/\s+/g, " ").trim());
        return `${cells.join(" | ")}\n`;
      }
      return inner();
    }
    return walk(root)
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function extractAssistantNode(el) {
    let fiber = getCommittedFiber(el);
    let item = null;
    let turn = null;
    for (let depth = 0; fiber && depth < 50; fiber = fiber.return, depth += 1) {
      const p = fiber.memoizedProps;
      if (!p || typeof p !== "object") continue;
      if (!item && p.item && p.item.completed !== undefined) item = p.item;
      if (!turn && p.turn && p.turnId) turn = p;
      if (item && turn) break;
    }
    let text = "";
    if (typeof item?.content === "string" && item.content.trim()
      && !item.content.includes("::chatgpt-content-reference")) {
      text = item.content;
    } else {
      const mdEl = el.querySelector('[data-markdown-text-style="assistant-message"]')
        || el.querySelector('[data-markdown-copy="contents"]')
        || el;
      text = domToMarkdown(mdEl);
      if (!text) {
        text = String(mdEl.innerText || mdEl.textContent || "").trim();
      }
    }
    const rawError = turn?.responseError || turn?.errorMessage || null;
    const error = rawError
      ? (typeof rawError === "string" ? rawError : String(rawError.message || rawError.code || "Chat 回复失败"))
      : null;
    return {
      messageId: el.getAttribute("data-chatgpt-selection-message-id") || "",
      text,
      completed: item?.completed === true,
      turnStatus: String(turn?.turn?.status || ""),
      error,
    };
  }

  function cancelActive() {
    if (!active) return;
    active.cancelled = true;
    try {
      const props = getComposerProps(findChatForm()).submitProps;
      props?.composerController?.cancelPendingSubmit?.();
      if (props?.isStreaming || props?.isSubmitting) {
        if (typeof props.onStop === "function") props.onStop();
        else clickButton(isStopButton);
      }
    } catch {}
    active = null;
  }

  async function runStart(cmd) {
    const requestId = String(cmd?.requestId || "");
    const prompt = String(cmd?.prompt || "");
    const preferredModel = String(cmd?.preferredModel || PREFERRED_SLUGS[0]);
    const temporary = cmd?.temporary !== false;
    if (!requestId || !prompt) return;

    if (active) {
      sendEvent({
        requestId,
        kind: "error",
        status: 503,
        code: "chat_busy",
        message: "桌面端 Chat 正在处理另一条请求",
      });
      return;
    }

    const job = { requestId, cancelled: false };
    active = job;
    const isCancelled = () => destroyed || job.cancelled || active !== job;
    const emitError = (err) => {
      if (isCancelled()) return;
      active = null;
      sendEvent({
        requestId,
        kind: "error",
        status: Number(err?.status) || 502,
        code: String(err?.code || "chat_failed"),
        message: String(err?.message || "桌面端 Chat 请求失败"),
      });
    };

    try {
      const ready = await ensureFreshTemporaryChat(preferredModel, temporary, isCancelled);
      if (!ready || isCancelled()) return;

      const props = ready.submitProps;
      const ctrl = props?.composerController;
      if (!ctrl?.setText || !ctrl?.requestSubmitWhenReady) {
        emitError({ status: 503, code: "chat_unavailable", message: "Chat 输入框提交接口不可用" });
        return;
      }
      const blocked = getSendBlockReason(props);
      if (blocked) {
        emitError(blocked);
        return;
      }
      const initialConvId = props.conversationId || "";
      const baselineIds = new Set(
        assistantNodesForConversation(initialConvId)
          .map((el) => el.getAttribute("data-chatgpt-selection-message-id") || ""),
      );
      const modelSlug = props.selectedModel?.slug || "";

      let submitCancelled = false;
      ctrl.setText(prompt);
      const deadline = Date.now() + 3000;
      const guard = () => !isCancelled()
        && Date.now() <= deadline
        && String(ctrl.getText?.() || "") === prompt
        && !getSendBlockReason(getComposerProps(findChatForm()).submitProps);
      ctrl.requestSubmitWhenReady(guard, () => { submitCancelled = true; });
      sendEvent({ requestId, kind: "started", model: modelSlug });

      const startedAt = Date.now();
      let lastProgressAt = startedAt;
      let sentText = "";
      let settleStartedAt = 0;

      while (!isCancelled()) {
        await sleep(POLL_MS);
        if (isCancelled()) return;

        const now = Date.now();
        const form = findChatForm();
        const currentProps = getComposerProps(form).submitProps;
        const convId = currentProps?.conversationId || initialConvId;
        const blockedNow = getSendBlockReason(currentProps, { ignoreSubmissionBlocked: true });

        // Locate assistant nodes strictly within this conversation.
        const candidates = assistantNodesForConversation(convId)
          .filter((el) => {
            const id = el.getAttribute("data-chatgpt-selection-message-id") || "";
            return !id || !baselineIds.has(id);
          });
        const latestEl = candidates.length > 0 ? candidates[candidates.length - 1] : null;
        const snapshot = latestEl ? extractAssistantNode(latestEl) : null;

        if (snapshot?.error) {
          emitError({ status: 502, code: "chat_response_error", message: snapshot.error });
          return;
        }
        if (blockedNow && !snapshot?.text) {
          emitError(blockedNow);
          return;
        }
        if (submitCancelled && !snapshot && !currentProps?.isStreaming && !currentProps?.isSubmitting) {
          emitError({ status: 409, code: "chat_submit_cancelled", message: "Chat 提交被取消，请重试" });
          return;
        }

        const text = snapshot?.text || "";
        if (text.length > sentText.length && text.startsWith(sentText)) {
          const delta = text.slice(sentText.length);
          sentText = text;
          lastProgressAt = now;
          sendEvent({ requestId, kind: "delta", text: delta });
        } else if (text !== sentText && text.length > 0) {
          // Wait until completion before reconciling a rewritten prefix.
          lastProgressAt = now;
        }

        const streaming = Boolean(currentProps?.isStreaming || currentProps?.isSubmitting);
        if (streaming) {
          lastProgressAt = now;
          settleStartedAt = 0;
        }

        const doneSignal = Boolean(
          snapshot
          && !streaming
          && text.length > 0
          && (snapshot.completed || snapshot.turnStatus === "complete"),
        );

        if (doneSignal) {
          if (!settleStartedAt) {
            settleStartedAt = now;
          } else if (now - settleStartedAt >= SETTLE_MS) {
            if (text.length > sentText.length) {
              const tail = text.startsWith(sentText) ? text.slice(sentText.length) : text;
              sentText = text;
              sendEvent({ requestId, kind: "delta", text: tail });
            }
            active = null;
            sendEvent({ requestId, kind: "done", model: currentProps?.selectedModel?.slug || modelSlug });
            return;
          }
        }

        if (!snapshot && !streaming && now - startedAt > START_RESPONSE_TIMEOUT_MS) {
          emitError({ status: 504, code: "chat_timeout", message: "等待桌面端 Chat 开始回复超时" });
          return;
        }
        if (now - lastProgressAt > IDLE_TIMEOUT_MS) {
          emitError({ status: 504, code: "chat_timeout", message: "桌面端 Chat 回复超时" });
          return;
        }
      }
    } catch (err) {
      emitError(err);
    }
  }

  function command(cmd) {
    if (destroyed || !cmd || typeof cmd !== "object") return false;
    if (cmd.type === "cancel") {
      if (active && (!cmd.requestId || active.requestId === cmd.requestId)) cancelActive();
      return true;
    }
    if (cmd.type === "start") {
      void runStart(cmd);
      return true;
    }
    return false;
  }

  function destroy() {
    destroyed = true;
    cancelActive();
  }

  window.__codexPlusChatBridge = {
    version: VERSION,
    command,
    destroy,
    health: () => ({
      version: VERSION,
      active: Boolean(active),
      hasChatForm: Boolean(findChatForm()),
      model: getComposerProps(findChatForm()).submitProps?.selectedModel?.slug || null,
    }),
  };
})();
