(() => {
  "use strict";
  // Shared by every codex-plus page script. Injected right after bridge.js.
  // The app's main world shadows bare `String`, so capture the native one.
  const String = window.String;
  const VERSION = 3;
  if (window.__codexPlusCore?.version === VERSION) return;
  window.__codexPlusCore?.destroy?.();

  const MENU_ITEM = '[role="menuitem"]';
  const UTC8_OFFSET_MINUTES = 480;
  const subscribers = new Map();
  let observer = null;

  const pad2 = (value) => String(value).padStart(2, "0");

  function toUtc8Date(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const shifted = new Date(date.getTime() + (date.getTimezoneOffset() + UTC8_OFFSET_MINUTES) * 60000);
    const dstDelta = shifted.getTimezoneOffset() - date.getTimezoneOffset();
    return dstDelta ? new Date(shifted.getTime() + dstDelta * 60000) : shifted;
  }

  function utc8Parts(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const shifted = new Date(date.getTime() + UTC8_OFFSET_MINUTES * 60000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
  }

  function formatUtcOffsetLabel(offsetMinutesEast) {
    if (offsetMinutesEast === 0) return "UTC+0";
    const sign = offsetMinutesEast > 0 ? "+" : "-";
    const abs = Math.abs(offsetMinutesEast);
    const hours = Math.floor(abs / 60);
    const minutes = abs % 60;
    return minutes ? `UTC${sign}${hours}:${pad2(minutes)}` : `UTC${sign}${hours}`;
  }

  function timezoneConversionNote() {
    const offsetEast = -new Date().getTimezoneOffset();
    if (offsetEast === UTC8_OFFSET_MINUTES) return "时间按 UTC+8 显示";
    let tz = "";
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {}
    const offsetLabel = formatOffsetSafe(offsetEast);
    return tz
      ? `电脑时区 ${offsetLabel} (${tz})，已换算为 UTC+8`
      : `电脑时区 ${offsetLabel}，已换算为 UTC+8`;
  }

  function formatOffsetSafe(offsetMinutesEast) {
    return Number.isFinite(offsetMinutesEast) ? formatUtcOffsetLabel(offsetMinutesEast) : "本地时区";
  }

  function formatUtc8Time(value, { withZone = false } = {}) {
    const parts = utc8Parts(value);
    if (!parts) return "";
    const textValue = `${pad2(parts.hour)}:${pad2(parts.minute)}`;
    return withZone ? `${textValue} (UTC+8)` : textValue;
  }

  function formatUtc8DateTime(value, { withZone = false } = {}) {
    const parts = utc8Parts(value);
    if (!parts) return "";
    const textValue = `${parts.month}月${parts.day}日 ${pad2(parts.hour)}:${pad2(parts.minute)}`;
    return withZone ? `${textValue} (UTC+8)` : textValue;
  }

  function formatUtc8Reset(resetSeconds, nowMs = Date.now(), { compact = false } = {}) {
    const resetNum = Number(resetSeconds);
    if (!Number.isFinite(resetNum) || resetNum <= 0) return "";
    const resetMs = resetNum * 1000;
    const parts = utc8Parts(resetMs);
    if (!parts) return "";
    if (compact) {
      const nowParts = utc8Parts(nowMs);
      if (nowParts && parts.year === nowParts.year && parts.month === nowParts.month && parts.day === nowParts.day) {
        return formatUtc8Time(resetMs);
      }
    }
    return formatUtc8DateTime(resetMs);
  }

  function text(node) {
    return String(node?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isSettings(node) {
    return /^(设置|Settings(?:\s|$))/i.test(text(node));
  }

  function isLogout(node) {
    return /^(退出登录|登出|Sign out(?:\s|$)|Log out(?:\s|$))/i.test(text(node));
  }

  // The profile menu is the one whose direct container holds both the native
  // "Settings" and "Sign out" items; the Edit menu also has a "Settings" item.
  function profileMenus(root = document) {
    const menus = [];
    for (const settings of Array.from(root.querySelectorAll(MENU_ITEM)).filter(isSettings)) {
      const parent = settings.parentElement;
      const logout = parent && Array.from(parent.children).find(isLogout);
      if (logout) menus.push({ parent, settings, logout });
    }
    return menus;
  }

  function mutationMayContainMenu(records) {
    if (!records) return true;
    return records.some((record) => {
      const target = record.target;
      if (target?.nodeType === 1 && (target.matches?.(MENU_ITEM) || target.closest?.(MENU_ITEM))) return true;
      return Array.from(record.addedNodes || []).some((node) =>
        (node.nodeType === 1 || node.nodeType === 11)
        && (node.matches?.(MENU_ITEM) || node.querySelector?.(MENU_ITEM))
      );
    });
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  async function invoke(path, payload = {}, options = {}) {
    if (typeof window.codexPlusInvoke !== "function") throw new Error("codex-plus bridge 尚未就绪");
    const result = await window.codexPlusInvoke(path, payload, options);
    if (["failed", "error"].includes(String(result?.status || "").toLowerCase())) {
      throw new Error(result?.message || "操作失败");
    }
    return result;
  }

  // Bounded in-page diagnostics that health checks can return.
  function pushDiagnostic(list, limit, event, detail = {}) {
    list.push({ event, at: Date.now(), ...detail });
    while (list.length > limit) list.shift();
  }

  // One document observer for all menu-injecting scripts. Each subscriber
  // filters the records itself; re-subscribing with the same key replaces it.
  function subscribe(key, callback) {
    subscribers.set(key, callback);
    if (!observer) {
      observer = new MutationObserver((records) => {
        for (const listener of Array.from(subscribers.values())) {
          try { listener(records); } catch (error) { /* one script must not stop the others */ }
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["aria-label"],
        subtree: true,
      });
    }
    return () => subscribers.delete(key);
  }

  function observing(key) {
    return !!observer && subscribers.has(key);
  }

  // Desktop may have a richer settings response than the vault's usage GET.
  // Read only an already loaded, fresh result for the current seat. Never refetch.
  function desktopUsageFlag(account) {
    if (!account?.active || !account.accountId || !account.email) return;
    try {
      const element = document.querySelector("#root button, #root main, #root nav");
      if (!element) return;
      const key = Object.keys(element).find(k => k.startsWith("__reactFiber$"));
      let fiber = element[key];
      for (let depth = 0; fiber && depth < 120; depth++, fiber = fiber.return) {
        const cache = fiber.memoizedProps?.value?.getQueryCache?.();
        if (!cache?.findAll) continue;
        const rows = cache.findAll({ queryKey: ["rate-limit-status"] }).filter(({ state }) => {
          const age = Date.now() - state.dataUpdatedAt;
          return state.status === "success" && !state.isInvalidated && age >= 0 && age < 30 * 60_000 &&
            state.data?.account_id === account.accountId &&
            state.data.email?.toLowerCase() === account.email.toLowerCase();
        });
        if (rows.length === 1) return rows[0].state.data.show_unified_usage_in_settings;
      }
    } catch { /* The desktop's React tree and cache are optional. */ }
  }

  // Settings presentation only. Missing data must not imply a separate allowance.
  function usageScopeLabel(usage, account) {
    const shared = usage?.show_unified_usage_in_settings ?? desktopUsageFlag(account);
    if (shared === true) return "ChatGPT 与 Codex 共享额度";
    if (shared === false) return "未显示 ChatGPT 共享额度";
    return "共享状态未知";
  }

  function destroy() {
    observer?.disconnect();
    observer = null;
    subscribers.clear();
  }

  window.__codexPlusCore = {
    version: VERSION,
    text,
    isSettings,
    isLogout,
    profileMenus,
    mutationMayContainMenu,
    escapeHtml,
    invoke,
    pushDiagnostic,
    subscribe,
    observing,
    destroy,
    toUtc8Date,
    utc8Parts,
    timezoneConversionNote,
    formatUtc8Time,
    formatUtc8DateTime,
    formatUtc8Reset,
    usageScopeLabel,
  };
})();
