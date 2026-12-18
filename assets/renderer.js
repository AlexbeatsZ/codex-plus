(() => {
  "use strict";
  const String = window.String;

  const core = window.__codexPlusCore;
  const VERSION = 19;
  const OBSERVER_KEY = "accounts";
  const ROOT_ID = "codex-plus-account-modal";
  const STYLE_ID = "codex-plus-account-style";
  const ITEM_ATTR = "data-codex-plus-account-item";
  const USAGE_ITEM_ATTR = "data-codex-plus-usage-item";
  const SIGNED_OUT_ATTR = "data-codex-plus-signed-out-account";

  if (window.__codexPlusAccounts?.version === VERSION) {
    window.__codexPlusAccounts.install();
    return;
  }
  window.__codexPlusAccounts?.destroy?.();

  const state = {
    unsubscribe: null,
    scanQueued: false,
    scanMenus: false,
    scanSignedOut: false,
    signedOut: false,
    modal: null,
    opener: null,
    view: "accounts",
    accounts: [],
    usage: new Map(),
    // recordId → { open, status, data, message, confirming, busy, attempt }
    resets: new Map(),
    // `${recordId}:${creditId}` → ResetCreditRule
    resetRules: new Map(),
    resetRuleBusy: new Set(),
    summaryEnabled: false,
    summaryMissing: 0,
    summary: null,
    generation: 0,
    loading: false,
    switching: "",
    deleting: "",
    webLoginStarting: false,
    message: "",
    messageType: "",
    draft: "",
    sourceName: "",
    importing: false,
  };

  function svgIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`;
  }

  function closeIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>`;
  }

  function installStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .cp-usage-status { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin-top:4px; }
      .cp-menu-chevron { margin-left:auto; display:flex; opacity:.6; }
      .cp-inline-usage { color:inherit; font:inherit; }
      .cp-inline-usage [aria-expanded="true"] .cp-menu-chevron { transform:rotate(90deg); }
      .cp-inline-usage-body[hidden] { display:none!important; }
      .cp-inline-usage-body { padding:4px var(--padding-row-x,8px) 6px calc(var(--padding-row-x,8px) + 20px); color:inherit; font-size:12px; }
      .cp-inline-usage-group + .cp-inline-usage-group { margin-top:8px; }
      .cp-inline-usage-plan { margin-bottom:3px; opacity:.65; }
      .cp-inline-usage-window { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:baseline; gap:12px; padding:3px 0; }
      .cp-inline-usage-window > :first-child { font-weight:500; }
      .cp-inline-usage-values { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:flex-end; gap:2px 6px; font-variant-numeric:tabular-nums; opacity:.7; }
      .cp-inline-usage-reset { opacity:.8; white-space:nowrap; }
      .cp-inline-usage-status { margin-top:4px; opacity:.65; overflow-wrap:anywhere; }
      .cp-inline-usage-actions { display:flex; gap:12px; margin-top:6px; }
      .cp-inline-usage-actions button { border:0; border-radius:4px; padding:2px 0; background:transparent; color:inherit; font:inherit; opacity:.7; cursor:pointer; }
      .cp-inline-usage-actions button:hover:not(:disabled) { opacity:1; }
      .cp-inline-usage-actions button:disabled { opacity:.4; cursor:default; }
      .codex-plus-account-menu-item .cp-menu-row { display:flex!important; width:100%!important; min-width:0; flex-direction:row!important; align-items:center!important; justify-content:flex-start!important; gap:8px!important; white-space:nowrap!important; }
      .codex-plus-account-menu-item .cp-menu-row svg { flex:0 0 auto; width:16px; height:16px; opacity:.72; }
      .codex-plus-account-menu-item .cp-menu-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .codex-plus-signed-out-account { display:inline-flex!important; align-items:center!important; justify-content:center!important; gap:8px!important; white-space:nowrap!important; }
      .codex-plus-signed-out-account svg { flex:0 0 auto; width:16px; height:16px; opacity:.72; }
      .cp-account-overlay { position:fixed; inset:0; z-index:2147483000; display:grid; place-items:center; padding:20px; background:rgba(0,0,0,.56); }
      .cp-account-dialog { --cp-bg:#1f1f20; --cp-surface:#242425; --cp-surface-hover:#2a2a2c; --cp-border:#38383a; --cp-divider:#303032; --cp-text:#f0f0f1; --cp-muted:#9c9ca3; --cp-button:#29292b; --cp-accent:#339cff; --cp-accent-hover:#2d8fe8; width:min(680px,calc(100vw - 28px)); max-height:min(720px,calc(100vh - 28px)); display:flex; flex-direction:column; overflow:hidden; border:1px solid var(--cp-border); border-radius:12px; color:var(--cp-text); background:var(--cp-bg); box-shadow:0 24px 64px rgba(0,0,0,.48); color-scheme:dark; font-family:inherit; }
      .cp-account-header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; padding:20px 20px 12px; }
      .cp-account-title { margin:0; font-size:17px; line-height:24px; font-weight:600; letter-spacing:-.01em; }
      .cp-account-subtitle { margin:2px 0 0; color:var(--cp-muted); font-size:12px; line-height:18px; }
      .cp-account-close { display:grid; flex:0 0 auto; place-items:center; width:28px; height:28px; border:0; border-radius:7px; padding:0; color:var(--cp-muted); background:transparent; cursor:pointer; }
      .cp-account-close:hover { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-account-close svg { width:16px; height:16px; }
      .cp-account-body { min-height:240px; padding:12px 20px 20px; overflow:auto; }
      .cp-account-status { margin-bottom:10px; border:1px solid var(--cp-border); border-radius:8px; padding:8px 10px; color:var(--cp-muted); background:var(--cp-surface); font-size:12px; }
      .cp-account-status[data-type="error"] { border-color:rgba(248,113,113,.4); color:#fca5a5; }
      .cp-account-status[data-type="success"] { border-color:rgba(51,156,255,.36); color:#8cc9ff; }
      .cp-account-empty { display:grid; place-items:center; min-height:190px; color:var(--cp-muted); font-size:13px; text-align:center; }
      .cp-account-list { overflow:hidden; border:1px solid var(--cp-border); border-radius:12px; background:var(--cp-surface); }
      .cp-account-list-actions,.cp-account-row-actions { display:flex; justify-content:flex-end; gap:8px; }
      .cp-account-list-actions { margin-top:12px; }
      .cp-account-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:14px; align-items:center; border:0; border-bottom:1px solid var(--cp-divider); padding:14px 16px; background:transparent; }
      .cp-account-row:last-child { border-bottom:0; }
      .cp-account-row[data-active="true"] { background:rgba(51,156,255,.055); box-shadow:inset 2px 0 0 var(--cp-accent); }
      .cp-account-main { min-width:0; }
      .cp-account-name-line { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
      .cp-account-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:14px; font-weight:600; }
      .cp-account-badge { border-radius:999px; padding:1px 6px; color:#8cc9ff; background:rgba(51,156,255,.14); font-size:10px; line-height:18px; font-weight:600; }
      .cp-account-meta { display:flex; flex-wrap:wrap; gap:4px 10px; margin-top:2px; color:var(--cp-muted); font-size:12px; line-height:18px; }
      .cp-account-usage { display:grid; gap:6px; margin-top:8px; }
      .cp-usage-window { display:grid; grid-template-columns:auto minmax(90px,1fr) auto; align-items:center; gap:8px; color:var(--cp-text); font-size:11px; }
      .cp-usage-track { height:4px; overflow:hidden; border-radius:999px; background:var(--cp-divider); }
      .cp-usage-fill { display:block; height:100%; border-radius:inherit; background:var(--cp-accent); }
      .cp-usage-reset { color:var(--cp-muted); white-space:nowrap; }
      .cp-usage-loading { color:var(--cp-muted); font-size:12px; }
      .cp-account-extras { display:flex; flex-wrap:wrap; align-items:center; gap:6px 14px; color:var(--cp-muted); font-size:11px; font-variant-numeric:tabular-nums; }
      .cp-account-extras strong { color:var(--cp-text); font-weight:600; }
      .cp-reset-toggle { border:0; padding:0; background:transparent; color:#8cc9ff; font:inherit; cursor:pointer; }
      .cp-reset-toggle:hover:not(:disabled) { text-decoration:underline; }
      .cp-reset-toggle:disabled { color:var(--cp-muted); cursor:default; }
      .cp-reset-panel { display:grid; gap:8px; margin-top:2px; padding:8px 10px; border:1px solid var(--cp-divider); border-radius:9px; background:var(--cp-bg); }
      .cp-reset-card { display:grid; gap:5px; padding-bottom:6px; border-bottom:1px solid var(--cp-divider); }
      .cp-reset-card:last-of-type { padding-bottom:0; border-bottom:0; }
      .cp-reset-item { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:10px; font-size:12px; }
      .cp-reset-item small { display:block; color:var(--cp-muted); font-size:11px; margin-top:1px; }
      .cp-reset-actions { display:flex; gap:6px; }
      .cp-reset-auto { display:flex; flex-wrap:wrap; align-items:center; gap:6px 14px; font-size:11px; color:var(--cp-muted); }
      .cp-reset-check { display:inline-flex; align-items:center; gap:5px; cursor:pointer; user-select:none; color:var(--cp-text); }
      .cp-reset-check input[type="checkbox"] { appearance:auto!important; -webkit-appearance:checkbox!important; width:14px; height:14px; margin:0; accent-color:var(--cp-accent); cursor:pointer; flex:0 0 auto; }
      .cp-reset-check input[type="checkbox"]:disabled { cursor:not-allowed; opacity:.45; }
      .cp-reset-auto-meta { color:#8cc9ff; font-size:11px; line-height:1.4; }
      .cp-reset-auto-badge { color:#8cc9ff; font-weight:500; }
      .cp-reset-note { color:var(--cp-muted); font-size:11px; line-height:1.5; }
      .cp-reset-note[data-type="error"] { color:#fca5a5; }
      .cp-reset-note[data-type="success"] { color:#8cc9ff; }
      .cp-account-button { min-width:64px; height:30px; border:1px solid var(--cp-border); border-radius:8px; padding:0 12px; color:var(--cp-text); background:var(--cp-button); cursor:pointer; font-size:12px; font-weight:500; }
      .cp-account-button:hover:not(:disabled) { background:var(--cp-surface-hover); }
      .cp-account-button[data-primary="true"] { border-color:var(--cp-accent); color:#fff; background:var(--cp-accent); }
      .cp-account-button[data-primary="true"]:hover:not(:disabled) { border-color:var(--cp-accent-hover); background:var(--cp-accent-hover); }
      .cp-account-button[data-danger="true"] { color:#fca5a5; }
      .cp-account-button[data-danger="true"]:hover:not(:disabled) { border-color:rgba(248,113,113,.45); background:rgba(248,113,113,.1); }
      .cp-account-button:disabled { cursor:not-allowed; opacity:.48; }
      .cp-import { display:grid; gap:12px; }
      .cp-import-heading { display:grid; gap:3px; }
      .cp-import-title { margin:0; font-size:14px; font-weight:600; }
      .cp-import-description { margin:0; color:var(--cp-muted); font-size:12px; }
      .cp-import-label { display:grid; gap:7px; color:var(--cp-text); font-size:12px; }
      .cp-import-textarea { width:100%; min-height:290px; resize:vertical; box-sizing:border-box; border:1px solid var(--cp-border); border-radius:9px; padding:11px; color:var(--cp-text); background:#181819; font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace; }
      .cp-import-textarea:focus { border-color:var(--cp-accent); outline:0; box-shadow:0 0 0 2px rgba(51,156,255,.16); }
      .cp-import-actions { display:flex; justify-content:space-between; gap:10px; }
      .cp-import-submit-actions { display:flex; gap:10px; }
      .cp-file-input { display:none!important; }
      .cp-account-close:focus-visible,.cp-account-button:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      html.light .cp-account-dialog,html[data-theme="light"] .cp-account-dialog { --cp-bg:#fff; --cp-surface:#f7f7f8; --cp-surface-hover:#ececef; --cp-border:#dedee1; --cp-divider:#e7e7e9; --cp-text:#202123; --cp-muted:#6e6e75; --cp-button:#fff; color-scheme:light; box-shadow:0 24px 64px rgba(0,0,0,.2); }
      html.light .cp-account-row[data-active="true"],html[data-theme="light"] .cp-account-row[data-active="true"] { background:rgba(51,156,255,.07); }
      html.light .cp-import-textarea,html[data-theme="light"] .cp-import-textarea { background:#fff; }
      @media (max-width:560px) { .cp-account-overlay{padding:8px}.cp-account-dialog{max-height:calc(100vh - 16px)}.cp-account-row{grid-template-columns:1fr}.cp-account-button{width:100%}.cp-account-list-actions,.cp-account-row-actions,.cp-import-actions,.cp-import-submit-actions{flex-direction:column}.cp-usage-window{grid-template-columns:auto 1fr}.cp-usage-reset{grid-column:1/-1}.cp-import-textarea{min-height:230px} }
    `;
    document.head.appendChild(style);
  }

  const normalizedText = core.text;
  const isSettings = core.isSettings;
  const isLogout = core.isLogout;
  const escapeHtml = core.escapeHtml;
  const invoke = core.invoke;
  const mutationMayContainMenu = core.mutationMayContainMenu;

  // 未登录时 Codex 只显示原生登录页，没有个人资料菜单；以“ChatGPT + 登录动词”的原生按钮作为锚点。
  function isLoginHeading(node) {
    return /^(?:登录|登录到|登入|Sign\s*in\s*to|Log\s*in\s*to)\s*ChatGPT$/i.test(normalizedText(node));
  }

  function hasLoginContext(node) {
    for (let parent = node?.parentElement, depth = 0; parent && depth < 6; parent = parent.parentElement, depth += 1) {
      if (normalizedText(parent).length > 600) return false;
      if (Array.from(parent.querySelectorAll('h1,h2,[role="heading"]')).some(isLoginHeading)) return true;
    }
    return false;
  }

  function isChatGptLogin(node) {
    if (!node || node.hasAttribute?.(SIGNED_OUT_ATTR) || node.getAttribute?.("role") === "menuitem") return false;
    const text = normalizedText(node) || String(node.getAttribute?.("aria-label") || "").trim();
    if (text.length > 48) return false;
    return /(Sign\s*in|Log\s*in|Login|Continue)\s+(with|using|via)\s+(your\s+)?ChatGPT/i.test(text)
      || /(使用|通过|用)\s*ChatGPT\s*(账户|帐户|账号|帳號)?\s*(登录|登入|继续)/.test(text)
      || /(登录|登入)\s*ChatGPT|ChatGPT\s*(账户|帐户|账号)?\s*(登录|登入)/.test(text)
      || (/^(继续登录|继续|登录|Sign\s*in|Log\s*in|Continue)$/i.test(text) && hasLoginContext(node));
  }

  function isApiKeyLogin(node) {
    if (!node || node.hasAttribute?.(SIGNED_OUT_ATTR)) return false;
    const text = normalizedText(node);
    return text.length <= 48 && /API\s*(key|密钥|金钥)/i.test(text);
  }

  function createMenuItem(settingsItem) {
    const item = settingsItem.cloneNode(false);
    item.removeAttribute("id");
    item.removeAttribute("aria-haspopup");
    item.removeAttribute("aria-expanded");
    item.removeAttribute("data-state");
    item.setAttribute(ITEM_ATTR, "true");
    item.setAttribute("aria-label", "切换账户");
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.classList.add("codex-plus-account-menu-item");
    item.innerHTML = `<div class="cp-menu-row">${svgIcon()}<div class="cp-menu-label">切换账户</div></div>`;
    item.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      openModal(item);
    }, true);
    return item;
  }

  function createUsageSection(nativeHeader) {
    const section = document.createElement("div");
    section.className = "cp-inline-usage";
    section.setAttribute("data-codex-plus-usage-section", "true");
    const item = nativeHeader.cloneNode(false);
    // Only inherit the native row's appearance, not its collapsible identity.
    for (const attribute of Array.from(item.attributes)) if (attribute.name !== "class") item.removeAttribute(attribute.name);
    item.classList.add("codex-plus-account-menu-item");
    item.setAttribute(USAGE_ITEM_ATTR, "true");
    item.setAttribute("role", "menuitem");
    item.setAttribute("aria-label", "API 剩余额度");
    item.setAttribute("aria-expanded", "false");
    item.tabIndex = 0;
    const body = document.createElement("div");
    body.id = `cp-inline-usage-${Math.random().toString(36).slice(2)}`;
    body.className = "cp-inline-usage-body";
    body.setAttribute("data-cp-usage-inline", "true");
    body.setAttribute("role", "group");
    body.setAttribute("aria-label", "订阅 API 额度汇总");
    body.hidden = true;
    item.setAttribute("aria-controls", body.id);
    const icon = nativeHeader.querySelector("svg")?.outerHTML || svgIcon();
    item.innerHTML = `<div class="cp-menu-row">${icon}<div class="cp-menu-label">API 剩余额度</div><span class="cp-menu-chevron" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg></span></div>`;
    item.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (state.summary?.item === item) { closeUsageSummary(); return; }
      closeUsageSummary();
      closeModal();
      state.summary = { item, body };
      state.view = "usage";
      state.message = "";
      state.messageType = "";
      item.setAttribute("aria-expanded", "true");
      body.hidden = false;
      void loadAccounts();
    }, true);
    item.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        item.click();
      }
    });
    body.addEventListener("click", (event) => event.stopPropagation());
    section.append(item, body);
    return section;
  }

  function closeUsageSummary() {
    if (!state.summary) return;
    state.generation += 1;
    state.summary.item.setAttribute("aria-expanded", "false");
    state.summary.body.hidden = true;
    state.summary = null;
    state.view = "accounts";
  }

  function createSignedOutButton(template) {
    const button = document.createElement("button");
    button.type = "button";
    if (template?.className) button.className = template.className;
    button.classList.add("codex-plus-signed-out-account");
    button.setAttribute(SIGNED_OUT_ATTR, "true");
    button.setAttribute("aria-label", "切换账户或导入 auth.json");
    button.innerHTML = `${svgIcon()}<span>切换账户 / 导入 auth.json</span>`;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      openModal(button, { signedOut: true });
    }, true);
    return button;
  }

  function scanSignedOutScreen() {
    const buttons = Array.from(document.querySelectorAll('button,[role="button"]'));
    for (const login of buttons.filter(isChatGptLogin)) {
      const parent = login.parentElement;
      if (!parent || parent.querySelector(`:scope > [${SIGNED_OUT_ATTR}]`)) continue;
      const siblings = Array.from(parent.children);
      // 优先沿用“API key”次要按钮的样式，并放在同组原生登录按钮之后。
      const apiKey = siblings.find(isApiKeyLogin);
      const last = siblings.filter((node) => node === login || node === apiKey).pop();
      parent.insertBefore(createSignedOutButton(apiKey || login), last.nextSibling);
    }
  }

  function scanMenus() {
    if (state.summary && !state.summary.body.isConnected) closeUsageSummary();
    for (const { parent, settings: settingsItem, logout } of core.profileMenus()) {
      if (!parent.querySelector(`:scope > [${ITEM_ATTR}]`)) parent.insertBefore(createMenuItem(settingsItem), logout);
      const nativeHeader = Array.from(parent.querySelectorAll('[role="menuitem"],button')).find((node) => !node.hasAttribute(USAGE_ITEM_ATTR) && /^(剩余用量|用量限制|Usage remaining|Usage limits|Remaining usage|Usage)(?:\s*[\d.,]+\s*%)?$/i.test(normalizedText(node)));
      if (nativeHeader && !parent.querySelector('[data-codex-plus-usage-section]')) {
        let nativeBlock = nativeHeader;
        while (nativeBlock.parentElement !== parent) nativeBlock = nativeBlock.parentElement;
        parent.insertBefore(createUsageSection(nativeHeader), nativeBlock.nextSibling);
      }
    }
  }

  function mutationMayContainChatGptLogin(records) {
    if (!records) return true;
    return records.some((record) => {
      const target = record.target?.nodeType === 3 ? record.target.parentElement : record.target;
      if (isLoginHeading(target?.closest?.('h1,h2,[role="heading"]'))) return true;
      if (target?.nodeType === 1 && isChatGptLogin(target.closest?.('button,[role="button"]'))) return true;
      return Array.from(record.addedNodes || []).some((node) => {
        if (node.nodeType !== 1 && node.nodeType !== 11) return false;
        if (node.matches?.('button,[role="button"]') && isChatGptLogin(node)) return true;
        if (node.matches?.('h1,h2,[role="heading"]') && isLoginHeading(node)) return true;
        return Array.from(node.querySelectorAll?.('button,[role="button"]') || []).some(isChatGptLogin);
      });
    });
  }

  function queueScan(records) {
    const menus = mutationMayContainMenu(records);
    const signedOut = mutationMayContainChatGptLogin(records);
    if (!menus && !signedOut) return;
    state.scanMenus ||= menus;
    state.scanSignedOut ||= signedOut;
    if (state.scanQueued) return;
    state.scanQueued = true;
    queueMicrotask(() => {
      const scanMenusNow = state.scanMenus;
      const scanSignedOutNow = state.scanSignedOut;
      state.scanQueued = false;
      state.scanMenus = false;
      state.scanSignedOut = false;
      if (scanMenusNow) scanMenus();
      if (scanSignedOutNow) scanSignedOutScreen();
    });
  }

  function install() {
    installStyle();
    if (!core.observing(OBSERVER_KEY)) state.unsubscribe = core.subscribe(OBSERVER_KEY, queueScan);
    queueScan();
    return health();
  }

  function health() {
    return {
      ready: document.getElementById(STYLE_ID) != null,
      observerReady: core.observing(OBSERVER_KEY),
      modalOpen: !!document.getElementById(ROOT_ID),
      version: VERSION,
    };
  }

  function closeModal() {
    state.generation += 1;
    const modal = document.getElementById(ROOT_ID);
    modal?.remove();
    state.modal = null;
    const opener = state.opener;
    state.opener = null;
    opener?.focus?.();
  }

  function setMessage(message, type = "") {
    state.message = String(message || "");
    state.messageType = type;
  }

  function messageMarkup() {
    if (!state.message) return "";
    return `<div class="cp-account-status" data-type="${escapeHtml(state.messageType)}" role="status">${escapeHtml(state.message)}</div>`;
  }

  function renderBody() {
    if (state.view === "import") renderImport();
    else if (state.view === "usage") renderUsageSummary();
    else renderAccounts();
  }

  function remainingPercent(windowValue) {
    const value = windowValue?.used_percent ?? windowValue?.usedPercent;
    if (value == null || value === "" || !Number.isFinite(Number(value))) return null;
    return 100 - Math.max(0, Math.min(100, Number(value)));
  }

  function usageWindows(usage) {
    const limits = usage?.rate_limit || usage?.rateLimit || {};
    return [limits.primary_window || limits.primaryWindow, limits.secondary_window || limits.secondaryWindow];
  }

  function renderUsageSummary() {
    const body = state.summary?.body;
    if (!body?.isConnected) return;
    if (state.loading) { body.innerHTML = '<div class="cp-inline-usage-status">正在读取订阅账户…</div>'; return; }
    const entries = state.accounts.map((account) => ({ account, entry: state.usage.get(account.recordId) }));
    const updated = entries.filter(({ entry }) => entry?.status === "ok").length;
    const failed = entries.filter(({ entry }) => entry?.status === "error").length;
    const pending = entries.some(({ entry }) => entry?.status === "loading");
    const groups = new Map();
    for (const { account, entry } of entries) {
      const plan = entry?.usage?.plan_type || account.plan || "套餐未知";
      if (!groups.has(plan)) groups.set(plan, { windows: new Map() });
      const group = groups.get(plan);
      if (entry?.status !== "ok") continue;
      usageWindows(entry.usage).forEach((windowValue, index) => {
        const remaining = remainingPercent(windowValue);
        if (remaining == null) return;
        const seconds = Number(windowValue.limit_window_seconds ?? windowValue.limitWindowSeconds) || 0;
        const key = `${index}:${seconds}`;
        if (!group.windows.has(key)) group.windows.set(key, { index, seconds, values: [], resets: [] });
        group.windows.get(key).values.push(remaining);
        const reset = Number(windowValue.reset_at ?? windowValue.resetAt);
        if (Number.isFinite(reset) && reset * 1000 > Date.now()) group.windows.get(key).resets.push(reset);
      });
    }
    const summaries = Array.from(groups, ([plan, group]) => {
      const windows = Array.from(group.windows.values(), ({ index, seconds, values, resets }) => {
        const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
        const label = seconds === 604800 ? "1 周" : seconds > 0 && seconds % 3600 === 0 ? `${seconds / 3600} 小时` : index ? "长期窗口" : "短期窗口";
        const minReset = resets.length ? Math.min(...resets) : null;
        const resetText = minReset ? core.formatUtc8Reset(minReset, Date.now(), { compact: true }) : "";
        const detail = `${values.length} 个账户的平均剩余${minReset ? `；最早有账户重置于 ${core.formatUtc8DateTime(minReset * 1000)}` : ""}`;
        return `<div class="cp-inline-usage-window" title="${escapeHtml(detail)}"><span>${escapeHtml(label)}</span><span class="cp-inline-usage-values"><span data-cp-usage-mean>${mean.toFixed(0)}%</span>${resetText ? `<span class="cp-inline-usage-reset">最早 ${escapeHtml(resetText)}</span>` : ""}</span></div>`;
      }).join("");
      const planName = plan.slice(0, 1).toUpperCase() + plan.slice(1);
      return `<div class="cp-inline-usage-group">${groups.size > 1 ? `<div class="cp-inline-usage-plan">${escapeHtml(planName)}</div>` : ""}${windows || '<div class="cp-inline-usage-status">额度尚未知</div>'}</div>`;
    }).join("");
    const status = `${pending ? "刷新中 · " : ""}平均余量 · 已更新 ${updated}/${entries.length}${failed ? ` · ${failed} 个查询失败` : ""}`;
    body.innerHTML = `${state.message ? `<div class="cp-inline-usage-status" role="status">${escapeHtml(state.message)}</div>` : ""}${state.summaryEnabled ? "" : '<div class="cp-inline-usage-status">订阅 API 已停用</div>'}${entries.length ? summaries : '<div class="cp-inline-usage-status">尚未选择参与账户，请在 API 接入中选择。</div>'}${state.summaryMissing ? `<div class="cp-inline-usage-status">${state.summaryMissing} 个参与账户已删除，请在 API 接入中移出。</div>` : ""}<div class="cp-inline-usage-status" title="同套餐、同窗口取平均；失败、未知和旧缓存不计入本轮平均值。">${status}</div><div class="cp-inline-usage-actions"><button type="button" data-cp-usage-refresh ${pending ? "disabled" : ""}>刷新</button><button type="button" data-cp-usage-accounts>查看账户</button></div>`;
    body.querySelector("[data-cp-usage-refresh]")?.addEventListener("click", () => void loadAccounts());
    body.querySelector("[data-cp-usage-accounts]")?.addEventListener("click", () => openModal(state.summary?.item));
  }

  function renderAccounts() {
    const body = state.modal?.querySelector("[data-cp-body]");
    if (!body) return;
    if (state.loading) {
      body.innerHTML = `${messageMarkup()}<div class="cp-account-empty">正在读取本地账户…</div>`;
      return;
    }
    const list = state.accounts.length
      ? `<div class="cp-account-list">${state.accounts.map(accountMarkup).join("")}</div>`
      : '<div class="cp-account-empty">暂无已保存账户。可导入 auth.json，或通过官方登录页面添加。</div>';
    const busy = state.switching || state.deleting || state.webLoginStarting;
    // 未登录时原生登录页已在背后，无需再重启到登录页。
    const webLogin = state.signedOut ? "" : `<button type="button" class="cp-account-button" data-primary="true" data-cp-web-login ${busy ? "disabled" : ""}>${state.webLoginStarting ? "正在重启…" : "网页登录新账户"}</button>`;
    body.innerHTML = `${messageMarkup()}${list}<div class="cp-account-list-actions"><button type="button" class="cp-account-button" data-cp-add ${busy ? "disabled" : ""}>导入 auth.json</button>${webLogin}</div>`;
    body.querySelectorAll("[data-cp-switch]").forEach((button) => {
      button.addEventListener("click", () => void switchAccount(button.dataset.cpSwitch, button));
    });
    body.querySelectorAll("[data-cp-delete]").forEach((button) => {
      button.addEventListener("click", () => void deleteAccount(button.dataset.cpDelete));
    });
    body.querySelectorAll("[data-cp-usage-retry]").forEach((button) => {
      button.addEventListener("click", () => void loadUsage(button.dataset.cpUsageRetry));
    });
    bindResetActions(body);
    body.querySelector("[data-cp-add]")?.addEventListener("click", () => switchView("import"));
    body.querySelector("[data-cp-web-login]")?.addEventListener("click", () => void startWebLogin());
  }

  function accountMarkup(account) {
    const id = String(account?.recordId || "");
    const active = account?.active === true;
    const displayName = account?.name || account?.email || "ChatGPT 账户";
    const secondary = account?.name && account?.email && account.name !== account.email ? account.email : "";
    const usageState = state.usage.get(id);
    return `<div class="cp-account-row" data-record-id="${escapeHtml(id)}" data-active="${active}">
      <div class="cp-account-main">
        <div class="cp-account-name-line"><span class="cp-account-name">${escapeHtml(displayName)}</span>${active ? '<span class="cp-account-badge">当前</span>' : ""}</div>
        <div class="cp-account-meta">${secondary ? `<span>${escapeHtml(secondary)}</span>` : ""}${account?.plan ? `<span>${escapeHtml(account.plan)}</span>` : ""}</div>
        <div class="cp-account-usage">${usageMarkup(usageState, id)}${extrasMarkup(usageState, account)}</div>
      </div>
      <div class="cp-account-row-actions"><button type="button" class="cp-account-button" data-primary="${!active}" data-cp-switch="${escapeHtml(id)}" ${active || state.switching || state.deleting || state.webLoginStarting ? "disabled" : ""}>${state.switching === id ? "切换中…" : active ? "当前账户" : "切换"}</button><button type="button" class="cp-account-button" data-danger="true" data-cp-delete="${escapeHtml(id)}" ${active || state.switching || state.deleting || state.webLoginStarting ? "disabled" : ""} title="${active ? "请先切换到其他账户再删除" : "删除已保存账户"}">${state.deleting === id ? "删除中…" : "删除"}</button></div>
    </div>`;
  }

  function usageMarkup(entry, recordId) {
    const loading = !entry || entry.status === "loading";
    const message = loading ? (entry?.usage ? "正在刷新…" : "额度读取中…") : entry.status === "error" ? entry.message || "额度暂不可用" : "";
    const updated = entry?.updatedAt && entry.status !== "ok" ? `上次更新 ${core.formatUtc8DateTime(entry.updatedAt)}` : "";
    const status = `<div class="cp-usage-status"><span class="cp-usage-loading">${escapeHtml([message, updated].filter(Boolean).join(" · "))}</span><button type="button" class="cp-account-button" data-cp-usage-retry="${escapeHtml(recordId)}" ${loading ? "disabled" : ""}>${loading ? "刷新中…" : entry.status === "error" ? "重试" : "刷新额度"}</button></div>`;
    if (!entry?.usage) return status;
    const usage = entry.usage || {};
    const windows = usageWindows(usage).filter(Boolean);
    if (!windows.length) return `<div class="cp-usage-loading">额度信息暂不可用</div>${status}`;
    return windows.map((windowValue) => {
      const remaining = remainingPercent(windowValue);
      if (remaining == null) return '<div class="cp-usage-loading">额度剩余未知</div>';
      const seconds = Number(windowValue.limit_window_seconds ?? windowValue.limitWindowSeconds);
      const label = seconds && seconds <= 6 * 3600 ? "5 小时额度" : seconds && seconds >= 6 * 24 * 3600 ? "周额度" : "额度窗口";
      const resetAt = Number(windowValue.reset_at ?? windowValue.resetAt);
      const reset = core.formatUtc8Reset(resetAt);
      return `<div class="cp-usage-window"><span>${escapeHtml(label)} · 剩余 ${remaining.toFixed(0)}%</span><span class="cp-usage-track"><span class="cp-usage-fill" style="width:${remaining}%"></span></span><span class="cp-usage-reset">${reset ? `重置 ${escapeHtml(reset)}` : ""}</span></div>`;
    }).join("") + status;
  }

  // 余额与额度重置卡：用该账户自己保存的凭据读取，不切换当前账户。
  function creditsText(credits) {
    if (!credits || typeof credits !== "object") return "";
    if (credits.unlimited === true) return "不限";
    const balance = Number(credits.balance);
    if (!Number.isFinite(balance)) return credits.has_credits ? "有" : "";
    return balance.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  }

  function resetCount(usage) {
    const value = usage?.rate_limit_reset_credits;
    const count = Number(value?.available_count);
    if (!Number.isFinite(count)) return null;
    const applicable = Number(value?.applicable_available_count);
    return { count, applicable: Number.isFinite(applicable) ? applicable : null };
  }

  function ruleKey(recordId, creditId) {
    return `${recordId}:${creditId}`;
  }

  function accountArmedCount(recordId) {
    let count = 0;
    for (const rule of state.resetRules.values()) {
      if (rule?.recordId === recordId && (rule.onShortExhausted || rule.onLongExhausted)) count += 1;
    }
    return count;
  }

  function formatForceBeforeExpiry(expiresAt) {
    if (!expiresAt) return "";
    const ms = typeof expiresAt === "number"
      ? (expiresAt > 1e11 ? expiresAt : expiresAt * 1000)
      : Date.parse(String(expiresAt));
    if (!Number.isFinite(ms)) return "";
    return core.formatUtc8DateTime(new Date(ms - 5 * 60 * 1000).toISOString());
  }

  function applyRulesPayload(result) {
    const list = Array.isArray(result?.rules) ? result.rules : result?.resetCreditRules;
    if (!Array.isArray(list)) return;
    state.resetRules.clear();
    for (const rule of list) {
      if (rule?.recordId && rule?.creditId && (rule.onShortExhausted || rule.onLongExhausted)) {
        state.resetRules.set(ruleKey(rule.recordId, rule.creditId), rule);
      }
    }
  }

  function extrasMarkup(entry, account) {
    if (!entry?.usage) return "";
    const recordId = String(account.recordId || "");
    const parts = [`<span>${escapeHtml(core.usageScopeLabel(entry.usage, account))}</span>`];
    const balance = creditsText(entry.usage.credits);
    if (balance) parts.push(`<span>余额 <strong>${escapeHtml(balance)}</strong> credits</span>`);
    const resets = resetCount(entry.usage);
    const panel = state.resets.get(recordId);
    const armed = accountArmedCount(recordId);
    if (resets) {
      const label = `重置卡 ${resets.count} 张`;
      const badge = armed > 0 ? ' <span class="cp-reset-auto-badge">· 已设自动使用</span>' : "";
      parts.push(resets.count > 0 || panel?.open
        ? `<button type="button" class="cp-reset-toggle" data-cp-reset-toggle="${escapeHtml(recordId)}" aria-expanded="${panel?.open === true}">${escapeHtml(label)}${panel?.open ? " ▾" : " ▸"}</button>${badge}`
        : `<span>${escapeHtml(label)}</span>${badge}`);
    }
    return `<div class="cp-account-extras">${parts.join("")}</div>${panel?.open ? resetPanelMarkup(recordId, panel) : ""}`;
  }

  function resetPanelMarkup(recordId, panel) {
    const note = panel.message ? `<div class="cp-reset-note" data-type="${escapeHtml(panel.messageType || "")}" role="status">${escapeHtml(panel.message)}</div>` : "";
    if (panel.status === "loading" && !panel.data) return `<div class="cp-reset-panel"><div class="cp-reset-note">正在读取重置卡…</div></div>`;
    if (panel.status === "error" && !panel.data) {
      return `<div class="cp-reset-panel">${note}<div><button type="button" class="cp-account-button" data-cp-reset-reload="${escapeHtml(recordId)}">重试</button></div></div>`;
    }
    const credits = Array.isArray(panel.data?.credits) ? panel.data.credits.filter((credit) => credit?.status === "available") : [];
    const busy = !!panel.busy;
    const items = credits.map((credit) => {
      const id = String(credit.id || "");
      const expires = credit.expires_at ? core.formatUtc8DateTime(credit.expires_at) : "";
      const unsupported = credit.is_supported_by_plan === false;
      const confirming = panel.confirming === id;
      const key = ruleKey(recordId, id);
      const rule = state.resetRules.get(key);
      const ruleBusy = state.resetRuleBusy.has(key);
      const onShort = rule?.onShortExhausted === true;
      const onLong = rule?.onLongExhausted === true;
      const armed = onShort || onLong;
      const forceAt = armed ? formatForceBeforeExpiry(credit.expires_at || rule?.expiresAt) : "";
      const autoHint = armed
        ? `<div class="cp-reset-auto-meta">${forceAt ? `已绑定此卡：到期前 5 分钟（${escapeHtml(forceAt)}）保底强制使用；用一次后自动取消` : "已绑定此卡：满足条件后自动使用一次并取消"}${rule?.lastMessage ? ` · ${escapeHtml(rule.lastMessage)}` : ""}</div>`
        : "";
      const autoControls = id
        ? `<div class="cp-reset-auto">
            <label class="cp-reset-check"><input type="checkbox" data-cp-reset-rule="short" data-record-id="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" data-expires-at="${escapeHtml(credit.expires_at || "")}" ${onShort ? "checked" : ""} ${busy || ruleBusy || unsupported ? "disabled" : ""}><span>5h 耗尽自动用</span></label>
            <label class="cp-reset-check"><input type="checkbox" data-cp-reset-rule="long" data-record-id="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" data-expires-at="${escapeHtml(credit.expires_at || "")}" ${onLong ? "checked" : ""} ${busy || ruleBusy || unsupported ? "disabled" : ""}><span>周额度耗尽自动用</span></label>
          </div>${autoHint}`
        : "";
      const actions = confirming
        ? `<button type="button" class="cp-account-button" data-primary="true" data-cp-reset-confirm="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" ${busy ? "disabled" : ""}>${panel.busy === id ? "重置中…" : "确认使用"}</button><button type="button" class="cp-account-button" data-cp-reset-cancel="${escapeHtml(recordId)}" ${busy ? "disabled" : ""}>取消</button>`
        : `<button type="button" class="cp-account-button" data-cp-reset-use="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" ${busy || unsupported ? "disabled" : ""} title="${unsupported ? "当前套餐不支持这张重置卡" : "立即重置该账户的 5 小时与周额度"}">使用</button>`;
      return `<div class="cp-reset-card"><div class="cp-reset-item"><div>${escapeHtml(credit.title || "额度重置卡")}<small>${expires ? `到期 ${escapeHtml(expires)}` : "长期有效"}${unsupported ? " · 当前套餐不支持" : ""}</small></div><div class="cp-reset-actions">${actions}</div></div>${autoControls}</div>`;
    }).join("");
    const empty = credits.length ? "" : '<div class="cp-reset-note">没有可用的重置卡。</div>';
    const hint = credits.length ? '<div class="cp-reset-note">每张卡可单独绑定“5h 耗尽”或“周额度耗尽”自动使用（开启后到期前 5 分钟保底强制使用，用一次后自动取消）。重置卡用掉后不能撤回。</div>' : "";
    return `<div class="cp-reset-panel">${note}${items}${empty}${hint}</div>`;
  }

  async function toggleResetRule(input) {
    const recordId = String(input.dataset.recordId || "");
    const creditId = String(input.dataset.creditId || "");
    const kind = String(input.dataset.cpResetRule || "");
    const expiresAt = String(input.dataset.expiresAt || "") || null;
    if (!recordId || !creditId) return;
    const key = ruleKey(recordId, creditId);
    if (state.resetRuleBusy.has(key)) return;
    const previous = state.resetRules.get(key);
    const onShortExhausted = kind === "short" ? input.checked : previous?.onShortExhausted === true;
    const onLongExhausted = kind === "long" ? input.checked : previous?.onLongExhausted === true;
    state.resetRuleBusy.add(key);
    const panel = state.resets.get(recordId);
    if (panel && panel.messageType === "error") panel.message = "";
    renderBody();
    try {
      const result = await core.invoke("/accounts/reset-credits/rules/set", {
        recordId,
        creditId,
        expiresAt,
        onShortExhausted,
        onLongExhausted,
      });
      applyRulesPayload(result);
      if (panel) {
        panel.message = onShortExhausted || onLongExhausted
          ? "已保存该重置卡的自动使用设置（用一次后自动取消）。"
          : "已取消该重置卡的自动使用设置。";
        panel.messageType = "success";
      }
    } catch (error) {
      if (panel) {
        panel.message = error?.message || "保存自动使用设置失败";
        panel.messageType = "error";
      }
    } finally {
      state.resetRuleBusy.delete(key);
    }
    renderBody();
  }

  function bindResetActions(body) {
    body.querySelectorAll("[data-cp-reset-toggle]").forEach((button) => {
      button.addEventListener("click", () => toggleResets(button.dataset.cpResetToggle));
    });
    body.querySelectorAll("[data-cp-reset-reload]").forEach((button) => {
      button.addEventListener("click", () => void loadResets(button.dataset.cpResetReload));
    });
    body.querySelectorAll("[data-cp-reset-use]").forEach((button) => {
      button.addEventListener("click", () => {
        const panel = state.resets.get(button.dataset.cpResetUse);
        if (!panel || panel.busy) return;
        panel.confirming = button.dataset.creditId;
        panel.message = "";
        renderBody();
      });
    });
    body.querySelectorAll("[data-cp-reset-cancel]").forEach((button) => {
      button.addEventListener("click", () => {
        const panel = state.resets.get(button.dataset.cpResetCancel);
        if (!panel || panel.busy) return;
        panel.confirming = "";
        renderBody();
      });
    });
    body.querySelectorAll("[data-cp-reset-confirm]").forEach((button) => {
      button.addEventListener("click", () => void useReset(button.dataset.cpResetConfirm, button.dataset.creditId));
    });
    body.querySelectorAll("[data-cp-reset-rule]").forEach((input) => {
      input.addEventListener("change", () => void toggleResetRule(input));
    });
  }

  function toggleResets(recordId) {
    const panel = state.resets.get(recordId) || { open: false, status: "idle" };
    panel.open = !panel.open;
    if (!panel.open) panel.confirming = "";
    state.resets.set(recordId, panel);
    renderBody();
    if (panel.open && (!panel.data || panel.status === "error")) void loadResets(recordId);
  }

  async function loadResets(recordId) {
    const panel = state.resets.get(recordId) || { open: true };
    const request = {};
    Object.assign(panel, { status: "loading", request });
    state.resets.set(recordId, panel);
    renderBody();
    try {
      const result = await core.invoke("/accounts/reset-credits", { recordId });
      if (panel.request !== request) return;
      applyRulesPayload(result);
      Object.assign(panel, { status: "ok", data: result?.resetCredits || {} });
      if (panel.messageType === "error" && !panel.attempt) panel.message = "";
    } catch (error) {
      if (panel.request !== request) return;
      Object.assign(panel, { status: "error", message: error?.message || "重置卡读取失败", messageType: "error" });
    }
    renderBody();
  }

  function requestId() {
    if (typeof window.crypto?.randomUUID === "function") return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if (typeof window.crypto?.getRandomValues === "function") window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function resetRejection(code) {
    if (code === "already_redeemed") return "这张重置卡已经用过了";
    if (code === "no_credit") return "没有可用的重置卡";
    if (code === "nothing_to_reset") return "该账户当前额度无需重置（通常要接近或达到额度上限后才能使用）";
    return `重置未完成（${code || "未知结果"}）`;
  }

  async function useReset(recordId, creditId) {
    const panel = state.resets.get(recordId);
    if (!panel || panel.busy) return;
    // 同一张卡的重试沿用同一个 redeemRequestId，服务端据此去重，不会重复扣卡。
    if (!panel.attempt || panel.attempt.creditId !== creditId) {
      panel.attempt = { creditId, redeemRequestId: requestId(), uncertain: false };
    }
    const attempt = panel.attempt;
    panel.busy = creditId;
    panel.message = "";
    renderBody();
    try {
      const result = await core.invoke("/accounts/reset-credits/consume", { recordId, creditId, redeemRequestId: attempt.redeemRequestId });
      const code = result?.outcome?.code;
      panel.attempt = null;
      panel.confirming = "";
      if (code === "reset" || (code === "already_redeemed" && attempt.uncertain)) {
        panel.message = "已使用重置卡，该账户额度已重置。";
        panel.messageType = "success";
      } else {
        panel.message = resetRejection(code);
        panel.messageType = "error";
      }
    } catch (error) {
      attempt.uncertain = true;
      panel.message = `${error?.message || "使用重置卡失败"}。可再次点击“确认使用”重试，不会重复扣卡。`;
      panel.messageType = "error";
    } finally {
      panel.busy = "";
    }
    renderBody();
    void loadResets(recordId);
    void loadUsage(recordId);
  }

  function viewIsCurrent(generation) {
    return generation === state.generation && (state.view !== "usage" || state.summary?.body.isConnected);
  }

  async function loadAccounts() {
    const generation = ++state.generation;
    state.loading = true;
    state.accounts = [];
    renderBody();
    try {
      const result = await invoke(state.view === "usage" ? "/api-providers/subscription/get" : "/accounts/list", {});
      if (!viewIsCurrent(generation)) return;
      applyRulesPayload(result);
      state.accounts = Array.isArray(result?.accounts) ? result.accounts : [];
      if (state.view === "usage") {
        state.summaryEnabled = result?.config?.enabled === true;
        const order = [...new Set(result?.config?.accountOrder || [])];
        const accounts = new Map(state.accounts.map((account) => [account.recordId, account]));
        state.summaryMissing = order.filter((id) => !accounts.has(id)).length;
        state.accounts = order.map((id) => accounts.get(id)).filter(Boolean);
      }
      const ids = new Set(state.accounts.map((account) => String(account?.recordId || "")));
      for (const id of state.usage.keys()) if (!ids.has(id)) state.usage.delete(id);
      for (const id of state.resets.keys()) if (!ids.has(id)) state.resets.delete(id);
      for (const account of state.accounts) {
        const id = String(account?.recordId || "");
        if (id) state.usage.set(id, { ...state.usage.get(id), status: "loading" });
      }
    } catch (error) {
      if (!viewIsCurrent(generation)) return;
      setMessage(error?.message || String(error), "error");
    } finally {
      if (viewIsCurrent(generation)) {
        state.loading = false;
        renderBody();
      }
    }
    if (!viewIsCurrent(generation)) return;
    const queue = state.accounts.map((account) => String(account?.recordId || "")).filter(Boolean);
    async function worker() {
      while (queue.length && viewIsCurrent(generation)) await loadUsage(queue.shift(), generation);
    }
    const workers = Math.min(3, queue.length);
    for (let index = 0; index < workers; index += 1) void worker();
  }

  async function loadUsage(recordId, generation = state.generation) {
    const previous = state.usage.get(recordId);
    const request = {};
    state.usage.set(recordId, { ...previous, status: "loading", request });
    if (state.view === "accounts" || state.view === "usage") renderBody();
    const current = () => viewIsCurrent(generation) && state.usage.get(recordId)?.request === request;
    try {
      const result = await invoke("/accounts/usage", { recordId });
      if (!current()) return;
      state.usage.set(recordId, { status: "ok", usage: result?.usage || {}, updatedAt: Date.now() });
    } catch (error) {
      if (!current()) return;
      state.usage.set(recordId, { ...previous, status: "error", message: error?.message || "额度暂不可用" });
    }
    if (state.view === "accounts" || state.view === "usage") renderBody();
  }

  async function switchAccount(recordId, button) {
    if (!recordId || state.switching || state.deleting || state.webLoginStarting) return;
    state.switching = recordId;
    setMessage("");
    button.disabled = true;
    renderAccounts();
    try {
      const result = await invoke("/accounts/switch", { recordId });
      setMessage(result?.message || "正在切换账户并重新启动 Codex…", "success");
    } catch (error) {
      state.switching = "";
      setMessage(error?.message || String(error), "error");
    }
    renderAccounts();
  }

  async function deleteAccount(recordId) {
    if (!recordId || state.switching || state.deleting || state.webLoginStarting) return;
    const account = state.accounts.find((value) => String(value?.recordId || "") === recordId);
    const label = account?.email || account?.name || "这个账户";
    if (!window.confirm(`确定删除已保存账户“${label}”吗？\n\n这不会删除 ChatGPT 账户本身。`)) return;
    state.deleting = recordId;
    setMessage("");
    renderAccounts();
    try {
      await invoke("/accounts/delete", { recordId });
      state.accounts = state.accounts.filter((value) => String(value?.recordId || "") !== recordId);
      state.usage.delete(recordId);
      setMessage("已删除保存的账户。", "success");
    } catch (error) {
      setMessage(error?.message || String(error), "error");
    } finally {
      state.deleting = "";
      renderAccounts();
    }
  }

  async function startWebLogin() {
    if (state.switching || state.deleting || state.webLoginStarting) return;
    if (!window.confirm("将保存当前账户并重新启动 Codex，随后进入官方登录页面。登录成功后，新账户会自动加入列表。\n\n是否继续？")) return;
    state.webLoginStarting = true;
    setMessage("");
    renderAccounts();
    try {
      const result = await invoke("/accounts/web-login", {});
      setMessage(result?.message || "正在保存当前账户并重新启动到登录页面…", "success");
    } catch (error) {
      state.webLoginStarting = false;
      setMessage(error?.message || String(error), "error");
    }
    renderAccounts();
  }

  function renderImport() {
    const body = state.modal?.querySelector("[data-cp-body]");
    if (!body) return;
    body.innerHTML = `${messageMarkup()}<div class="cp-import">
      <div class="cp-import-heading"><h3 class="cp-import-title">添加账户</h3><p class="cp-import-description">粘贴或选取完整的 auth.json，确认导入后才会保存。</p></div>
      <label class="cp-import-label"><span>auth.json 内容${state.sourceName ? ` · ${escapeHtml(state.sourceName)}` : ""}</span><textarea class="cp-import-textarea" data-cp-auth autocomplete="off" spellcheck="false" placeholder="粘贴完整的 auth.json 内容">${escapeHtml(state.draft)}</textarea></label>
      <input type="file" class="cp-file-input" data-cp-file>
      <div class="cp-import-actions"><button type="button" class="cp-account-button" data-cp-back ${state.importing ? "disabled" : ""}>返回</button><div class="cp-import-submit-actions"><button type="button" class="cp-account-button" data-cp-choose ${state.importing ? "disabled" : ""}>选取文件</button><button type="button" class="cp-account-button" data-primary="true" data-cp-import ${state.importing ? "disabled" : ""}>${state.importing ? "导入中…" : "导入"}</button></div></div>
    </div>`;
    const textarea = body.querySelector("[data-cp-auth]");
    textarea.addEventListener("input", () => { state.draft = textarea.value; });
    const input = body.querySelector("[data-cp-file]");
    body.querySelector("[data-cp-back]").addEventListener("click", () => switchView("accounts"));
    body.querySelector("[data-cp-choose]").addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.value = "";
      if (file) void readFile(file);
    });
    body.querySelector("[data-cp-import]").addEventListener("click", () => void importAuth());
  }

  async function readFile(file) {
    try {
      state.draft = await file.text();
      state.sourceName = file.name || "auth.json";
      setMessage(`已读取 ${state.sourceName}，点击“导入”后才会保存。`, "success");
    } catch (error) {
      setMessage(error?.message || "无法读取文件", "error");
    }
    renderImport();
    state.modal?.querySelector("[data-cp-auth]")?.focus();
  }

  async function importAuth() {
    const textarea = state.modal?.querySelector("[data-cp-auth]");
    if (textarea) state.draft = textarea.value;
    try {
      const value = JSON.parse(state.draft);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    } catch {
      setMessage("请输入有效的 auth.json JSON 对象。", "error");
      renderImport();
      state.modal?.querySelector("[data-cp-auth]")?.focus();
      return;
    }
    state.importing = true;
    setMessage("");
    renderImport();
    try {
      await invoke("/accounts/import", { authContents: state.draft });
      state.draft = "";
      state.sourceName = "";
      state.importing = false;
      state.view = "accounts";
      setMessage(state.signedOut ? "账户导入成功，点击“切换”即可使用该账户。" : "账户导入成功。", "success");
      await loadAccounts();
    } catch (error) {
      state.importing = false;
      setMessage(error?.message || String(error), "error");
      renderImport();
    }
  }

  function switchView(view) {
    state.view = view === "import" ? "import" : "accounts";
    setMessage("");
    renderBody();
    if (state.view === "import") state.modal?.querySelector("[data-cp-auth]")?.focus();
  }

  function focusable(root) {
    return Array.from(root.querySelectorAll('button:not(:disabled),textarea:not(:disabled),input:not(:disabled),[tabindex]:not([tabindex="-1"])')).filter((node) => node.getClientRects().length > 0 || typeof node.focus === "function");
  }

  function openModal(opener = null, options = {}) {
    closeUsageSummary();
    closeModal();
    installStyle();
    state.opener = opener instanceof HTMLElement ? opener : document.activeElement;
    state.signedOut = options?.signedOut === true;
    state.view = "accounts";
    state.accounts = [];
    state.loading = false;
    state.switching = "";
    state.deleting = "";
    state.webLoginStarting = false;
    state.message = "";
    state.messageType = "";
    state.importing = false;
    const overlay = document.createElement("div");
    overlay.id = ROOT_ID;
    overlay.className = "cp-account-overlay";
    overlay.innerHTML = `<section class="cp-account-dialog" role="dialog" aria-modal="true" aria-labelledby="cp-account-title">
      <header class="cp-account-header"><div><h2 class="cp-account-title" id="cp-account-title">账户管理</h2><p class="cp-account-subtitle">${state.signedOut ? "当前未登录：选择已保存账户，或导入 auth.json 后切换" : "切换 ChatGPT 账户并查看额度状态"}</p></div><button type="button" class="cp-account-close" aria-label="关闭">${closeIcon()}</button></header>
      <div class="cp-account-body" data-cp-body aria-live="polite"></div>
    </section>`;
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay || event.target.closest(".cp-account-close")) {
        closeModal();
        return;
      }
    });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeModal();
        return;
      }
      if (event.key !== "Tab") return;
      const nodes = focusable(overlay);
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    document.body.appendChild(overlay);
    state.modal = overlay;
    renderBody();
    void loadAccounts();
  }

  function destroy() {
    closeUsageSummary();
    state.generation += 1;
    state.unsubscribe?.();
    state.unsubscribe = null;
    document.querySelectorAll(`[${ITEM_ATTR}],[data-codex-plus-usage-section],[${SIGNED_OUT_ATTR}]`).forEach((node) => node.remove());
    document.getElementById(ROOT_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
  }

  window.__codexPlusAccounts = {
    version: VERSION,
    install,
    health,
    destroy,
    open: openModal,
    state,
  };
  install();
})();
