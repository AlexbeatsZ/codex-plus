(() => {
  "use strict";
  const String = window.String;

  const core = window.__codexPlusCore;
  const VERSION = 25;
  const OBSERVER_KEY = "accounts";
  const ROOT_ID = "codex-plus-account-modal";
  const STYLE_ID = "codex-plus-account-style";
  const ITEM_ATTR = "data-codex-plus-account-item";
  const USAGE_ITEM_ATTR = "data-codex-plus-usage-item";
  const SIGNED_OUT_ATTR = "data-codex-plus-signed-out-account";
  const POPOVER_ATTR = "data-cp-usage-popover";
  const POPOVER_ROOT_ATTR = "data-cp-usage-popover-root";
  const POPOVER_HEAD_ATTR = "data-cp-usage-popover-head";
  const POPOVER_ALL_ATTR = "data-cp-usage-popover-all";
  const POPOVER_TAB_STORAGE_KEY = "codex-plus:usage-popover-tab";
  const POPOVER_USAGE_TTL_MS = 60_000;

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
    popover: null,
    popoverAccounts: [],
    popoverGeneration: 0,
    popoverLoading: false,
    popoverError: "",
    popoverTab: "",
    popoverHoverId: "",
    generation: 0,
    loading: false,
    switching: "",
    deleting: "",
    editing: "",
    aliasDraft: "",
    aliasSaving: "",
    webLoginStarting: false,
    message: "",
    messageType: "",
    draft: "",
    sourceName: "",
    importFiles: [],
    importing: false,
    // Aggregated Codex pool (unified into the single account management page)
    pool: null,
    poolSaved: null,
    poolStates: [],
    poolModels: [],
    poolBusy: false,
    poolAdvancedOpen: false,
    expandedAccounts: new Set(),
    expandedPolicies: new Set(),
    tempDraftAccounts: new Set(),
    openMenuId: "",
    editingGroupId: "",
    groupNameDraft: "",
    dragPayload: null,
    poolSaveState: { kind: "idle", text: "" },
    poolGeneration: 0,
  };

  function svgIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`;
  }

  function closeIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>`;
  }

  function pencilIcon() {
    return `<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path><path d="m15 5 4 4"></path></svg>`;
  }

  function refreshIcon() {
    return `<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>`;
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
      .cp-account-dialog { --cp-bg:#1f1f20; --cp-surface:#242425; --cp-surface-hover:#2b2b2d; --cp-border:#38383a; --cp-divider:#2f2f31; --cp-text:#f0f0f1; --cp-muted:#9c9ca3; --cp-faint:#6d6d74; --cp-button:#29292b; --cp-accent:#339cff; --cp-accent-hover:#2d8fe8; width:min(680px,calc(100vw - 28px)); max-height:min(760px,calc(100vh - 28px)); display:flex; flex-direction:column; overflow:hidden; border:1px solid var(--cp-border); border-radius:12px; color:var(--cp-text); background:var(--cp-bg); box-shadow:0 24px 64px rgba(0,0,0,.48); color-scheme:dark; font-family:inherit; }
      .cp-account-dialog[data-wide="true"] { width:min(740px,calc(100vw - 28px)); }
      .cp-account-header { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:16px 18px 10px; }
      .cp-account-header-main { min-width:0; flex:1 1 auto; }
      .cp-account-header-actions { display:flex; align-items:center; gap:4px; flex:0 0 auto; }
      .cp-account-title-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; }
      .cp-account-title { margin:0; font-size:16.5px; line-height:24px; font-weight:600; letter-spacing:-.01em; }
      .cp-account-subtitle { margin:2px 0 0; color:var(--cp-muted); font-size:12px; line-height:17px; }
      .cp-account-pool-meta { display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; }
      .cp-account-pool-meta:empty { display:none; }
      .cp-pool-save-state { display:inline-flex; align-items:center; gap:5px; color:var(--cp-muted); font-size:11.5px; line-height:18px; }
      .cp-pool-save-state:empty { display:none; }
      .cp-pool-save-state[data-kind="saved"]::before { content:"✓"; color:#4ade80; }
      .cp-pool-save-state[data-kind="error"] { color:#fca5a5; }
      .cp-account-dialog input[type="checkbox"] { appearance:auto!important; -webkit-appearance:checkbox!important; display:inline-block; box-sizing:border-box; flex:0 0 auto; width:15px; height:15px; margin:0; padding:0; accent-color:var(--cp-accent); cursor:pointer; }
      .cp-account-dialog input[type="checkbox"]:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-account-dialog input[type="checkbox"]:disabled { opacity:.45; cursor:not-allowed; }
      .cp-toggle { position:relative; display:inline-flex; flex:0 0 auto; width:34px; height:20px; cursor:pointer; }
      .cp-toggle input { position:absolute!important; inset:0; width:100%!important; height:100%!important; margin:0!important; opacity:0; cursor:pointer; z-index:1; }
      .cp-toggle-track { display:block; width:100%; height:100%; border-radius:999px; background:#4a4a4f; transition:background-color .14s ease,box-shadow .14s ease; }
      .cp-toggle-track::after { content:""; position:absolute; top:3px; left:3px; width:14px; height:14px; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.28); transition:transform .14s ease; }
      .cp-toggle input:checked + .cp-toggle-track { background:var(--cp-accent); }
      .cp-toggle input:checked + .cp-toggle-track::after { transform:translateX(14px); }
      .cp-toggle input:focus-visible + .cp-toggle-track { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-toggle input:disabled + .cp-toggle-track { opacity:.45; cursor:not-allowed; }
      .cp-icon-btn { display:grid; flex:0 0 auto; place-items:center; width:28px; height:28px; border:0; border-radius:7px; padding:0; color:var(--cp-muted); background:transparent; cursor:pointer; font:inherit; font-size:15px; transition:background-color .12s ease,color .12s ease; }
      .cp-icon-btn:hover:not(:disabled) { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-icon-btn:disabled { opacity:.38; cursor:default; }
      .cp-icon-btn[data-spinning="true"] svg { animation:cp-spin .7s linear infinite; }
      .cp-pool-bar { display:grid; gap:8px; margin-bottom:12px; padding:10px 13px; border:1px solid var(--cp-border); border-left:3px solid var(--cp-border); border-radius:10px; background:var(--cp-surface); }
      .cp-pool-bar[data-enabled="true"] { border-left-color:var(--cp-accent); }
      .cp-pool-bar-top { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px 12px; }
      .cp-pool-bar-left { display:flex; align-items:center; gap:10px; min-width:0; flex:1 1 260px; }
      .cp-pool-bar-text { min-width:0; flex:1 1 auto; }
      .cp-pool-bar-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
      .cp-pool-check { display:inline-flex; align-items:center; gap:7px; color:var(--cp-text); font-size:12.5px; cursor:pointer; user-select:none; }
      .cp-pool-master { font-weight:600; font-size:13px; }
      .cp-pool-next { color:var(--cp-muted); font-size:12px; line-height:1.45; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-pool-next strong { color:var(--cp-text); font-weight:600; }
      .cp-pool-advanced { display:grid; gap:8px; margin-top:2px; padding-top:10px; border-top:1px solid var(--cp-divider); }
      .cp-pool-note { margin:0; color:var(--cp-muted); font-size:11.5px; line-height:1.5; }
      .cp-pool-models-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:2px; color:var(--cp-muted); font-size:12px; }
      .cp-pool-models { max-height:190px; overflow:auto; border:1px solid var(--cp-border); border-radius:8px; background:var(--cp-bg); }
      .cp-pool-model { display:grid; grid-template-columns:auto minmax(110px,1fr) minmax(120px,1fr); align-items:center; gap:8px; padding:6px 9px; border-bottom:1px solid var(--cp-divider); }
      .cp-pool-model:last-child { border-bottom:0; }
      .cp-pool-model-id { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cp-muted); font:11px ui-monospace,SFMono-Regular,Consolas,monospace; }
      .cp-pool-input,.cp-pool-select { box-sizing:border-box; min-height:27px; border:1px solid var(--cp-border); border-radius:7px; padding:3px 7px; color:var(--cp-text); background:var(--cp-bg); font:inherit; font-size:12px; }
      .cp-pool-select { color-scheme:dark; }
      .cp-pool-select option { color:var(--cp-text); background:var(--cp-bg); }
      .cp-pool-input:focus,.cp-pool-select:focus { border-color:var(--cp-accent); outline:0; box-shadow:0 0 0 2px rgba(51,156,255,.16); }
      .cp-btn-compact { min-width:0; height:26px; padding:0 9px; font-size:11.5px; border-radius:7px; }
      .cp-btn-icon { min-width:24px; height:24px; padding:0 5px; font-size:11.5px; border-radius:6px; }
      /* Schedule & Group Cards */
      .cp-sched-section-head { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:4px 10px; margin:12px 2px 6px; font-size:11.5px; color:var(--cp-muted); }
      .cp-sched-section-head:first-child { margin-top:2px; }
      .cp-sched-section-title { font-weight:600; font-size:12px; color:var(--cp-text); }
      .cp-sched-section-count { margin-left:5px; font-weight:400; color:var(--cp-muted); }
      .cp-sched-stack { display:grid; gap:8px; }
      .cp-sched-slot { border:1px solid var(--cp-border); border-radius:10px; background:var(--cp-surface); transition:border-color .12s ease,box-shadow .12s ease; }
      .cp-sched-slot[data-drag-over="true"] { border-color:var(--cp-accent); box-shadow:0 0 0 2px rgba(51,156,255,.18); }
      .cp-group-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 10px; border-bottom:1px solid var(--cp-divider); background:rgba(255,255,255,.02); border-radius:10px 10px 0 0; }
      .cp-group-head-left { display:flex; align-items:center; gap:6px; min-width:0; flex:1 1 auto; }
      .cp-group-head-right { display:flex; align-items:center; gap:4px; flex:0 0 auto; }
      .cp-group-title { font-size:12.5px; font-weight:600; color:var(--cp-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-group-hint { color:var(--cp-muted); font-size:11px; white-space:nowrap; }
      .cp-group-empty { padding:12px 14px; color:var(--cp-faint); font-size:12px; text-align:center; }
      .cp-grip { cursor:grab; color:var(--cp-faint); font-size:12px; line-height:1; padding:2px; user-select:none; }
      .cp-grip:active { cursor:grabbing; }
      .cp-slot-num { display:inline-grid; place-items:center; min-width:18px; height:18px; border-radius:5px; padding:0 4px; background:rgba(255,255,255,.07); color:var(--cp-muted); font-size:11px; font-weight:600; font-variant-numeric:tabular-nums; flex:0 0 auto; }
      /* Compact Single-Line Account Row & Two-Column Expanded Detail */
      .cp-acc-row { border-bottom:1px solid var(--cp-divider); position:relative; }
      .cp-acc-row:last-child { border-bottom:0; }
      .cp-acc-row[data-active="true"] > .cp-acc-line { box-shadow:inset 2px 0 0 var(--cp-accent); }
      .cp-acc-line { display:grid; grid-template-columns:auto minmax(0,1fr) 144px auto; align-items:center; gap:10px; padding:9px 11px; cursor:pointer; transition:background-color .1s ease; }
      .cp-acc-line:hover { background:var(--cp-surface-hover); }
      .cp-acc-lead { display:flex; align-items:center; gap:4px; flex:0 0 auto; }
      .cp-acc-chev { width:14px; text-align:center; color:var(--cp-faint); font-size:10px; transition:transform .14s ease,color .14s ease; }
      .cp-acc-row[data-open="true"] .cp-acc-chev { transform:rotate(90deg); color:var(--cp-text); }
      .cp-acc-meters { display:grid; gap:4px; font-variant-numeric:tabular-nums; }
      .cp-acc-meter { display:grid; grid-template-columns:20px 1fr 30px; align-items:center; gap:5px; font-size:11px; color:var(--cp-muted); line-height:1.1; }
      .cp-acc-meter-val { text-align:right; color:var(--cp-text); }
      .cp-acc-meter-val[data-tone="warn"] { color:#eab308; }
      .cp-acc-meter-val[data-tone="danger"] { color:#f87171; }
      .cp-acc-meter-val[data-tone="muted"] { color:var(--cp-faint); }
      .cp-acc-meter-bar { height:4px; border-radius:999px; background:rgba(255,255,255,.1); overflow:hidden; }
      .cp-acc-meter-fill { display:block; height:100%; border-radius:inherit; background:rgba(255,255,255,.76); }
      .cp-acc-meter-fill[data-tone="warn"] { background:#eab308; }
      .cp-acc-meter-fill[data-tone="danger"] { background:#f87171; }
      .cp-acc-meter-status { font-size:11px; color:var(--cp-muted); text-align:right; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cp-acc-actions { display:flex; align-items:center; gap:4px; flex:0 0 auto; }
      .cp-account-state { display:inline-flex; align-items:center; justify-content:center; min-height:26px; padding:0 8px; border:1px solid rgba(51,156,255,.28); border-radius:7px; color:#9ecdf4; background:rgba(51,156,255,.08); font-size:11.5px; white-space:nowrap; }
      .cp-acc-btn-ghost { border-color:transparent!important; background:transparent!important; color:var(--cp-muted)!important; cursor:default!important; }
      .cp-more-wrap { position:relative; }
      .cp-more-menu { position:absolute; right:0; top:30px; z-index:20; min-width:154px; padding:4px; border:1px solid var(--cp-border); border-radius:9px; background:#28282b; box-shadow:0 12px 30px rgba(0,0,0,.48); }
      .cp-more-menu button { display:block; width:100%; text-align:left; border:0; border-radius:6px; padding:6px 10px; background:transparent; color:var(--cp-text); font:inherit; font-size:12px; cursor:pointer; white-space:nowrap; }
      .cp-more-menu button:hover:not(:disabled) { background:rgba(255,255,255,.08); }
      .cp-more-menu button:disabled { opacity:.38; cursor:not-allowed; }
      .cp-more-menu button[data-danger="true"] { color:#fca5a5; }
      .cp-more-menu hr { border:0; border-top:1px solid var(--cp-divider); margin:4px 2px; }
      .cp-acc-detail { padding:4px 12px 13px 34px; background:rgba(0,0,0,.08); border-top:1px solid var(--cp-divider); animation:cp-detail-in .14s ease-out; }
      .cp-acc-detail-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-top:8px; }
      .cp-detail-card { border:1px solid var(--cp-divider); border-radius:9px; padding:10px 11px; background:var(--cp-bg); display:grid; gap:7px; align-content:start; min-width:0; }
      .cp-detail-card-title { margin:0; font-size:11.5px; font-weight:600; color:var(--cp-muted); }
      .cp-seg { display:inline-grid; grid-template-columns:repeat(3,1fr); gap:2px; padding:2px; border-radius:8px; background:rgba(255,255,255,.06); width:100%; }
      .cp-seg button { height:26px; border:0; border-radius:6px; padding:0 8px; background:transparent; color:var(--cp-muted); font:inherit; font-size:12px; font-weight:500; cursor:pointer; transition:background-color .12s ease,color .12s ease; }
      .cp-seg button:hover:not(:disabled) { color:var(--cp-text); }
      .cp-seg button[data-active="true"] { background:rgba(255,255,255,.14); color:var(--cp-text); }
      .cp-seg button:disabled { opacity:.45; cursor:not-allowed; }
      .cp-pool-row-inline { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:12px; color:var(--cp-text); }
      .cp-pool-row-inline select { flex:1 1 auto; min-width:0; }
      .cp-pool-temp-toggle { display:flex; align-items:center; gap:9px; margin-top:2px; padding:7px 8px; border:1px solid rgba(255,255,255,.08); border-radius:8px; background:rgba(255,255,255,.025); }
      .cp-pool-temp-title { color:var(--cp-text); font-size:12px; line-height:16px; }
      .cp-pool-temp-sub { color:var(--cp-muted); font-size:11px; line-height:15px; }
      .cp-pool-badge { display:inline-flex; align-items:center; border-radius:999px; padding:0 6px; font-size:10px; line-height:17px; font-weight:600; color:var(--cp-muted); background:rgba(255,255,255,.07); flex:0 0 auto; }
      .cp-pool-badge[data-kind="temporary"] { color:#fbbf24; background:rgba(245,158,11,.15); }
      .cp-pool-routing { color:var(--cp-muted); }
      .cp-pool-health-list { display:grid; gap:3px; }
      .cp-pool-health { font-size:11px; line-height:1.45; color:var(--cp-muted); }
      .cp-pool-health[data-kind="temporary"] { color:#8cc9ff; }
      .cp-pool-health[data-kind="temporary_completed"] { color:#fcd34d; }
      .cp-pool-health[data-kind="error"] { color:#fca5a5; }
      .cp-pool-policy { margin-top:2px; }
      .cp-pool-policy summary { color:var(--cp-muted); font-size:11.5px; line-height:22px; cursor:pointer; user-select:none; }
      .cp-pool-policy summary:hover { color:var(--cp-text); }
      .cp-pool-policy summary:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; border-radius:4px; }
      .cp-pool-temp-box { display:grid; gap:7px; padding:8px 9px; border-radius:8px; border:1px solid rgba(51,156,255,.26); background:rgba(51,156,255,.05); }
      .cp-pool-cond-grid { display:grid; grid-template-columns:1fr 1fr; gap:6px 8px; }
      .cp-pool-cond-grid label,.cp-pool-reserve label { display:flex; align-items:center; justify-content:space-between; gap:5px; color:var(--cp-muted); font-size:11px; white-space:nowrap; }
      .cp-pool-cond-grid input,.cp-pool-reserve input { width:58px; min-height:25px; padding:2px 6px; font-size:11.5px; }
      .cp-pool-presets { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
      .cp-pool-preset { height:23px; border:1px solid var(--cp-border); border-radius:999px; padding:0 8px; background:var(--cp-button); color:var(--cp-text); font:inherit; font-size:11px; cursor:pointer; }
      .cp-pool-preset:hover:not(:disabled) { background:var(--cp-surface-hover); }
      .cp-pool-preset[data-active="true"] { border-color:var(--cp-accent); background:rgba(51,156,255,.22); color:#fff; }
      .cp-pool-preset:disabled { opacity:.45; cursor:not-allowed; }
      .cp-pool-temp-hint { color:#8cc9ff; font-size:11px; line-height:1.45; }
      .cp-pool-reserve { display:grid; grid-template-columns:1fr 1fr; gap:6px 10px; padding-top:5px; }
      .cp-account-footer { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:11px 18px; border-top:1px solid var(--cp-divider); background:var(--cp-bg); flex:0 0 auto; }
      .cp-account-footer[hidden] { display:none!important; }
      .cp-account-footer-hint { color:var(--cp-muted); font-size:11.5px; }
      .cp-account-footer-actions { display:flex; gap:8px; }
      .cp-account-close { display:grid; flex:0 0 auto; place-items:center; width:28px; height:28px; border:0; border-radius:7px; padding:0; color:var(--cp-muted); background:transparent; cursor:pointer; }
      .cp-account-close:hover { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-account-close svg { width:16px; height:16px; }
      .cp-account-body { min-height:240px; padding:12px 20px 20px; overflow:auto; }
      .cp-account-body:focus-visible { outline:2px solid var(--cp-accent); outline-offset:-2px; }
      .cp-account-status { margin-bottom:10px; border:1px solid var(--cp-border); border-radius:8px; padding:8px 10px; color:var(--cp-muted); background:var(--cp-surface); font-size:12px; }
      .cp-account-status[data-type="error"] { border-color:rgba(248,113,113,.4); color:#fca5a5; }
      .cp-account-status[data-type="success"] { border-color:rgba(51,156,255,.36); color:#8cc9ff; }
      .cp-account-empty { display:grid; place-items:center; min-height:190px; color:var(--cp-muted); font-size:13px; text-align:center; }
      .cp-account-list { overflow:hidden; border:1px solid var(--cp-border); border-radius:12px; background:var(--cp-surface); }
      .cp-account-list-actions,.cp-account-row-actions { display:flex; justify-content:flex-end; gap:8px; }
      .cp-account-list-actions { margin-top:12px; }
      .cp-account-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px 14px; align-items:start; border:0; border-bottom:1px solid var(--cp-divider); padding:13px 15px; background:transparent; }
      .cp-account-row:last-child { border-bottom:0; }
      .cp-account-row[data-active="true"] { background:rgba(51,156,255,.055); box-shadow:inset 2px 0 0 var(--cp-accent); }
      .cp-account-row[data-prioritized="true"]:not([data-active="true"]) { background:rgba(51,156,255,.03); }
      .cp-account-main { min-width:0; }
      .cp-account-name-line { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
      .cp-account-row-sub { min-width:0; }
      .cp-account-row[data-has-pool="true"] .cp-account-row-sub { padding-left:22px; }
      .cp-account-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:14px; font-weight:600; }
      .cp-account-inline-real { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cp-muted); font-size:12.5px; font-weight:400; }
      .cp-account-pencil { display:inline-grid; flex:0 0 auto; place-items:center; width:22px; height:22px; border:0; border-radius:6px; padding:0; color:var(--cp-muted); background:transparent; cursor:pointer; opacity:.45; transition:opacity .12s ease,background-color .12s ease,color .12s ease; }
      .cp-account-row:hover .cp-account-pencil,.cp-acc-line:hover .cp-account-pencil,.cp-group-head:hover .cp-account-pencil,.cp-account-pencil:hover,.cp-account-pencil:focus-visible { opacity:1; }
      .cp-account-pencil:hover { color:var(--cp-text); background:rgba(255,255,255,.08); }
      .cp-account-rename { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
      .cp-account-rename-input { min-width:0; width:min(220px,45vw); height:28px; border:1px solid var(--cp-accent); border-radius:7px; padding:0 8px; color:var(--cp-text); background:var(--cp-bg); font:inherit; font-size:13px; outline:0; }
      .cp-account-rename-actions { display:flex; gap:5px; }
      .cp-account-rename-actions button { height:28px; min-width:46px; padding:0 10px; }
      /* Bottom-left native usage popover enhancement */
      [${POPOVER_ROOT_ATTR}][data-cp-usage-tab="all"] { min-width:296px!important; width:304px!important; max-width:calc(100vw - 24px)!important; }
      [${POPOVER_ATTR}][data-cp-usage-tab="all"] > :not([${POPOVER_HEAD_ATTR}]):not([${POPOVER_ALL_ATTR}]) { display:none!important; }
      [${POPOVER_ATTR}][data-cp-usage-tab="current"] > [${POPOVER_ALL_ATTR}] { display:none!important; }
      .cp-pop-head { display:flex; align-items:center; gap:6px; padding:4px 4px 6px; font-family:inherit; }
      .cp-pop-seg { display:grid; flex:1 1 auto; grid-template-columns:1fr 1fr; gap:2px; padding:2px; border-radius:8px; background:rgba(255,255,255,.06); }
      .cp-pop-seg-btn { height:24px; border:0; border-radius:6px; padding:0 8px; background:transparent; color:inherit; opacity:.68; font:inherit; font-size:12px; font-weight:500; cursor:pointer; white-space:nowrap; transition:background-color .12s ease,opacity .12s ease; }
      .cp-pop-seg-btn:hover { opacity:.95; }
      .cp-pop-seg-btn[data-active="true"] { background:rgba(255,255,255,.13); opacity:1; box-shadow:0 1px 2px rgba(0,0,0,.16); }
      .cp-pop-icon-btn { display:grid; flex:0 0 auto; place-items:center; width:26px; height:26px; border:0; border-radius:7px; padding:0; background:transparent; color:inherit; opacity:.66; cursor:pointer; transition:background-color .12s ease,opacity .12s ease; }
      .cp-pop-icon-btn:hover:not(:disabled) { opacity:1; background:rgba(255,255,255,.07); }
      .cp-pop-icon-btn:disabled { opacity:.35; cursor:default; }
      .cp-pop-icon-btn[data-spinning="true"] svg { animation:cp-spin .7s linear infinite; }
      @keyframes cp-spin { to { transform:rotate(360deg); } }
      @keyframes cp-detail-in { from { opacity:.35; transform:translateY(-2px); } to { opacity:1; transform:none; } }
      @media (prefers-reduced-motion:reduce) { .cp-acc-detail,.cp-icon-btn,.cp-acc-line,.cp-toggle-track,.cp-toggle-track::after { animation:none!important; transition:none!important; } }
      .cp-pop-all { color:inherit; font-family:inherit; font-variant-numeric:tabular-nums; }
      .cp-pop-summary { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:0 8px 6px; font-size:11px; opacity:.56; }
      .cp-pop-divider { height:1px; margin:0 6px; background:rgba(255,255,255,.08); }
      .cp-pop-cols { display:grid; grid-template-columns:minmax(0,1fr) 48px 48px; gap:8px; padding:7px 8px 4px; font-size:11px; opacity:.5; }
      .cp-pop-cols > :first-child { padding-left:12px; }
      .cp-pop-cols > :not(:first-child) { text-align:right; }
      .cp-pop-list { max-height:264px; overflow-y:auto; padding:2px 2px 4px; scrollbar-width:thin; }
      .cp-pop-row { display:grid; grid-template-columns:minmax(0,1fr) 48px 48px; align-items:center; gap:8px; padding:6px 6px; border-radius:7px; cursor:default; transition:background-color .1s ease; }
      .cp-pop-row:hover { background:rgba(255,255,255,.06); }
      .cp-pop-name-cell { display:flex; align-items:center; gap:6px; min-width:0; }
      .cp-pop-dot { width:6px; height:6px; border-radius:999px; flex:0 0 auto; background:transparent; }
      .cp-pop-dot[data-active="true"] { background:#339cff; }
      .cp-pop-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12.5px; line-height:17px; }
      .cp-pop-row[data-active="true"] .cp-pop-name { font-weight:600; }
      .cp-pop-metric { display:grid; gap:3px; }
      .cp-pop-pct { text-align:right; font-size:11.5px; line-height:1; }
      .cp-pop-pct[data-tone="warn"] { color:#eab308; }
      .cp-pop-pct[data-tone="danger"] { color:#f87171; }
      .cp-pop-pct[data-tone="muted"] { opacity:.48; }
      .cp-pop-bar { height:2.5px; border-radius:999px; overflow:hidden; background:rgba(255,255,255,.11); }
      .cp-pop-bar-fill { display:block; height:100%; border-radius:inherit; background:rgba(255,255,255,.72); }
      .cp-pop-bar-fill[data-tone="warn"] { background:#eab308; }
      .cp-pop-bar-fill[data-tone="danger"] { background:#f87171; }
      .cp-pop-detail { padding:5px 8px 6px; font-size:11px; line-height:15px; opacity:.58; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cp-pop-empty { padding:16px 8px; text-align:center; font-size:12px; opacity:.62; }
      .cp-pop-footer { display:flex; align-items:center; justify-content:space-between; gap:4px; padding:4px 2px 2px; }
      .cp-pop-footer-btn { border:0; border-radius:7px; padding:6px 8px; background:transparent; color:inherit; font:inherit; font-size:12.5px; cursor:pointer; transition:background-color .1s ease,opacity .1s ease; }
      .cp-pop-footer-btn:hover { background:rgba(255,255,255,.06); }
      .cp-pop-footer-btn[data-secondary="true"] { font-size:12px; opacity:.66; }
      .cp-pop-footer-btn[data-secondary="true"]:hover { opacity:1; }
      html.light .cp-pop-seg,html[data-theme="light"] .cp-pop-seg { background:rgba(0,0,0,.055); }
      html.light .cp-pop-seg-btn[data-active="true"],html[data-theme="light"] .cp-pop-seg-btn[data-active="true"] { background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.1); }
      html.light .cp-pop-icon-btn:hover:not(:disabled),html[data-theme="light"] .cp-pop-icon-btn:hover:not(:disabled),
      html.light .cp-pop-row:hover,html[data-theme="light"] .cp-pop-row:hover,
      html.light .cp-pop-footer-btn:hover,html[data-theme="light"] .cp-pop-footer-btn:hover { background:rgba(0,0,0,.05); }
      html.light .cp-pop-divider,html[data-theme="light"] .cp-pop-divider { background:rgba(0,0,0,.08); }
      html.light .cp-pop-bar,html[data-theme="light"] .cp-pop-bar { background:rgba(0,0,0,.09); }
      html.light .cp-pop-bar-fill,html[data-theme="light"] .cp-pop-bar-fill { background:rgba(28,28,30,.72); }
      html.light .cp-pop-pct[data-tone="warn"],html[data-theme="light"] .cp-pop-pct[data-tone="warn"] { color:#ca8a04; }
      html.light .cp-pop-pct[data-tone="danger"],html[data-theme="light"] .cp-pop-pct[data-tone="danger"] { color:#dc2626; }
      html.light .cp-pop-bar-fill[data-tone="warn"],html[data-theme="light"] .cp-pop-bar-fill[data-tone="warn"] { background:#ca8a04; }
      html.light .cp-pop-bar-fill[data-tone="danger"],html[data-theme="light"] .cp-pop-bar-fill[data-tone="danger"] { background:#dc2626; }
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
      .cp-import-batch { display:grid; gap:8px; }
      .cp-import-batch-head { display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:12px; color:var(--cp-muted); }
      .cp-import-batch-clear { border:0; padding:0; background:transparent; color:#8cc9ff; font:inherit; cursor:pointer; }
      .cp-import-batch-clear:hover:not(:disabled) { text-decoration:underline; }
      .cp-import-batch-list { max-height:290px; overflow:auto; border:1px solid var(--cp-border); border-radius:9px; background:var(--cp-surface); }
      .cp-import-batch-row { display:grid; grid-template-columns:minmax(0,1fr) auto auto; align-items:center; gap:10px; padding:9px 12px; border-bottom:1px solid var(--cp-divider); font-size:12px; }
      .cp-import-batch-row:last-child { border-bottom:0; }
      .cp-import-batch-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cp-text); font-weight:500; }
      .cp-import-batch-status { color:var(--cp-muted); font-size:11px; white-space:nowrap; }
      .cp-import-batch-status[data-state="error"] { color:#fca5a5; }
      .cp-import-batch-status[data-state="ok"] { color:#8cc9ff; }
      .cp-import-batch-remove { display:grid; place-items:center; width:22px; height:22px; border:0; border-radius:6px; padding:0; background:transparent; color:var(--cp-muted); cursor:pointer; font-size:14px; line-height:1; }
      .cp-import-batch-remove:hover:not(:disabled) { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-import-batch-remove:disabled { opacity:.4; cursor:default; }
      .cp-import-actions { display:flex; justify-content:space-between; gap:10px; }
      .cp-import-submit-actions { display:flex; gap:10px; }
      .cp-file-input { display:none!important; }
      .cp-account-close:focus-visible,.cp-account-button:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      html.light .cp-account-dialog,html[data-theme="light"] .cp-account-dialog { --cp-bg:#fff; --cp-surface:#f7f7f8; --cp-surface-hover:#ececef; --cp-border:#dedee1; --cp-divider:#e7e7e9; --cp-text:#202123; --cp-muted:#6e6e75; --cp-faint:#8e8e93; --cp-button:#fff; color-scheme:light; box-shadow:0 24px 64px rgba(0,0,0,.2); }
      html.light .cp-pool-select,html[data-theme="light"] .cp-pool-select { color-scheme:light; }
      html.light .cp-more-menu,html[data-theme="light"] .cp-more-menu { background:#fff; box-shadow:0 12px 30px rgba(0,0,0,.16); }
      html.light .cp-more-menu button:hover:not(:disabled),html[data-theme="light"] .cp-more-menu button:hover:not(:disabled) { background:rgba(0,0,0,.05); }
      html.light .cp-more-menu button[data-danger="true"],html[data-theme="light"] .cp-more-menu button[data-danger="true"] { color:#b91c1c; }
      html.light .cp-seg,html[data-theme="light"] .cp-seg { background:rgba(0,0,0,.055); }
      html.light .cp-seg button[data-active="true"],html[data-theme="light"] .cp-seg button[data-active="true"] { background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.1); }
      html.light .cp-acc-detail,html[data-theme="light"] .cp-acc-detail { background:rgba(0,0,0,.02); }
      html.light .cp-acc-meter-bar,html[data-theme="light"] .cp-acc-meter-bar { background:rgba(0,0,0,.09); }
      html.light .cp-acc-meter-fill,html[data-theme="light"] .cp-acc-meter-fill { background:rgba(28,28,30,.72); }
      html.light .cp-acc-meter-val[data-tone="warn"],html[data-theme="light"] .cp-acc-meter-val[data-tone="warn"] { color:#ca8a04; }
      html.light .cp-acc-meter-val[data-tone="danger"],html[data-theme="light"] .cp-acc-meter-val[data-tone="danger"] { color:#dc2626; }
      html.light .cp-acc-meter-fill[data-tone="warn"],html[data-theme="light"] .cp-acc-meter-fill[data-tone="warn"] { background:#ca8a04; }
      html.light .cp-acc-meter-fill[data-tone="danger"],html[data-theme="light"] .cp-acc-meter-fill[data-tone="danger"] { background:#dc2626; }
      html.light .cp-slot-num,html[data-theme="light"] .cp-slot-num { background:rgba(0,0,0,.06); }
      html.light .cp-pool-save-state[data-kind="error"],html[data-theme="light"] .cp-pool-save-state[data-kind="error"] { color:#b91c1c; }
      html.light .cp-pool-badge,html[data-theme="light"] .cp-pool-badge { background:rgba(0,0,0,.06); }
      html.light .cp-pool-badge[data-kind="temporary"],html[data-theme="light"] .cp-pool-badge[data-kind="temporary"] { color:#b45309; background:rgba(245,158,11,.16); }
      html.light .cp-pool-preset[data-active="true"],html[data-theme="light"] .cp-pool-preset[data-active="true"] { border-color:var(--cp-accent); background:rgba(51,156,255,.15); color:#1d4ed8; }
      html.light .cp-pool-health[data-kind="temporary"],html[data-theme="light"] .cp-pool-health[data-kind="temporary"],html.light .cp-pool-temp-hint,html[data-theme="light"] .cp-pool-temp-hint { color:#1d4ed8; }
      html.light .cp-pool-health[data-kind="temporary_completed"],html[data-theme="light"] .cp-pool-health[data-kind="temporary_completed"] { color:#b45309; }
      html.light .cp-pool-health[data-kind="error"],html[data-theme="light"] .cp-pool-health[data-kind="error"] { color:#b91c1c; }
      html.light .cp-import-batch-status[data-state="error"],html[data-theme="light"] .cp-import-batch-status[data-state="error"] { color:#b91c1c; }
      html.light .cp-import-batch-status[data-state="ok"],html[data-theme="light"] .cp-import-batch-status[data-state="ok"] { color:#1d4ed8; }
      html.light .cp-account-row[data-active="true"],html[data-theme="light"] .cp-account-row[data-active="true"] { background:rgba(51,156,255,.07); }
      html.light .cp-import-textarea,html[data-theme="light"] .cp-import-textarea { background:#fff; }
      @media (max-width:600px) { .cp-account-overlay{padding:8px}.cp-account-dialog{max-height:calc(100vh - 16px)}.cp-account-row{grid-template-columns:1fr}.cp-acc-line{grid-template-columns:auto minmax(0,1fr) auto}.cp-acc-meters{grid-column:2/4;margin-top:4px}.cp-acc-detail{padding-left:12px}.cp-acc-detail-grid,.cp-pool-cond-grid,.cp-pool-reserve{grid-template-columns:1fr}.cp-account-list-actions,.cp-account-row-actions,.cp-import-actions,.cp-import-submit-actions,.cp-account-footer{flex-direction:column;align-items:stretch}.cp-usage-window{grid-template-columns:auto 1fr}.cp-usage-reset{grid-column:1/-1}.cp-import-textarea{min-height:230px}.cp-account-rename-input{width:100%}.cp-pool-model{grid-template-columns:auto 1fr}.cp-pool-model-id{grid-column:2} }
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

  function readSavedPopoverTab() {
    if (state.popoverTab === "current" || state.popoverTab === "all") return state.popoverTab;
    try {
      const saved = window.localStorage?.getItem(POPOVER_TAB_STORAGE_KEY);
      if (saved === "current" || saved === "all") {
        state.popoverTab = saved;
        return saved;
      }
    } catch {}
    state.popoverTab = "all";
    return state.popoverTab;
  }

  function savePopoverTab(tab) {
    state.popoverTab = tab === "current" ? "current" : "all";
    try { window.localStorage?.setItem(POPOVER_TAB_STORAGE_KEY, state.popoverTab); } catch {}
  }

  function isManageUsageItem(node) {
    return /^(管理用量|Manage\s*usage)$/i.test(normalizedText(node));
  }

  function isUsageTrigger(node) {
    if (!node || node.getAttribute?.("aria-haspopup") !== "menu") return false;
    const label = String(node.getAttribute?.("aria-label") || "").trim();
    return /^(用量|Usage)$/i.test(label);
  }

  function findUsagePopoverMenu() {
    const menus = Array.from(document.querySelectorAll('[role="menu"]'));
    for (const menu of menus) {
      if (menu.querySelector(`[${ITEM_ATTR}]`)) continue;
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      if (items.some(isSettings) && items.some(isLogout)) continue;
      const manageItem = items.find(isManageUsageItem) || null;
      const labelledBy = String(menu.getAttribute("aria-labelledby") || "").trim();
      const triggerByLabel = labelledBy ? document.getElementById(labelledBy) : null;
      const triggerByControls = menu.id
        ? Array.from(document.querySelectorAll('button[aria-haspopup="menu"]')).find((b) => b.getAttribute("aria-controls") === menu.id)
        : null;
      const trigger = [triggerByLabel, triggerByControls].find(isUsageTrigger) || null;
      const menuText = normalizedText(menu);
      const looksLikeUsage = /(5\s*小时|每周限额|5-hour|Weekly\s*limit|额度来源|Usage\s*from)/i.test(menuText);
      if (!trigger && !(manageItem && looksLikeUsage)) continue;
      let container = manageItem?.parentElement || menu;
      while (container && container !== menu && !/(5\s*小时|每周限额|5-hour|Weekly\s*limit|额度来源|Usage\s*from)/i.test(normalizedText(container))) {
        container = container.parentElement;
      }
      if (!container || !menu.contains(container)) container = menu;
      return { root: menu, container, trigger, manageItem };
    }
    return null;
  }

  function isolatePopoverEvents(node) {
    for (const type of ["pointerdown", "mousedown", "click"]) {
      node.addEventListener(type, (event) => {
        event.stopPropagation();
      });
    }
    node.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") event.stopPropagation();
    });
  }

  function closeUsagePopover() {
    if (!state.popover) return;
    state.popoverGeneration += 1;
    state.popoverLoading = false;
    state.popoverHoverId = "";
    state.popover = null;
  }

  function dismissNativeUsagePopover(popover) {
    if (!popover) return;
    const target = popover.root || document.activeElement;
    try {
      target?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    } catch {}
    if (popover.root?.isConnected && popover.trigger?.getAttribute?.("aria-expanded") === "true") {
      popover.trigger.click();
    }
  }

  function attachUsagePopover(match) {
    const { root, container, trigger, manageItem } = match;
    if (state.popover?.root === root && state.popover.container === container) {
      state.popover.trigger = trigger || state.popover.trigger;
      state.popover.manageItem = manageItem || state.popover.manageItem;
      return;
    }
    closeUsagePopover();
    const tab = readSavedPopoverTab();
    root.setAttribute(POPOVER_ROOT_ATTR, "true");
    root.setAttribute("data-cp-usage-tab", tab);
    container.setAttribute(POPOVER_ATTR, "true");
    container.setAttribute("data-cp-usage-tab", tab);
    let head = container.querySelector(`:scope > [${POPOVER_HEAD_ATTR}]`);
    if (!head) {
      head = document.createElement("div");
      head.className = "cp-pop-head";
      head.setAttribute(POPOVER_HEAD_ATTR, "true");
      isolatePopoverEvents(head);
      container.insertBefore(head, container.firstChild);
    }
    let allPanel = container.querySelector(`:scope > [${POPOVER_ALL_ATTR}]`);
    if (!allPanel) {
      allPanel = document.createElement("div");
      allPanel.className = "cp-pop-all";
      allPanel.setAttribute(POPOVER_ALL_ATTR, "true");
      isolatePopoverEvents(allPanel);
      head.insertAdjacentElement("afterend", allPanel);
    }
    state.popover = { root, container, trigger, manageItem, head, allPanel };
    state.popoverHoverId = "";
    state.popoverError = "";
    renderUsagePopover();
    void loadPopoverAccounts({ force: false });
  }

  function scanMenus() {
    if (state.summary && !state.summary.body.isConnected) closeUsageSummary();
    if (state.popover && !state.popover.root.isConnected) closeUsagePopover();
    for (const { parent, settings: settingsItem, logout } of core.profileMenus()) {
      if (!parent.querySelector(`:scope > [${ITEM_ATTR}]`)) parent.insertBefore(createMenuItem(settingsItem), logout);
      const nativeHeader = Array.from(parent.querySelectorAll('[role="menuitem"],button')).find((node) => !node.hasAttribute(USAGE_ITEM_ATTR) && /^(剩余用量|用量限制|Usage remaining|Usage limits|Remaining usage|Usage)(?:\s*[\d.,]+\s*%)?$/i.test(normalizedText(node)));
      if (nativeHeader && !parent.querySelector('[data-codex-plus-usage-section]')) {
        let nativeBlock = nativeHeader;
        while (nativeBlock.parentElement !== parent) nativeBlock = nativeBlock.parentElement;
        parent.insertBefore(createUsageSection(nativeHeader), nativeBlock.nextSibling);
      }
    }
    const usagePopover = findUsagePopoverMenu();
    if (usagePopover) attachUsagePopover(usagePopover);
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
    if (state.popover && !state.popover.root.isConnected) closeUsagePopover();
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

  const POOL_TYPING_DELAY = 700;
  const cloneJson = (value) => JSON.parse(JSON.stringify(value ?? null));

  function createPoolAutosave(run) {
    let timer = null, running = null, again = false;
    function execute() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (running) { again = true; return running; }
      running = (async () => {
        try { do { again = false; await run(); } while (again); }
        finally { running = null; }
      })();
      return running;
    }
    return {
      schedule(delay = 0) {
        if (timer) clearTimeout(timer);
        setPoolSaveState("pending", "有改动，即将自动保存…");
        timer = setTimeout(() => void execute(), delay);
      },
      flush() { return timer ? execute() : running || Promise.resolve(); },
      cancel() { if (timer) clearTimeout(timer); timer = null; },
    };
  }

  const poolAutosave = createPoolAutosave(savePoolNow);

  function setPoolSaveState(kind, textValue = "") {
    const labels = { saving: "正在保存…", saved: "已自动保存" };
    state.poolSaveState = { kind, text: textValue || labels[kind] || "" };
    const node = state.modal?.querySelector("[data-cp-pool-save-state]");
    if (node) {
      node.dataset.kind = kind;
      node.textContent = state.poolSaveState.text;
    }
  }

  function updatePoolModelStatus() {
    const node = state.modal?.querySelector("[data-cp-pool-model-status]");
    if (!node) return;
    if (!state.pool || state.signedOut || state.view !== "accounts") {
      node.textContent = "";
      node.title = "";
      return;
    }
    const pending = window.__codexPlusModelRouting?.pendingModels?.() || [];
    const text = pending.length ? `等待 Codex 加载模型能力（${pending.length}）` : "";
    if (node.textContent !== text) node.textContent = text;
    node.title = pending.map((model) => model.displayName).join("、");
  }

  function closeModal() {
    void poolAutosave.flush();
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

  function syncModalHeader() {
    if (!state.modal) return;
    const dialog = state.modal.querySelector(".cp-account-dialog");
    const subtitle = state.modal.querySelector("[data-cp-subtitle]");
    const saveEl = state.modal.querySelector("[data-cp-pool-save-state]");
    const refreshBtn = state.modal.querySelector("[data-pool-refresh-all]");
    const footer = state.modal.querySelector("[data-cp-footer]");
    const hasPool = !state.signedOut && state.pool != null && state.view === "accounts";
    if (dialog) dialog.dataset.wide = String(hasPool);
    if (subtitle) {
      subtitle.textContent = state.signedOut
        ? "当前未登录：选择已保存账户，或导入 auth.json 后切换"
        : state.view === "import"
          ? "粘贴 auth.json 或一次选取多个文件批量导入"
          : hasPool
            ? "点击账户行展开详情 · 顺序表内按顺位调度，自动小组优先选活跃对话少的账户"
            : "切换 ChatGPT 账户、查看额度并设置聚合规则";
    }
    if (saveEl) {
      if (!hasPool) {
        saveEl.textContent = "";
        saveEl.dataset.kind = "idle";
      } else {
        saveEl.dataset.kind = state.poolSaveState.kind;
        saveEl.textContent = state.poolSaveState.text;
      }
    }
    if (refreshBtn) {
      refreshBtn.hidden = !hasPool;
      const loading = poolAnyUsageLoading();
      refreshBtn.disabled = state.poolBusy || loading || !state.accounts.length;
      refreshBtn.dataset.spinning = String(loading);
    }
    if (footer) {
      footer.hidden = !hasPool;
      if (!hasPool) {
        if (footer.innerHTML) footer.innerHTML = "";
      } else {
        const busy = state.switching || state.deleting || state.webLoginStarting;
        const joined = (state.pool?.accountOrder || []).length;
        footer.innerHTML = `<span class="cp-account-footer-hint" data-cp-footer-hint>参与聚合 ${joined} / 共 ${state.accounts.length} 个账户</span><div class="cp-account-footer-actions"><button type="button" class="cp-account-button" data-cp-add ${busy ? "disabled" : ""}>导入 auth.json</button><button type="button" class="cp-account-button" data-primary="true" data-cp-web-login ${busy ? "disabled" : ""}>${state.webLoginStarting ? "正在重启…" : "网页登录新账户"}</button></div>`;
        footer.querySelector("[data-cp-add]")?.addEventListener("click", () => switchView("import"));
        footer.querySelector("[data-cp-web-login]")?.addEventListener("click", () => void startWebLogin());
      }
    }
    updatePoolModelStatus();
  }

  function renderBody() {
    syncModalHeader();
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

  function accountWindowPair(usage) {
    const windows = usageWindows(usage).filter(Boolean);
    let shortWin = null;
    let longWin = null;
    for (const w of windows) {
      const seconds = Number(w.limit_window_seconds ?? w.limitWindowSeconds);
      if (Number.isFinite(seconds) && seconds > 0) {
        if (seconds <= 6 * 3600 && !shortWin) { shortWin = w; continue; }
        if (seconds >= 6 * 24 * 3600 && !longWin) { longWin = w; continue; }
      }
      if (!shortWin) shortWin = w;
      else if (!longWin) longWin = w;
    }
    const mapWin = (w) => {
      if (!w) return null;
      const remaining = remainingPercent(w);
      const resetAt = Number(w.reset_at ?? w.resetAt);
      return {
        remaining,
        resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
      };
    };
    return { short: mapWin(shortWin), long: mapWin(longWin) };
  }

  function accountDisplay(account) {
    const realName = account?.name || account?.email || "ChatGPT 账户";
    const alias = String(account?.alias || "").trim();
    const displayName = alias || realName;
    const fullName = alias ? `${alias} (${realName})` : realName;
    const secondary = account?.email && account.email !== realName ? account.email : "";
    return { realName, alias, displayName, fullName, secondary };
  }

  function quotaTone(remaining) {
    if (remaining == null) return "muted";
    if (remaining <= 0) return "danger";
    if (remaining <= 20) return "warn";
    return "normal";
  }

  function popoverDetailText(account, entry, nowMs) {
    const { fullName } = accountDisplay(account);
    if (!entry || (entry.status === "loading" && !entry.usage)) return `${fullName} · 额度读取中…`;
    if (entry.status === "error" && !entry.usage) return `${fullName} · ${entry.message || "额度暂不可用"}`;
    const pair = accountWindowPair(entry.usage);
    const parts = [fullName];
    if (pair.short) {
      const reset = pair.short.resetAt ? core.formatUtc8Reset(pair.short.resetAt, nowMs, { compact: true }) : "";
      parts.push(`5h ${pair.short.remaining != null ? `${pair.short.remaining.toFixed(0)}%` : "—"}${reset ? ` (${reset})` : ""}`);
    }
    if (pair.long) {
      const reset = pair.long.resetAt ? core.formatUtc8Reset(pair.long.resetAt, nowMs, { compact: true }) : "";
      parts.push(`周 ${pair.long.remaining != null ? `${pair.long.remaining.toFixed(0)}%` : "—"}${reset ? ` (${reset})` : ""}`);
    }
    return parts.join(" · ");
  }

  function renderUsagePopover() {
    const popover = state.popover;
    if (!popover?.root?.isConnected) return;
    const tab = readSavedPopoverTab();
    popover.root.setAttribute("data-cp-usage-tab", tab);
    popover.container.setAttribute("data-cp-usage-tab", tab);
    const accounts = state.popoverAccounts;
    const pending = state.popoverLoading || accounts.some((a) => state.usage.get(String(a?.recordId || ""))?.status === "loading");
    const countSuffix = accounts.length ? ` · ${accounts.length}` : "";
    popover.head.innerHTML = `<div class="cp-pop-seg" role="tablist" aria-label="额度视图"><button type="button" class="cp-pop-seg-btn" role="tab" aria-selected="${tab === "current"}" data-cp-pop-tab="current" data-active="${tab === "current"}">当前</button><button type="button" class="cp-pop-seg-btn" role="tab" aria-selected="${tab === "all"}" data-cp-pop-tab="all" data-active="${tab === "all"}">全部${escapeHtml(countSuffix)}</button></div>${tab === "all" ? `<button type="button" class="cp-pop-icon-btn" data-cp-pop-refresh data-spinning="${pending}" ${pending ? "disabled" : ""} title="刷新全部账号额度" aria-label="刷新全部账号额度">${refreshIcon()}</button>` : ""}`;
    popover.head.querySelectorAll("[data-cp-pop-tab]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const nextTab = btn.dataset.cpPopTab;
        if (nextTab === tab) return;
        savePopoverTab(nextTab);
        state.popoverHoverId = "";
        renderUsagePopover();
        if (nextTab === "all" && !state.popoverAccounts.length && !state.popoverLoading) {
          void loadPopoverAccounts({ force: false });
        }
      });
    });
    popover.head.querySelector("[data-cp-pop-refresh]")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void loadPopoverAccounts({ force: true });
    });
    if (tab !== "all") return;
    const nowMs = Date.now();
    const shortVals = [];
    const longVals = [];
    let available = 0;
    let readyCount = 0;
    for (const account of accounts) {
      const entry = state.usage.get(String(account?.recordId || ""));
      if (!entry?.usage) continue;
      const pair = accountWindowPair(entry.usage);
      const s = pair.short?.remaining;
      const l = pair.long?.remaining;
      if (s != null) shortVals.push(s);
      if (l != null) longVals.push(l);
      if (s != null || l != null) {
        readyCount += 1;
        if ((s == null || s > 0) && (l == null || l > 0)) available += 1;
      }
    }
    const meanText = (values) => (values.length ? `${(values.reduce((a, b) => a + b, 0) / values.length).toFixed(0)}%` : "—");
    const summaryLeft = state.popoverLoading && !accounts.length
      ? "正在读取账户…"
      : state.popoverError
        ? state.popoverError
        : `平均 5h ${meanText(shortVals)} · 周 ${meanText(longVals)}`;
    const summaryRight = accounts.length
      ? (readyCount ? `${available}/${accounts.length} 可用` : (pending ? "读取中…" : `${accounts.length} 个账户`))
      : "";
    const renderMetric = (win, loading, errored) => {
      const rem = win?.remaining;
      const tone = quotaTone(rem);
      const label = rem != null ? `${rem.toFixed(0)}%` : (loading ? "…" : errored ? "—" : "—");
      const width = rem != null ? rem : 0;
      return `<div class="cp-pop-metric"><div class="cp-pop-pct" data-tone="${tone}">${escapeHtml(label)}</div><div class="cp-pop-bar"><span class="cp-pop-bar-fill" data-tone="${tone}" style="width:${width}%"></span></div></div>`;
    };
    const rowsMarkup = accounts.length
      ? accounts.map((account) => {
        const id = String(account?.recordId || "");
        const active = account?.active === true;
        const { displayName } = accountDisplay(account);
        const entry = state.usage.get(id);
        const loading = !entry || (entry.status === "loading" && !entry.usage);
        const errored = entry?.status === "error" && !entry?.usage;
        const pair = entry?.usage ? accountWindowPair(entry.usage) : { short: null, long: null };
        const tip = popoverDetailText(account, entry, nowMs);
        return `<div class="cp-pop-row" data-cp-pop-row="${escapeHtml(id)}" data-active="${active}" title="${escapeHtml(tip)}"><div class="cp-pop-name-cell"><span class="cp-pop-dot" data-active="${active}"></span><span class="cp-pop-name">${escapeHtml(displayName)}</span></div>${renderMetric(pair.short, loading, errored)}${renderMetric(pair.long, loading, errored)}</div>`;
      }).join("")
      : `<div class="cp-pop-empty">${escapeHtml(state.popoverLoading ? "正在读取本地账户…" : (state.popoverError || "暂无已保存账户"))}</div>`;
    const hovered = state.popoverHoverId
      ? accounts.find((a) => String(a?.recordId || "") === state.popoverHoverId)
      : null;
    const defaultDetail = accounts.length ? "悬停账号查看真名与重置时间（UTC+8）" : "";
    const detailText = hovered ? popoverDetailText(hovered, state.usage.get(String(hovered.recordId || "")), nowMs) : defaultDetail;
    const manageBtn = popover.manageItem
      ? '<button type="button" class="cp-pop-footer-btn" data-secondary="true" data-cp-pop-manage-usage>管理用量</button>'
      : "";
    popover.allPanel.innerHTML = `<div class="cp-pop-summary"><span>${escapeHtml(summaryLeft)}</span><span>${escapeHtml(summaryRight)}</span></div><div class="cp-pop-divider"></div>${accounts.length ? '<div class="cp-pop-cols"><span>账户</span><span>5 小时</span><span>每周</span></div>' : ""}<div class="cp-pop-list">${rowsMarkup}</div>${detailText ? `<div class="cp-pop-detail" data-cp-pop-detail>${escapeHtml(detailText)}</div>` : ""}<div class="cp-pop-divider"></div><div class="cp-pop-footer"><button type="button" class="cp-pop-footer-btn" data-cp-pop-open-accounts>管理账户</button>${manageBtn}</div>`;
    const detailEl = popover.allPanel.querySelector("[data-cp-pop-detail]");
    popover.allPanel.querySelectorAll("[data-cp-pop-row]").forEach((row) => {
      row.addEventListener("mouseenter", () => {
        const id = row.dataset.cpPopRow;
        state.popoverHoverId = id;
        const acc = state.popoverAccounts.find((a) => String(a?.recordId || "") === id);
        if (detailEl && acc) detailEl.textContent = popoverDetailText(acc, state.usage.get(id), Date.now());
      });
    });
    popover.allPanel.querySelector(".cp-pop-list")?.addEventListener("mouseleave", () => {
      state.popoverHoverId = "";
      if (detailEl) detailEl.textContent = defaultDetail;
    });
    popover.allPanel.querySelector("[data-cp-pop-open-accounts]")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const trigger = popover.trigger;
      dismissNativeUsagePopover(popover);
      openModal(trigger);
    });
    popover.allPanel.querySelector("[data-cp-pop-manage-usage]")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      popover.manageItem?.click();
    });
  }

  function popoverIsCurrent(generation) {
    return generation === state.popoverGeneration && !!state.popover?.root?.isConnected;
  }

  async function loadPopoverAccounts({ force = false } = {}) {
    if (!state.popover?.root?.isConnected) return;
    const generation = ++state.popoverGeneration;
    state.popoverLoading = true;
    state.popoverError = "";
    renderUsagePopover();
    try {
      const result = await invoke("/accounts/list", {});
      if (!popoverIsCurrent(generation)) return;
      state.popoverAccounts = Array.isArray(result?.accounts) ? result.accounts : [];
      const validIds = new Set(state.popoverAccounts.map((a) => String(a?.recordId || "")));
      for (const id of state.usage.keys()) {
        if (!validIds.has(id) && !state.accounts.some((a) => String(a?.recordId || "") === id)) {
          state.usage.delete(id);
        }
      }
    } catch (error) {
      if (!popoverIsCurrent(generation)) return;
      state.popoverError = error?.message || "读取账户失败";
    } finally {
      if (popoverIsCurrent(generation)) {
        state.popoverLoading = false;
        renderUsagePopover();
      }
    }
    if (!popoverIsCurrent(generation)) return;
    const now = Date.now();
    const queue = state.popoverAccounts
      .map((a) => String(a?.recordId || ""))
      .filter((id) => {
        if (!id) return false;
        const entry = state.usage.get(id);
        if (force) return true;
        if (!entry || entry.status === "error") return true;
        if (entry.status === "ok" && entry.updatedAt && now - entry.updatedAt < POPOVER_USAGE_TTL_MS) return false;
        return entry.status !== "loading";
      });
    for (const id of queue) {
      state.usage.set(id, { ...state.usage.get(id), status: "loading" });
    }
    if (queue.length) renderUsagePopover();
    async function worker() {
      while (queue.length && popoverIsCurrent(generation)) {
        const recordId = queue.shift();
        const previous = state.usage.get(recordId);
        const request = {};
        state.usage.set(recordId, { ...previous, status: "loading", request });
        try {
          const result = await invoke("/accounts/usage", { recordId });
          if (!popoverIsCurrent(generation) || state.usage.get(recordId)?.request !== request) continue;
          state.usage.set(recordId, { status: "ok", usage: result?.usage || {}, updatedAt: Date.now() });
        } catch (error) {
          if (!popoverIsCurrent(generation) || state.usage.get(recordId)?.request !== request) continue;
          state.usage.set(recordId, { ...previous, status: "error", message: error?.message || "额度暂不可用" });
        }
        renderUsagePopover();
        if (state.modal && state.view === "accounts") syncUsageSlot(recordId);
      }
    }
    const workers = Math.min(3, queue.length);
    for (let index = 0; index < workers; index += 1) void worker();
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

  function windowKind(windowValue) {
    const seconds = Number(windowValue?.limit_window_seconds ?? windowValue?.limitWindowSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return seconds <= 86400 ? "short" : "long";
  }

  function currentRemaining(recordId, kind) {
    const entry = state.usage.get(String(recordId));
    if (!entry?.usage) return null;
    for (const windowValue of usageWindows(entry.usage).filter(Boolean)) {
      if (windowKind(windowValue) === kind) return remainingPercent(windowValue);
    }
    return null;
  }

  function currentResetAt(recordId, kind) {
    const entry = state.usage.get(String(recordId));
    if (!entry?.usage) return null;
    for (const windowValue of usageWindows(entry.usage).filter(Boolean)) {
      if (windowKind(windowValue) === kind) {
        const resetAt = Number(windowValue.reset_at ?? windowValue.resetAt);
        return Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null;
      }
    }
    return null;
  }

  function hasTemporaryCondition(temp) {
    return temp?.shortRemainingPercent != null
      || temp?.weeklyRemainingPercent != null
      || temp?.shortTermPercent != null
      || temp?.longTermPercent != null
      || temp?.durationMinutes != null
      || temp?.untilReset === "short"
      || temp?.untilReset === "long";
  }

  function isPoolTemporary(config, id) {
    return !!config?.accountOrder?.includes(id)
      && Object.prototype.hasOwnProperty.call(config?.accountTemporary || {}, id);
  }

  function syncLegacyFromSlots(config) {
    const order = [];
    const priority = [];
    const seen = new Set();
    for (const slot of config.poolSlots || []) {
      if (slot.kind === "account" && slot.recordId) {
        const id = String(slot.recordId);
        if (!seen.has(id)) {
          seen.add(id);
          order.push(id);
          priority.push(id);
        }
      } else if (slot.kind === "group") {
        const nextMembers = [];
        for (const m of slot.members || []) {
          const id = String(m);
          if (!seen.has(id)) {
            seen.add(id);
            nextMembers.push(id);
            order.push(id);
          }
        }
        slot.members = nextMembers;
      }
    }
    config.accountOrder = order;
    config.accountPriority = priority;
  }

  function normalizePoolConfig(config, accounts = []) {
    const validIds = new Set((accounts || []).map((account) => String(account.recordId)));
    const filterMap = (map) => Object.fromEntries(Object.entries(map || {}).filter(([id]) => validIds.has(id)));
    const rawOrder = Array.isArray(config?.accountOrder) ? config.accountOrder.map(String).filter((id) => validIds.has(id)) : [];
    const rawPriority = Array.isArray(config?.accountPriority) ? config.accountPriority.map(String).filter((id) => rawOrder.includes(id)) : [];
    const slots = [];
    const seenAccounts = new Set();
    const seenGroups = new Set();
    if (Array.isArray(config?.poolSlots) && config.poolSlots.length > 0) {
      for (const raw of config.poolSlots) {
        if (raw?.kind === "account") {
          const id = String(raw.recordId || "");
          if (validIds.has(id) && !seenAccounts.has(id)) {
            seenAccounts.add(id);
            slots.push({ kind: "account", recordId: id });
          }
        } else if (raw?.kind === "group") {
          const gid = String(raw.id || "").trim();
          const name = String(raw.name || "").trim() || "自动分配组";
          if (!gid || seenGroups.has(gid)) continue;
          seenGroups.add(gid);
          const members = [];
          for (const m of Array.isArray(raw.members) ? raw.members : []) {
            const id = String(m);
            if (validIds.has(id) && !seenAccounts.has(id)) {
              seenAccounts.add(id);
              members.push(id);
            }
          }
          slots.push({ kind: "group", id: gid, name, members });
        }
      }
    } else {
      for (const id of rawPriority) {
        if (!seenAccounts.has(id)) {
          seenAccounts.add(id);
          slots.push({ kind: "account", recordId: id });
        }
      }
      const autoMembers = rawOrder.filter((id) => !seenAccounts.has(id));
      if (autoMembers.length > 0) {
        autoMembers.forEach((id) => seenAccounts.add(id));
        slots.push({ kind: "group", id: "auto", name: "自动分配组", members: autoMembers });
      }
    }
    const accountTemporary = filterMap(config?.accountTemporary);
    const accountPriorityExit = filterMap(config?.accountPriorityExit);
    // Seamlessly surface legacy priority-exit rules inside the unified temporary switch.
    for (const [id, exit] of Object.entries(accountPriorityExit)) {
      if (!accountTemporary[id] && hasTemporaryCondition(exit)) {
        accountTemporary[id] = { ...cloneJson(exit), fallback: { kind: "auto" } };
        delete accountPriorityExit[id];
      }
    }
    const normalized = {
      enabled: config?.enabled === true,
      autoActivate: config?.autoActivate === true,
      accountOrder: [],
      accountPriority: [],
      poolSlots: slots,
      accountPriorityExit,
      forcePriority: config?.forcePriority === true,
      models: (config?.models || []).map((model) => ({ ...model })),
      proxyUrl: String(config?.proxyUrl || ""),
      accountReserves: filterMap(config?.accountReserves),
      accountTemporary,
    };
    syncLegacyFromSlots(normalized);
    return normalized;
  }

  function poolGroups(config) {
    return (config?.poolSlots || []).filter((slot) => slot.kind === "group");
  }

  function findAccountSlot(config, recordId) {
    const id = String(recordId || "");
    const slots = config?.poolSlots || [];
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot.kind === "account" && slot.recordId === id) {
        return { slotIndex: i, kind: "account", slot, groupId: null, groupName: null };
      }
      if (slot.kind === "group" && slot.members.includes(id)) {
        return { slotIndex: i, kind: "group", slot, groupId: slot.id, groupName: slot.name };
      }
    }
    return null;
  }

  function removeAccountFromSlots(config, recordId) {
    const id = String(recordId || "");
    config.poolSlots = (config.poolSlots || []).filter((slot) => !(slot.kind === "account" && slot.recordId === id));
    for (const slot of config.poolSlots) {
      if (slot.kind === "group") slot.members = slot.members.filter((m) => m !== id);
    }
    syncLegacyFromSlots(config);
  }

  function setAccountPoolMode(config, recordId, mode, targetGroupId = null) {
    const id = String(recordId || "");
    removeAccountFromSlots(config, id);
    if (mode === "none") {
      delete config.accountTemporary[id];
      delete (config.accountPriorityExit ||= {})[id];
      state.tempDraftAccounts.delete(id);
      syncLegacyFromSlots(config);
      return;
    }
    if (mode === "priority") {
      let insertAt = 0;
      while (insertAt < config.poolSlots.length && config.poolSlots[insertAt].kind === "account") insertAt += 1;
      config.poolSlots.splice(insertAt, 0, { kind: "account", recordId: id });
      state.tempDraftAccounts.delete(id);
      syncLegacyFromSlots(config);
      return;
    }
    // mode === "auto" (into specified group, or "auto" group, or last group, or create default "自动分配组")
    let group = targetGroupId ? poolGroups(config).find((g) => g.id === targetGroupId) : null;
    if (!group) group = poolGroups(config).find((g) => g.id === "auto") || poolGroups(config).at(-1) || null;
    if (!group) {
      group = { kind: "group", id: "auto", name: "自动分配组", members: [] };
      config.poolSlots.push(group);
    }
    group.members.push(id);
    state.tempDraftAccounts.delete(id);
    syncLegacyFromSlots(config);
  }

  function createPoolGroup(config) {
    const existingIds = new Set(poolGroups(config).map((g) => g.id));
    const existingNames = new Set(poolGroups(config).map((g) => g.name));
    let id = `group-${Date.now().toString(36)}`;
    let suffix = 2;
    while (existingIds.has(id)) { id = `group-${Date.now().toString(36)}-${suffix}`; suffix += 1; }
    let n = poolGroups(config).length + 1;
    let name = `自动小组 ${n}`;
    while (existingNames.has(name)) { n += 1; name = `自动小组 ${n}`; }
    config.poolSlots.push({ kind: "group", id, name, members: [] });
    syncLegacyFromSlots(config);
    return id;
  }

  function deletePoolGroup(config, groupId) {
    const group = poolGroups(config).find((g) => g.id === groupId);
    if (!group) return;
    for (const m of group.members) {
      delete config.accountTemporary[m];
      delete (config.accountPriorityExit ||= {})[m];
      state.tempDraftAccounts.delete(m);
    }
    config.poolSlots = config.poolSlots.filter((s) => !(s.kind === "group" && s.id === groupId));
    for (const temp of Object.values(config.accountTemporary || {})) {
      if (temp?.fallback?.kind === "group" && temp.fallback.groupId === groupId) {
        temp.fallback = { kind: "leave" };
      }
    }
    syncLegacyFromSlots(config);
  }

  function movePoolSlot(config, fromIndex, toIndex) {
    const slots = config.poolSlots || [];
    if (fromIndex < 0 || fromIndex >= slots.length || toIndex < 0 || toIndex >= slots.length || fromIndex === toIndex) return false;
    const [moved] = slots.splice(fromIndex, 1);
    slots.splice(toIndex, 0, moved);
    syncLegacyFromSlots(config);
    return true;
  }

  function fallbackValue(fallback) {
    if (!fallback || fallback.kind === "leave") return "leave";
    if (fallback.kind === "auto") return "auto";
    if (fallback.kind === "priority") return "priority";
    if (fallback.kind === "group" && fallback.groupId) return `group:${fallback.groupId}`;
    return "leave";
  }

  function parseFallbackValue(value) {
    if (!value || value === "leave") return { kind: "leave" };
    if (value === "auto") return { kind: "auto" };
    if (value === "priority") return { kind: "priority" };
    if (value.startsWith("group:")) return { kind: "group", groupId: value.slice(6) };
    return { kind: "leave" };
  }

  function fallbackLabel(config, fallback, compact = false) {
    if (!fallback || fallback.kind === "leave") return compact ? "移出池" : "移出聚合池（不参与）";
    if (fallback.kind === "auto") return compact ? "自动池" : "自动分配池";
    if (fallback.kind === "priority") return compact ? "优先位" : "优先顺序位";
    if (fallback.kind === "group" && fallback.groupId) {
      const group = poolGroups(config).find((g) => g.id === fallback.groupId);
      const name = group ? group.name : fallback.groupId;
      return compact ? name : `小组「${name}」`;
    }
    return compact ? "移出池" : "移出聚合池（不参与）";
  }

  function extractPoolStates(snapshot) {
    return [
      ...(snapshot?.schedulingStates || []).map(({ recordId, activeSessions }) => ({ recordId, activeSessions: activeSessions ?? 0 })),
      ...(snapshot?.accountStates || []),
      ...(snapshot?.blockedAccounts || []),
      ...(snapshot?.quotaStates || []).map((item) => ({ ...item, reserve: true })),
    ];
  }

  function applyPoolSnapshot(snapshot) {
    if (!state.signedOut && snapshot?.config) {
      state.pool = normalizePoolConfig(snapshot.config, state.accounts);
      state.poolSaved = cloneJson(state.pool);
      state.poolModels = (snapshot.config.models || []).map((model) => ({ ...model }));
      state.poolStates = extractPoolStates(snapshot);
      state.tempDraftAccounts.clear();
      state.poolGeneration += 1;
      setPoolSaveState("idle");
    } else {
      state.pool = null;
      state.poolSaved = null;
      state.poolModels = [];
      state.poolStates = [];
      state.tempDraftAccounts.clear();
    }
  }

  function poolHealthItems(id) {
    return state.poolStates
      .filter((item) => item.recordId === id && item.activeSessions == null)
      .map((item) => {
        if (item.status === "temporary" || item.status === "priority_exit") return { kind: "temporary", text: item.reason };
        if (item.status === "temporary_completed" || item.status === "priority_exit_completed") return { kind: "temporary_completed", text: item.reason };
        if (item.blocked) return { kind: "error", text: item.reason };
        if (item.reserve) return { kind: item.status === "reserved" ? "temporary_completed" : "muted", text: item.reason };
        const retryAt = Number(item.retryAt);
        const retryText = Number.isFinite(retryAt) && retryAt > 0 ? core.formatUtc8DateTime(retryAt * 1000) : "稍后";
        return { kind: "error", text: `${item.model === "*" ? "账户" : item.model}：${item.reason}，${retryText} 后重试` };
      });
  }

  function temporaryHintText(id, temp, config = state.pool) {
    const parts = [];
    if (temp?.shortTermPercent != null && Number.isFinite(Number(temp.shortTermPercent))) {
      const rem = currentRemaining(id, "short");
      parts.push(rem != null
        ? `5h 剩余 ≤ ${Math.max(0, rem - Number(temp.shortTermPercent)).toFixed(0)}%`
        : `5h 用 ≥ ${temp.shortTermPercent}%`);
    }
    if (temp?.shortRemainingPercent != null && Number.isFinite(Number(temp.shortRemainingPercent))) {
      parts.push(`5h 剩余 ≤ ${temp.shortRemainingPercent}%`);
    }
    if (temp?.longTermPercent != null && Number.isFinite(Number(temp.longTermPercent))) {
      const rem = currentRemaining(id, "long");
      parts.push(rem != null
        ? `周剩余 ≤ ${Math.max(0, rem - Number(temp.longTermPercent)).toFixed(0)}%`
        : `周用 ≥ ${temp.longTermPercent}%`);
    }
    if (temp?.weeklyRemainingPercent != null && Number.isFinite(Number(temp.weeklyRemainingPercent))) {
      parts.push(`周剩余 ≤ ${temp.weeklyRemainingPercent}%`);
    }
    if (temp?.durationMinutes != null && Number.isFinite(Number(temp.durationMinutes))) {
      parts.push(`限时 ${Number(temp.durationMinutes)} min`);
    }
    if (temp?.untilReset === "short") {
      const resetAt = currentResetAt(id, "short");
      parts.push(resetAt ? `下次 5h 重置（${core.formatUtc8Reset(resetAt)}）` : "下次 5h 重置");
    } else if (temp?.untilReset === "long") {
      const resetAt = currentResetAt(id, "long");
      parts.push(resetAt ? `下次周重置（${core.formatUtc8Reset(resetAt)}）` : "下次周重置");
    }
    if (!parts.length) return "";
    return `${parts.join(" · ")} → ${fallbackLabel(config, temp?.fallback, false)}`;
  }

  function compareLoad(a, b) {
    const left = poolRoutingInfo(a), right = poolRoutingInfo(b);
    return left.active - right.active || (right.score ?? -1) - (left.score ?? -1);
  }

  function poolRoutingInfo(id) {
    const entry = state.usage.get(String(id));
    const quota = entry?.usage;
    const windows = quota ? usageWindows(quota).filter(Boolean) : [];
    const week = windows.find((w) => Number(w.limit_window_seconds ?? w.limitWindowSeconds) === 604800)
      || windows.find((w) => windowKind(w) === "long");
    const reset = Number(week?.reset_at ?? week?.resetAt);
    const seconds = reset - Date.now() / 1000;
    const remaining = week ? remainingPercent(week) : null;
    const score = remaining != null && seconds > 0 ? remaining * 86400 / seconds : null;
    const rate = quota?.rate_limit ?? quota?.rateLimit;
    const reserve = state.pool?.accountReserves?.[id];
    const health = state.poolStates.filter((item) => item.recordId === id);
    const blocked = health.some((item) => item.blocked || Number(item.retryAt) > Date.now() / 1000);
    const coversReserve = (reserve?.shortTermPercent == null || windows.some((w) => windowKind(w) === "short"))
      && (reserve?.longTermPercent == null || windows.some((w) => windowKind(w) === "long"));
    const known = coversReserve && entry?.status === "ok" && windows.length > 0 && windows.every((w) => {
      const resetAt = Number(w.reset_at ?? w.resetAt);
      return windowKind(w) != null && remainingPercent(w) != null && resetAt > Date.now() / 1000;
    });
    const exhausted = rate?.allowed === false || rate?.limit_reached === true
      || windows.some((w) => remainingPercent(w) === 0);
    const reserved = windows.some((w) => {
      const threshold = windowKind(w) === "short" ? reserve?.shortTermPercent : reserve?.longTermPercent;
      return threshold != null && remainingPercent(w) != null && remainingPercent(w) <= threshold;
    });
    const ready = !blocked && known && !exhausted && !reserved;
    const reason = blocked ? "暂不可用" : !known ? "额度待确认" : exhausted ? "额度耗尽" : reserved ? "已达保留额度" : "可用";
    const active = health.find(item => item.activeSessions != null)?.activeSessions ?? 0;
    return { ready, score, active, text: `${reason}${active ? ` · ${active} 个活跃对话` : ""}${score != null ? ` ${score.toFixed(1)}%/天` : ""}` };
  }

  function poolNextHtml() {
    const config = state.pool;
    if (!config) return "";
    if (!config.enabled) return "已停用 · 打开左侧开关即可启用多账户聚合调度";
    const existing = new Set(state.accounts.map((a) => String(a?.recordId || "")));
    let winner = null;
    let source = "";
    const slots = config.poolSlots || [];
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot.kind === "account" && existing.has(slot.recordId)) {
        if (poolRoutingInfo(slot.recordId).ready) {
          winner = slot.recordId;
          source = `顺序位 #${i + 1}`;
          break;
        }
      } else if (slot.kind === "group") {
        const readyMembers = (slot.members || [])
          .filter((id) => existing.has(id) && poolRoutingInfo(id).ready)
          .sort(compareLoad);
        if (readyMembers.length) {
          winner = readyMembers[0];
          source = `小组「${slot.name}」`;
          break;
        }
      }
    }
    if (!winner) return "新会话目标：等待可用账户与额度确认";
    const account = state.accounts.find((a) => String(a?.recordId || "") === winner);
    const label = account ? accountDisplay(account).fullName : winner;
    return `新会话将使用 <strong>${escapeHtml(label)}</strong> · ${escapeHtml(source)}`;
  }

  function poolAnyUsageLoading() {
    return state.accounts.some((account) => state.usage.get(String(account?.recordId || ""))?.status === "loading");
  }

  function isEditingInModal() {
    if (state.editing || state.editingGroupId) return true;
    const body = state.modal?.querySelector("[data-cp-body]");
    const active = document.activeElement;
    return !!(active && body?.contains(active) && active.matches("input:not([type=checkbox]), textarea, select"));
  }

  function syncPoolModels(root) {
    if (!root) return;
    state.poolModels.forEach((model, i) => {
      const visibleInput = root.querySelector(`[data-pool-model-visible="${i}"]`);
      if (visibleInput) model.visible = !!visibleInput.checked;
      const nameInput = root.querySelector(`[data-pool-model-name="${i}"]`);
      if (nameInput) model.displayName = nameInput.value || model.modelId;
    });
  }

  function poolPayload(config) {
    let pending = 0;
    const heldDrafts = new Set();
    for (const [id, temp] of Object.entries(config.accountTemporary || {})) {
      if (!config.accountOrder.includes(id)) continue;
      if (!hasTemporaryCondition(temp)) {
        pending += 1;
        if (state.tempDraftAccounts.has(id)) heldDrafts.add(id);
      }
    }
    const poolSlots = [];
    const accountOrder = [];
    const accountPriority = [];
    const seen = new Set();
    for (const slot of config.poolSlots || []) {
      if (slot.kind === "account") {
        if (!heldDrafts.has(slot.recordId) && !seen.has(slot.recordId)) {
          seen.add(slot.recordId);
          poolSlots.push({ kind: "account", recordId: slot.recordId });
          accountOrder.push(slot.recordId);
          accountPriority.push(slot.recordId);
        }
      } else if (slot.kind === "group") {
        const members = [];
        for (const m of slot.members || []) {
          if (!heldDrafts.has(m) && !seen.has(m)) {
            seen.add(m);
            members.push(m);
            accountOrder.push(m);
          }
        }
        poolSlots.push({ kind: "group", id: slot.id, name: slot.name, members });
      }
    }
    const validGroupIds = new Set(poolSlots.filter((s) => s.kind === "group").map((s) => s.id));
    const accountPriorityExit = cloneJson(Object.fromEntries(
      Object.entries(config.accountPriorityExit || {}).filter(([id, exit]) => accountPriority.includes(id) && hasTemporaryCondition(exit)),
    ));
    const accountTemporary = {};
    for (const [id, temp] of Object.entries(config.accountTemporary || {})) {
      if (!accountOrder.includes(id) || !hasTemporaryCondition(temp)) continue;
      const copy = cloneJson(temp);
      if (copy.fallback?.kind === "group" && !validGroupIds.has(copy.fallback.groupId)) {
        copy.fallback = { kind: "leave" };
      }
      accountTemporary[id] = copy;
    }
    return {
      payload: {
        enabled: config.enabled === true,
        autoActivate: config.autoActivate === true,
        forcePriority: config.forcePriority === true,
        proxyUrl: String(config.proxyUrl || ""),
        accountOrder,
        accountPriority,
        poolSlots,
        accountPriorityExit,
        accountTemporary,
        accountReserves: cloneJson(config.accountReserves || {}),
        models: state.poolModels.map((m) => ({ modelId: m.modelId, displayName: m.displayName, visible: m.visible })),
      },
      pending,
    };
  }

  async function savePoolNow() {
    const config = state.pool;
    if (!config) return;
    const body = state.modal?.querySelector("[data-cp-body]");
    if (body && state.view === "accounts") {
      syncPoolModels(body);
      for (const input of body.querySelectorAll("[data-pool-reserve], [data-pool-temp]")) {
        if (!input.checkValidity()) {
          setPoolSaveState("error", `未保存：${input.getAttribute("aria-label") || "数值"}须为有效的整数范围`);
          return;
        }
      }
    }
    const { payload, pending } = poolPayload(config);
    const generation = state.poolGeneration;
    setPoolSaveState("saving");
    try {
      const result = await invoke("/api-providers/subscription/save", payload);
      void Promise.resolve(window.__codexPlusModelRouting?.loadCatalog?.(true)).catch(() => {});
      if (generation !== state.poolGeneration || !state.pool) return;
      const unchanged = JSON.stringify(poolPayload(config).payload) === JSON.stringify(payload);
      state.poolSaved = cloneJson(result?.config || payload);
      let configChanged = false;
      if (result?.config && unchanged && pending === 0) {
        const normalized = normalizePoolConfig(result.config, state.accounts);
        configChanged = JSON.stringify(normalized) !== JSON.stringify(config);
        Object.assign(config, normalized);
      }
      const previousStates = JSON.stringify(state.poolStates);
      state.poolStates = extractPoolStates(result);
      setPoolSaveState("saved", pending ? "已自动保存；请为临时规则设置至少一项条件" : "");
      if (state.modal && state.view === "accounts" && !isEditingInModal()
        && (configChanged || previousStates !== JSON.stringify(state.poolStates))) {
        renderAccounts();
      }
    } catch (error) {
      if (generation !== state.poolGeneration) return;
      setPoolSaveState("error", `未保存：${error?.message || String(error)}`);
    }
  }

  async function discoverPoolModels() {
    if (!state.pool || state.poolBusy) return;
    const body = state.modal?.querySelector("[data-cp-body]");
    syncPoolModels(body);
    const { payload } = poolPayload(state.pool);
    const generation = state.poolGeneration;
    state.poolBusy = true;
    setMessage("");
    renderAccounts();
    try {
      const result = await invoke("/api-providers/subscription/discover", payload);
      if (generation !== state.poolGeneration) return;
      state.poolModels = (result?.models || []).map((m) => ({ ...m }));
      setMessage(`已读取 ${state.poolModels.length} 个聚合模型。`, "success");
      poolAutosave.schedule(0);
    } catch (error) {
      if (generation !== state.poolGeneration) return;
      setMessage(error?.message || "读取聚合模型失败", "error");
    } finally {
      if (generation === state.poolGeneration) {
        state.poolBusy = false;
        if (state.modal && state.view === "accounts") renderAccounts();
      }
    }
  }

  function poolReserveEditor(id, reserve, disabled) {
    const summary = [["shortTermPercent", "5h"], ["longTermPercent", "周"]]
      .filter(([key]) => reserve?.[key] != null)
      .map(([key, name]) => `${name} ≥ ${reserve[key]}%`)
      .join(" · ");
    const fields = [["shortTermPercent", "5h 保留 %"], ["longTermPercent", "周保留 %"]]
      .map(([key, label]) => `<label>${label}<input class="cp-pool-input" type="number" min="0" max="100" step="1" placeholder="不限" aria-label="${label}" data-pool-reserve="${key}" data-pool-reserve-account="${escapeHtml(id)}" value="${escapeHtml(reserve?.[key] ?? "")}" ${disabled ? "disabled" : ""}></label>`)
      .join("");
    return `<details class="cp-pool-policy" data-pool-policy="reserve:${escapeHtml(id)}" ${state.expandedPolicies.has(`reserve:${id}`) ? "open" : ""}><summary data-pool-reserve-summary="${escapeHtml(id)}">保留额度 · ${escapeHtml(summary || "不限制")}</summary><div class="cp-pool-reserve">${fields}</div></details>`;
  }

  function poolTemporaryEditor(id, temp, config, disabled) {
    const groups = poolGroups(config);
    const fbVal = fallbackValue(temp?.fallback);
    const fallbackOptions = [
      `<option value="leave" ${fbVal === "leave" ? "selected" : ""}>不参与（移出聚合池）</option>`,
      `<option value="auto" ${fbVal === "auto" ? "selected" : ""}>自动分配池</option>`,
      `<option value="priority" ${fbVal === "priority" ? "selected" : ""}>优先顺序位</option>`,
      ...groups.map((g) => `<option value="group:${escapeHtml(g.id)}" ${fbVal === `group:${g.id}` ? "selected" : ""}>小组：${escapeHtml(g.name)}</option>`),
    ].join("");
    const fields = [
      ["shortTermPercent", "5h 用 ≥%", 1, 100],
      ["shortRemainingPercent", "5h 剩 ≤%", 0, 100],
      ["longTermPercent", "周用 ≥%", 1, 100],
      ["weeklyRemainingPercent", "周剩 ≤%", 0, 100],
      ["durationMinutes", "时长 min", 1, 43200],
    ].map(([key, label, min, max]) => `<label>${label}<input class="cp-pool-input" type="number" min="${min}" max="${max}" step="1" placeholder="不限" aria-label="临时规则 ${label}" data-pool-temp="${key}" data-pool-temp-account="${escapeHtml(id)}" value="${escapeHtml(temp?.[key] ?? "")}" ${disabled ? "disabled" : ""}></label>`).join("");
    const presets = [["short", "下次 5h 重置"], ["long", "下次周重置"]]
      .map(([preset, label]) => `<button type="button" class="cp-pool-preset" data-pool-temp-preset="${preset}" data-pool-temp-account="${escapeHtml(id)}" data-active="${temp?.untilReset === preset}" aria-pressed="${temp?.untilReset === preset}" ${disabled ? "disabled" : ""}>${label}</button>`)
      .join("");
    const hint = temporaryHintText(id, temp, config);
    return `<div class="cp-pool-temp-box" data-pool-temp-box="${escapeHtml(id)}">
      <label class="cp-pool-row-inline"><span>回退到</span><select class="cp-pool-select" data-pool-fallback="${escapeHtml(id)}" aria-label="达标后回退目标" ${disabled ? "disabled" : ""}>${fallbackOptions}</select></label>
      <div class="cp-pool-cond-grid">${fields}</div>
      <div class="cp-pool-presets">${presets}</div>
      <div class="cp-pool-temp-hint" data-pool-temp-hint="${escapeHtml(id)}">${escapeHtml(hint || "至少设置一项 5h / 周额度 / 时间条件，任一先到即执行回退。")}</div>
    </div>`;
  }

  function poolBarMarkup() {
    const config = state.pool;
    if (!config || state.signedOut) return "";
    const busy = state.poolBusy;
    const order = config.accountOrder || [];
    const modelsMarkup = state.poolModels.length
      ? `<div class="cp-pool-models">${state.poolModels.map((m, i) => `<div class="cp-pool-model"><input type="checkbox" data-pool-model-visible="${i}" ${m.visible ? "checked" : ""} ${busy ? "disabled" : ""}><span class="cp-pool-model-id" title="${escapeHtml(m.modelId)}">${escapeHtml(m.modelId)}</span><input class="cp-pool-input" data-pool-model-name="${i}" value="${escapeHtml(m.displayName || m.modelId)}" aria-label="模型显示名称" ${busy ? "disabled" : ""}></div>`).join("")}</div>`
      : '<p class="cp-pool-note">暂无聚合模型；将账户加入顺序表后点击“读取模型”。</p>';
    const advanced = state.poolAdvancedOpen
      ? `<div class="cp-pool-advanced" data-pool-advanced>
          <label class="cp-pool-check"><input type="checkbox" data-pool-force-priority ${config.forcePriority ? "checked" : ""} ${busy ? "disabled" : ""}><span>强制按顺位优先（高顺位恢复时覆盖已有会话绑定）</span></label>
          <label class="cp-pool-check"><input type="checkbox" data-pool-auto-activate ${config.autoActivate ? "checked" : ""} ${busy ? "disabled" : ""}><span>自动启动空闲账户的 5h 和每周计时（含已加入自动小组的当前账户，会发送极短消息）</span></label>
          <p class="cp-pool-note">默认已有会话沿用原账户；新会话按顺序表从上到下选号，小组内优先选活跃对话少的账户，数量相同时按周剩余额度 ÷ 距重置天数排序。活跃对话包括近 10 分钟使用过或仍在请求中的对话。</p>
          <div class="cp-pool-models-head"><span>模型与显示名称</span><button type="button" class="cp-account-button cp-btn-compact" data-pool-discover ${busy || !order.length ? "disabled" : ""}>${busy ? "读取中…" : "读取模型"}</button></div>
          ${modelsMarkup}
        </div>`
      : "";
    return `<section class="cp-pool-bar" data-pool-bar data-enabled="${config.enabled}">
      <div class="cp-pool-bar-top">
        <div class="cp-pool-bar-left">
          <label class="cp-toggle" title="${config.enabled ? "停用聚合 Codex" : "启用聚合 Codex"}"><input type="checkbox" data-pool-enabled aria-label="启用聚合 Codex" ${config.enabled ? "checked" : ""} ${busy ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></label>
          <div class="cp-pool-bar-text">
            <div class="cp-pool-master">聚合 Codex</div>
            <div class="cp-pool-next" data-pool-next>${poolNextHtml()}</div>
          </div>
        </div>
        <div class="cp-pool-bar-actions">
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-new-group ${busy ? "disabled" : ""}>+ 新建小组</button>
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-advanced-toggle aria-expanded="${state.poolAdvancedOpen}">模型与高级 ${state.poolAdvancedOpen ? "▾" : "▸"}</button>
        </div>
      </div>
      ${advanced}
    </section>`;
  }

  function syncPoolDynamicDom(recordId = null) {
    const body = state.modal?.querySelector("[data-cp-body]");
    const config = state.pool;
    if (!body || !config || state.view !== "accounts") return;
    if (recordId) {
      const id = String(recordId);
      body.querySelectorAll("[data-pool-routing]").forEach((el) => {
        if (el.dataset.poolRouting === id) el.textContent = poolRoutingInfo(id).text;
      });
      const tempHint = body.querySelector(`[data-pool-temp-hint="${id}"]`);
      if (tempHint) tempHint.textContent = temporaryHintText(id, config.accountTemporary?.[id], config) || "至少设置一项 5h / 周额度 / 时间条件，任一先到即执行回退。";
    } else {
      body.querySelectorAll("[data-pool-routing]").forEach((el) => {
        el.textContent = poolRoutingInfo(el.dataset.poolRouting).text;
      });
    }
    const nextSlot = body.querySelector("[data-pool-next]");
    if (nextSlot) nextSlot.innerHTML = poolNextHtml();
    const refreshBtn = state.modal?.querySelector("[data-pool-refresh-all]");
    if (refreshBtn) {
      const loading = poolAnyUsageLoading();
      refreshBtn.disabled = state.poolBusy || loading || !state.accounts.length;
      refreshBtn.dataset.spinning = String(loading);
    }
  }

  function compactMetersMarkup(entry) {
    const loading = !entry || (entry.status === "loading" && !entry.usage);
    const errored = entry?.status === "error" && !entry?.usage;
    if (loading) return '<div class="cp-acc-meter-status">额度读取中…</div>';
    if (errored) return `<div class="cp-acc-meter-status">${escapeHtml(entry.message || "额度暂不可用")}</div>`;
    if (!entry?.usage) return '<div class="cp-acc-meter-status">额度未知</div>';
    const pair = accountWindowPair(entry.usage);
    const row = (label, win) => {
      const rem = win?.remaining;
      const tone = quotaTone(rem);
      const val = rem != null ? `${rem.toFixed(0)}%` : "—";
      const width = rem != null ? rem : 0;
      return `<div class="cp-acc-meter"><span>${label}</span><span class="cp-acc-meter-bar"><span class="cp-acc-meter-fill" data-tone="${tone}" style="width:${width}%"></span></span><span class="cp-acc-meter-val" data-tone="${tone}">${val}</span></div>`;
    };
    return `${row("5h", pair.short)}${row("周", pair.long)}`;
  }

  function syncUsageSlot(recordId) {
    const body = state.modal?.querySelector("[data-cp-body]");
    if (!body || state.view !== "accounts") return;
    const id = String(recordId || "");
    const account = state.accounts.find((a) => String(a?.recordId || "") === id);
    if (!account) {
      if (!isEditingInModal()) renderAccounts();
      return;
    }
    const usageState = state.usage.get(id);
    const meterSlot = body.querySelector(`[data-cp-meter-slot="${id}"]`);
    if (meterSlot) meterSlot.innerHTML = compactMetersMarkup(usageState);
    const slot = body.querySelector(`[data-cp-usage-slot="${id}"]`);
    if (slot) {
      slot.innerHTML = `${usageMarkup(usageState, id)}${extrasMarkup(usageState, account)}`;
      slot.querySelectorAll("[data-cp-usage-retry]").forEach((button) => {
        button.addEventListener("click", () => void loadUsage(button.dataset.cpUsageRetry));
      });
      bindResetActions(slot);
    } else if (!meterSlot && !isEditingInModal()) {
      renderAccounts();
      return;
    }
    syncPoolDynamicDom(id);
  }

  function refreshAllUsage() {
    const generation = state.generation;
    const queue = state.accounts.map((account) => String(account?.recordId || "")).filter(Boolean);
    if (!queue.length) return;
    for (const id of queue) {
      state.usage.set(id, { ...state.usage.get(id), status: "loading" });
      syncUsageSlot(id);
    }
    async function worker() {
      while (queue.length && viewIsCurrent(generation)) await loadUsage(queue.shift(), generation);
    }
    const workers = Math.min(3, queue.length);
    for (let index = 0; index < workers; index += 1) void worker();
  }

  function renderAccounts() {
    const body = state.modal?.querySelector("[data-cp-body]");
    if (!body) return;
    const prevScroll = body.scrollTop;
    syncModalHeader();
    if (state.loading) {
      body.innerHTML = `${messageMarkup()}<div class="cp-account-empty">正在读取本地账户…</div>`;
      return;
    }
    const hasPool = !state.signedOut && state.pool != null;
    const config = state.pool;
    const busy = state.switching || state.deleting || state.webLoginStarting;
    if (!hasPool) {
      const listMarkup = state.accounts.length
        ? `<div class="cp-account-list">${state.accounts.map((account) => legacyAccountMarkup(account)).join("")}</div>`
        : '<div class="cp-account-empty">暂无已保存账户。可导入 auth.json，或通过官方登录页面添加。</div>';
      const webLogin = state.signedOut ? "" : `<button type="button" class="cp-account-button" data-primary="true" data-cp-web-login ${busy ? "disabled" : ""}>${state.webLoginStarting ? "正在重启…" : "网页登录新账户"}</button>`;
      body.innerHTML = `${messageMarkup()}${listMarkup}<div class="cp-account-list-actions"><button type="button" class="cp-account-button" data-cp-add ${busy ? "disabled" : ""}>导入 auth.json</button>${webLogin}</div>`;
      body.scrollTop = prevScroll;
      bindCommonAccountActions(body);
      body.querySelector("[data-cp-add]")?.addEventListener("click", () => switchView("import"));
      body.querySelector("[data-cp-web-login]")?.addEventListener("click", () => void startWebLogin());
      focusActiveInlineInput(body);
      return;
    }
    const byId = new Map(state.accounts.map((a) => [String(a?.recordId || ""), a]));
    const slots = config.poolSlots || [];
    const inPoolIds = new Set(config.accountOrder || []);
    const otherIds = state.accounts.map((a) => String(a?.recordId || "")).filter((id) => !inPoolIds.has(id));
    let listMarkup = "";
    if (!state.accounts.length) {
      listMarkup = '<div class="cp-account-empty">暂无已保存账户。可导入 auth.json，或通过官方登录页面添加。</div>';
    } else {
      const slotsMarkup = slots.length
        ? `<div class="cp-sched-section-head"><span class="cp-sched-section-title">调度顺序表<span class="cp-sched-section-count">${slots.length} 项</span></span><span>小组内先看活跃对话数，再看周评分 · 小组外按顺序顺延 · 可拖拽排序</span></div>
           <div class="cp-sched-stack" data-pool-schedule>${slots.map((slot, idx) => (
             slot.kind === "account"
               ? standaloneSlotMarkup(byId.get(slot.recordId), idx, slots.length, config)
               : groupSlotMarkup(slot, idx, slots.length, byId, config)
           )).join("")}</div>`
        : `<div class="cp-sched-section-head"><span class="cp-sched-section-title">调度顺序表</span><span>暂无参与账户，展开下方账户选择“自动”或“优先”即可加入</span></div>`;
      const otherMarkup = otherIds.length
        ? `<div class="cp-sched-section-head"><span class="cp-sched-section-title">未参与聚合<span class="cp-sched-section-count">${otherIds.length}</span></span><span>展开选择位置，或拖入上方顺序表 / 小组</span></div>
           <div class="cp-account-list" data-pool-drop-unassigned>${otherIds.map((id) => poolAccountRowMarkup(byId.get(id), { slotIndex: -1, slotTotal: slots.length, groupId: null, config })).join("")}</div>`
        : "";
      listMarkup = `${slotsMarkup}${otherMarkup}`;
    }
    body.innerHTML = `${messageMarkup()}${poolBarMarkup()}${listMarkup}`;
    body.scrollTop = prevScroll;
    bindCommonAccountActions(body);
    bindPoolActions(body);
    focusActiveInlineInput(body);
  }

  function focusActiveInlineInput(body) {
    const input = body.querySelector("[data-cp-rename-input], [data-pool-group-rename-input]");
    if (input) {
      input.focus();
      input.select?.();
    }
  }

  function bindCommonAccountActions(body) {
    body.querySelectorAll("[data-cp-switch]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void switchAccount(button.dataset.cpSwitch, button);
      });
    });
    body.querySelectorAll("[data-cp-delete]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        state.openMenuId = "";
        void deleteAccount(button.dataset.cpDelete);
      });
    });
    body.querySelectorAll("[data-cp-rename-start]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        state.openMenuId = "";
        beginRename(button.dataset.cpRenameStart);
      });
    });
    body.querySelectorAll("[data-cp-rename-cancel]").forEach((button) => {
      button.addEventListener("click", (event) => { event.stopPropagation(); cancelRename(); });
    });
    body.querySelectorAll("[data-cp-rename-save]").forEach((button) => {
      button.addEventListener("click", (event) => { event.stopPropagation(); void saveRename(button.dataset.cpRenameSave); });
    });
    body.querySelectorAll("[data-cp-rename-input]").forEach((input) => {
      input.addEventListener("click", (event) => event.stopPropagation());
      input.addEventListener("input", () => { state.aliasDraft = input.value; });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); void saveRename(input.dataset.cpRenameInput); }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRename(); }
      });
    });
    body.querySelectorAll("[data-cp-usage-retry]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        state.openMenuId = "";
        void loadUsage(button.dataset.cpUsageRetry);
      });
    });
    bindResetActions(body);
  }

  function commitGroupRename(groupId) {
    const config = state.pool;
    if (!config) return;
    const group = poolGroups(config).find((g) => g.id === groupId);
    const trimmed = String(state.groupNameDraft || "").trim();
    if (group && trimmed && trimmed.length <= 40) {
      group.name = trimmed;
      poolAutosave.schedule(0);
    }
    state.editingGroupId = "";
    state.groupNameDraft = "";
    renderAccounts();
  }

  function bindPoolActions(body) {
    const config = state.pool;
    if (!config) return;
    const saveSoon = (delay = 0) => poolAutosave.schedule(delay);
    body.querySelector("[data-pool-enabled]")?.addEventListener("change", (event) => {
      config.enabled = event.target.checked;
      const bar = body.querySelector("[data-pool-bar]");
      if (bar) bar.dataset.enabled = String(config.enabled);
      syncPoolDynamicDom();
      saveSoon();
    });
    body.querySelector("[data-pool-new-group]")?.addEventListener("click", () => {
      syncPoolModels(body);
      const id = createPoolGroup(config);
      const group = poolGroups(config).find((g) => g.id === id);
      state.editingGroupId = id;
      state.groupNameDraft = group?.name || "";
      renderAccounts();
      saveSoon();
    });
    body.querySelector("[data-pool-advanced-toggle]")?.addEventListener("click", () => {
      syncPoolModels(body);
      state.poolAdvancedOpen = !state.poolAdvancedOpen;
      renderAccounts();
    });
    body.querySelector("[data-pool-force-priority]")?.addEventListener("change", (event) => {
      config.forcePriority = event.target.checked;
      saveSoon();
    });
    body.querySelector("[data-pool-auto-activate]")?.addEventListener("change", (event) => {
      config.autoActivate = event.target.checked;
      saveSoon();
    });
    body.querySelector("[data-pool-discover]")?.addEventListener("click", () => void discoverPoolModels());
    body.querySelectorAll("[data-pool-model-visible], [data-pool-model-name]").forEach((input) => {
      input.addEventListener("input", () => {
        syncPoolModels(body);
        saveSoon(input.type === "checkbox" ? 0 : POOL_TYPING_DELAY);
      });
    });
    // Row expand / collapse
    body.querySelectorAll("[data-cp-row-toggle]").forEach((line) => {
      const toggleRow = (event) => {
        if (event.target.closest("button,input,select,a,.cp-more-wrap,.cp-account-rename")) return;
        const id = line.dataset.cpRowToggle;
        if (state.expandedAccounts.has(id)) state.expandedAccounts.delete(id);
        else state.expandedAccounts.add(id);
        state.openMenuId = "";
        renderAccounts();
      };
      line.addEventListener("click", toggleRow);
      line.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggleRow(event);
      });
    });
    // Overflow ⋯ menu toggle
    body.querySelectorAll("[data-cp-more-toggle]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const id = btn.dataset.cpMoreToggle;
        state.openMenuId = state.openMenuId === id ? "" : id;
        renderAccounts();
      });
    });
    // Group rename & delete
    body.querySelectorAll("[data-pool-group-rename-start]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const gid = btn.dataset.poolGroupRenameStart;
        const group = poolGroups(config).find((g) => g.id === gid);
        if (!group) return;
        state.editingGroupId = gid;
        state.groupNameDraft = group.name;
        renderAccounts();
      });
    });
    body.querySelectorAll("[data-pool-group-rename-save]").forEach((btn) => {
      btn.addEventListener("click", (event) => { event.stopPropagation(); commitGroupRename(btn.dataset.poolGroupRenameSave); });
    });
    body.querySelectorAll("[data-pool-group-rename-cancel]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        state.editingGroupId = "";
        state.groupNameDraft = "";
        renderAccounts();
      });
    });
    body.querySelectorAll("[data-pool-group-rename-input]").forEach((input) => {
      input.addEventListener("click", (event) => event.stopPropagation());
      input.addEventListener("input", () => { state.groupNameDraft = input.value; });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); commitGroupRename(input.dataset.poolGroupRenameInput); }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); state.editingGroupId = ""; state.groupNameDraft = ""; renderAccounts(); }
      });
    });
    body.querySelectorAll("[data-pool-group-delete]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const gid = btn.dataset.poolGroupDelete;
        deletePoolGroup(config, gid);
        renderAccounts();
        saveSoon();
      });
    });
    // Slot reorder buttons (Shift = top / bottom)
    const moveSlotBy = (slotIdx, delta, toEdge) => {
      const len = (config.poolSlots || []).length;
      const target = toEdge ? (delta < 0 ? 0 : len - 1) : slotIdx + delta;
      if (!movePoolSlot(config, slotIdx, target)) return;
      state.openMenuId = "";
      renderAccounts();
      saveSoon();
    };
    body.querySelectorAll("[data-pool-slot-up]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        moveSlotBy(Number(btn.dataset.poolSlotUp), -1, event.shiftKey);
      });
    });
    body.querySelectorAll("[data-pool-slot-down]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        moveSlotBy(Number(btn.dataset.poolSlotDown), 1, event.shiftKey);
      });
    });
    body.querySelectorAll("[data-pool-slot-top]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        moveSlotBy(Number(btn.dataset.poolSlotTop), -1, true);
      });
    });
    // Segmented mode selector [不参与 | 自动 | 优先]
    body.querySelectorAll("[data-pool-mode]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        syncPoolModels(body);
        const id = btn.dataset.poolModeAccount;
        const mode = btn.dataset.poolMode;
        setAccountPoolMode(config, id, mode);
        state.openMenuId = "";
        renderAccounts();
        saveSoon();
      });
    });
    // Group selector inside account detail
    body.querySelectorAll("[data-pool-group-select]").forEach((select) => {
      select.addEventListener("change", () => {
        syncPoolModels(body);
        const id = select.dataset.poolGroupSelect;
        const gid = select.value;
        if (gid) setAccountPoolMode(config, id, "auto", gid);
        renderAccounts();
        saveSoon();
      });
    });
    // Unified temporary / conditional transition toggle
    body.querySelectorAll("[data-pool-temp-switch]").forEach((input) => {
      input.addEventListener("change", () => {
        syncPoolModels(body);
        const id = input.dataset.poolTempSwitch;
        if (!input.checked) {
          delete config.accountTemporary[id];
          if (state.tempDraftAccounts.delete(id)) {
            removeAccountFromSlots(config, id);
          }
          renderAccounts();
          saveSoon();
        } else {
          if (!config.accountOrder.includes(id)) {
            setAccountPoolMode(config, id, "auto");
            state.tempDraftAccounts.add(id);
          }
          config.accountTemporary[id] = {
            shortTermPercent: null,
            shortRemainingPercent: null,
            longTermPercent: null,
            weeklyRemainingPercent: null,
            durationMinutes: null,
            untilReset: null,
            fallback: { kind: "leave" },
          };
          state.expandedAccounts.add(id);
          renderAccounts();
          saveSoon();
          state.modal?.querySelector(`[data-pool-temp="shortTermPercent"][data-pool-temp-account="${id}"]`)?.focus();
        }
      });
    });
    // Fallback destination selector
    body.querySelectorAll("[data-pool-fallback]").forEach((select) => {
      select.addEventListener("change", () => {
        const id = select.dataset.poolFallback;
        const temp = ((config.accountTemporary ||= {})[id] ||= {});
        temp.fallback = parseFallbackValue(select.value);
        syncPoolDynamicDom(id);
        saveSoon();
      });
    });
    // Temporary conditions (5h / week / duration / reset presets)
    body.querySelectorAll("[data-pool-temp]").forEach((input) => {
      input.addEventListener("input", () => {
        const id = input.dataset.poolTempAccount;
        const temp = ((config.accountTemporary ||= {})[id] ||= { fallback: { kind: "leave" } });
        const key = input.dataset.poolTemp;
        const value = input.value.trim();
        temp[key] = value === "" ? null : Number(value);
        if (key === "durationMinutes" && value !== "") temp.untilReset = null;
        if (hasTemporaryCondition(temp)) state.tempDraftAccounts.delete(id);
        syncPoolDynamicDom(id);
        saveSoon(POOL_TYPING_DELAY);
      });
    });
    body.querySelectorAll("[data-pool-temp-preset]").forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.dataset.poolTempAccount;
        const preset = button.dataset.poolTempPreset;
        const temp = ((config.accountTemporary ||= {})[id] ||= { fallback: { kind: "leave" } });
        if (temp.untilReset === preset) {
          temp.untilReset = null;
        } else {
          temp.untilReset = preset;
          temp.durationMinutes = null;
          const durationInput = body.querySelector(`[data-pool-temp="durationMinutes"][data-pool-temp-account="${id}"]`);
          if (durationInput) durationInput.value = "";
        }
        if (hasTemporaryCondition(temp)) state.tempDraftAccounts.delete(id);
        body.querySelectorAll(`[data-pool-temp-preset][data-pool-temp-account="${id}"]`).forEach((btn) => {
          const active = temp.untilReset === btn.dataset.poolTempPreset;
          btn.dataset.active = String(active);
          btn.setAttribute("aria-pressed", String(active));
        });
        syncPoolDynamicDom(id);
        saveSoon();
      });
    });
    // Reserve inputs & details persistence
    body.querySelectorAll("[data-pool-policy]").forEach((details) => {
      details.addEventListener("toggle", () => {
        if (details.open) state.expandedPolicies.add(details.dataset.poolPolicy);
        else state.expandedPolicies.delete(details.dataset.poolPolicy);
      });
    });
    body.querySelectorAll("[data-pool-reserve]").forEach((input) => {
      input.addEventListener("input", () => {
        const id = input.dataset.poolReserveAccount;
        const reserve = ((config.accountReserves ||= {})[id] ||= {});
        const value = input.value.trim();
        reserve[input.dataset.poolReserve] = value === "" ? null : Number(value);
        const summary = [["shortTermPercent", "5h"], ["longTermPercent", "周"]]
          .filter(([key]) => reserve?.[key] != null)
          .map(([key, name]) => `${name} ≥ ${reserve[key]}%`)
          .join(" · ");
        const summaryEl = body.querySelector(`[data-pool-reserve-summary="${id}"]`);
        if (summaryEl) summaryEl.textContent = `保留额度 · ${summary || "不限制"}`;
        syncPoolDynamicDom(id);
        saveSoon(POOL_TYPING_DELAY);
      });
    });
    // HTML5 Drag & Drop for schedule slots and accounts
    body.querySelectorAll("[data-drag-slot]").forEach((el) => {
      el.addEventListener("dragstart", (event) => {
        if (event.target.closest("[data-drag-account]") && event.target.closest("[data-drag-account]") !== el) return;
        state.dragPayload = { type: "slot", index: Number(el.dataset.dragSlot) };
        try { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", `slot:${el.dataset.dragSlot}`); } catch {}
      });
      el.addEventListener("dragover", (event) => {
        if (!state.dragPayload) return;
        event.preventDefault();
        el.dataset.dragOver = "true";
      });
      el.addEventListener("dragleave", () => { delete el.dataset.dragOver; });
      el.addEventListener("drop", (event) => {
        event.preventDefault();
        delete el.dataset.dragOver;
        const payload = state.dragPayload;
        state.dragPayload = null;
        if (!payload) return;
        const targetIdx = Number(el.dataset.dragSlot);
        const targetGroupId = el.dataset.groupId || null;
        if (payload.type === "slot") {
          if (movePoolSlot(config, payload.index, targetIdx)) { renderAccounts(); saveSoon(); }
        } else if (payload.type === "account") {
          if (targetGroupId) {
            setAccountPoolMode(config, payload.recordId, "auto", targetGroupId);
          } else {
            removeAccountFromSlots(config, payload.recordId);
            const insertAt = Math.max(0, Math.min(targetIdx, config.poolSlots.length));
            config.poolSlots.splice(insertAt, 0, { kind: "account", recordId: payload.recordId });
            syncLegacyFromSlots(config);
          }
          renderAccounts();
          saveSoon();
        }
      });
      el.addEventListener("dragend", () => { state.dragPayload = null; });
    });
    body.querySelectorAll("[data-drag-account]").forEach((el) => {
      el.addEventListener("dragstart", (event) => {
        event.stopPropagation();
        state.dragPayload = { type: "account", recordId: el.dataset.dragAccount };
        try { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", `account:${el.dataset.dragAccount}`); } catch {}
      });
      el.addEventListener("dragend", () => { state.dragPayload = null; });
    });
    const unassignedDrop = body.querySelector("[data-pool-drop-unassigned]");
    if (unassignedDrop) {
      unassignedDrop.addEventListener("dragover", (event) => {
        if (state.dragPayload?.type === "account") event.preventDefault();
      });
      unassignedDrop.addEventListener("drop", (event) => {
        event.preventDefault();
        const payload = state.dragPayload;
        state.dragPayload = null;
        if (payload?.type === "account") {
          setAccountPoolMode(config, payload.recordId, "none");
          renderAccounts();
          saveSoon();
        }
      });
    }
  }

  function standaloneSlotMarkup(account, slotIndex, slotTotal, config) {
    if (!account) return "";
    return `<div class="cp-sched-slot" data-pool-slot="${slotIndex}" data-drag-slot="${slotIndex}" draggable="true">${poolAccountRowMarkup(account, { slotIndex, slotTotal, groupId: null, config })}</div>`;
  }

  function groupSlotMarkup(group, slotIndex, slotTotal, byId, config) {
    const busy = state.poolBusy;
    const members = (group.members || [])
      .filter((id) => byId.has(id))
      .sort(compareLoad);
    const editing = state.editingGroupId === group.id;
    const titleMarkup = editing
      ? `<div class="cp-account-rename"><input class="cp-account-rename-input" style="height:24px;width:150px" data-pool-group-rename-input="${escapeHtml(group.id)}" value="${escapeHtml(state.groupNameDraft)}" maxlength="40" aria-label="小组名称"><span class="cp-account-rename-actions"><button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-pool-group-rename-save="${escapeHtml(group.id)}">保存</button><button type="button" class="cp-account-button cp-btn-compact" data-pool-group-rename-cancel>取消</button></span></div>`
      : `<span class="cp-group-title">${escapeHtml(group.name)}</span><button type="button" class="cp-account-pencil" data-pool-group-rename-start="${escapeHtml(group.id)}" title="重命名小组" aria-label="重命名小组">${pencilIcon()}</button><span class="cp-group-hint">${members.length} 个 · 按活跃对话数和周评分</span>`;
    const bodyMarkup = members.length
      ? `<div class="cp-account-list" style="border:0;border-radius:0 0 10px 10px">${members.map((id) => poolAccountRowMarkup(byId.get(id), { slotIndex, slotTotal, groupId: group.id, config })).join("")}</div>`
      : '<div class="cp-group-empty">空小组 · 可拖拽账户到此，或展开账户选择移入此组</div>';
    return `<section class="cp-sched-slot" data-pool-slot="${slotIndex}" data-drag-slot="${slotIndex}" data-group-id="${escapeHtml(group.id)}" draggable="true">
      <div class="cp-group-head">
        <div class="cp-group-head-left">
          <span class="cp-grip" title="拖动调整顺位" aria-hidden="true">⋮⋮</span>
          <span class="cp-slot-num">${slotIndex + 1}</span>
          ${titleMarkup}
        </div>
        <div class="cp-group-head-right">
          <button type="button" class="cp-account-button cp-btn-icon" data-pool-slot-up="${slotIndex}" title="上移，按住 Shift 置顶" aria-label="上移小组" ${busy || slotIndex <= 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="cp-account-button cp-btn-icon" data-pool-slot-down="${slotIndex}" title="下移，按住 Shift 置底" aria-label="下移小组" ${busy || slotIndex >= slotTotal - 1 ? "disabled" : ""}>↓</button>
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-group-delete="${escapeHtml(group.id)}" title="解散小组（成员移回未参与）" ${busy ? "disabled" : ""}>解散</button>
        </div>
      </div>
      ${bodyMarkup}
    </section>`;
  }

  function poolAccountRowMarkup(account, ctx) {
    const id = String(account?.recordId || "");
    const active = account?.active === true;
    const { config, slotIndex, slotTotal, groupId } = ctx;
    const { realName, alias, displayName, secondary } = accountDisplay(account);
    const usageState = state.usage.get(id);
    const renaming = state.editing === id;
    const open = state.expandedAccounts.has(id);
    const menuOpen = state.openMenuId === id;
    const inPool = slotIndex >= 0;
    const isStandalone = inPool && !groupId;
    const mode = !inPool ? "none" : isStandalone ? "priority" : "auto";
    const tempActive = isPoolTemporary(config, id);
    const temp = config.accountTemporary?.[id];
    const poolBusy = state.poolBusy;
    const actionBusy = state.switching || state.deleting || state.webLoginStarting;
    const groups = poolGroups(config);

    const leadSlot = isStandalone
      ? `<span class="cp-grip" title="拖动调整顺位" aria-hidden="true">⋮⋮</span><span class="cp-slot-num">${slotIndex + 1}</span>`
      : "";
    const tempBadge = tempActive
      ? `<span class="cp-pool-badge" data-kind="temporary" title="${escapeHtml(temporaryHintText(id, temp, config) || "待设置条件")}">临时→${escapeHtml(fallbackLabel(config, temp?.fallback, true))}</span>`
      : "";
    const nameMarkup = renaming
      ? `<div class="cp-account-rename"><input class="cp-account-rename-input" data-cp-rename-input="${escapeHtml(id)}" value="${escapeHtml(state.aliasDraft)}" maxlength="80" placeholder="输入别名（留空恢复真名）" aria-label="账户别名"><span class="cp-account-rename-actions"><button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-cp-rename-save="${escapeHtml(id)}" ${state.aliasSaving === id ? "disabled" : ""}>${state.aliasSaving === id ? "保存中…" : "保存"}</button><button type="button" class="cp-account-button cp-btn-compact" data-cp-rename-cancel ${state.aliasSaving === id ? "disabled" : ""}>取消</button></span></div>`
      : `<div class="cp-account-name-line"><span class="cp-account-name">${escapeHtml(displayName)}</span>${alias ? `<span class="cp-account-inline-real">(${escapeHtml(realName)})</span>` : ""}<button type="button" class="cp-account-pencil" data-cp-rename-start="${escapeHtml(id)}" title="重命名别名" aria-label="重命名别名">${pencilIcon()}</button>${active ? '<span class="cp-account-badge">当前</span>' : ""}${tempBadge}</div>`;
    const routingSpan = `<span class="cp-pool-routing" data-pool-routing="${escapeHtml(id)}">${escapeHtml(poolRoutingInfo(id).text)}</span>`;
    const primaryBtn = active
      ? '<span class="cp-account-state" aria-label="当前账户">当前账户</span>'
      : `<button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-cp-switch="${escapeHtml(id)}" ${actionBusy ? "disabled" : ""}>${state.switching === id ? "切换中…" : "切换"}</button>`;

    const moveMenuItems = isStandalone
      ? `<hr>
         <button type="button" data-pool-slot-up="${slotIndex}" ${poolBusy || slotIndex <= 0 ? "disabled" : ""}>上移（Shift 置顶）</button>
         <button type="button" data-pool-slot-down="${slotIndex}" ${poolBusy || slotIndex >= slotTotal - 1 ? "disabled" : ""}>下移（Shift 置底）</button>
         <button type="button" data-pool-slot-top="${slotIndex}" ${poolBusy || slotIndex <= 0 ? "disabled" : ""}>移到最前</button>`
      : "";
    const quickJoinItems = !inPool
      ? `<hr><button type="button" data-pool-mode="auto" data-pool-mode-account="${escapeHtml(id)}" ${poolBusy ? "disabled" : ""}>加入自动分配组</button><button type="button" data-pool-mode="priority" data-pool-mode-account="${escapeHtml(id)}" ${poolBusy ? "disabled" : ""}>加入优先顺序位</button>`
      : `<hr><button type="button" data-pool-mode="none" data-pool-mode-account="${escapeHtml(id)}" ${poolBusy ? "disabled" : ""}>移出聚合池</button>`;
    const menuHtml = menuOpen
      ? `<div class="cp-more-menu" role="menu">
          <button type="button" data-cp-usage-retry="${escapeHtml(id)}">刷新额度</button>
          ${moveMenuItems}
          ${quickJoinItems}
          <hr>
          <button type="button" data-danger="true" data-cp-delete="${escapeHtml(id)}" ${active || actionBusy ? "disabled" : ""}>${active ? "删除（当前不可删）" : state.deleting === id ? "删除中…" : "删除账户"}</button>
        </div>`
      : "";

    let detailMarkup = "";
    if (open) {
      const healthItems = poolHealthItems(id);
      const healthHtml = healthItems.length
        ? `<div class="cp-pool-health-list">${healthItems.map((item) => `<span class="cp-pool-health" data-kind="${escapeHtml(item.kind)}">${escapeHtml(item.text)}</span>`).join("")}</div>`
        : "";
      const groupPicker = mode === "auto" && groups.length > 0
        ? `<label class="cp-pool-row-inline"><span>所属小组</span><select class="cp-pool-select" data-pool-group-select="${escapeHtml(id)}" aria-label="所属自动小组" ${poolBusy ? "disabled" : ""}>${groups.map((g) => `<option value="${escapeHtml(g.id)}" ${g.id === groupId ? "selected" : ""}>${escapeHtml(g.name)}</option>`).join("")}</select></label>`
        : "";
      detailMarkup = `<div class="cp-acc-detail" data-cp-acc-detail="${escapeHtml(id)}">
        <div class="cp-acc-detail-grid">
          <div class="cp-detail-card">
            <h4 class="cp-detail-card-title">额度与重置卡</h4>
            <div class="cp-account-usage" data-cp-usage-slot="${escapeHtml(id)}">${usageMarkup(usageState, id)}${extrasMarkup(usageState, account)}</div>
            ${healthHtml}
          </div>
          <div class="cp-detail-card">
            <h4 class="cp-detail-card-title">聚合池分配</h4>
            <div class="cp-seg" role="group" aria-label="账户聚合位置">
              <button type="button" data-pool-mode="none" data-pool-mode-account="${escapeHtml(id)}" data-active="${mode === "none"}" ${poolBusy ? "disabled" : ""}>不参与</button>
              <button type="button" data-pool-mode="auto" data-pool-mode-account="${escapeHtml(id)}" data-active="${mode === "auto"}" ${poolBusy ? "disabled" : ""}>自动</button>
              <button type="button" data-pool-mode="priority" data-pool-mode-account="${escapeHtml(id)}" data-active="${mode === "priority"}" ${poolBusy ? "disabled" : ""}>优先</button>
            </div>
            ${groupPicker}
            <div class="cp-pool-temp-toggle"><label class="cp-toggle" title="${tempActive ? "关闭临时规则" : "开启临时规则"}"><input type="checkbox" data-pool-temp-switch="${escapeHtml(id)}" aria-label="临时加入，达标后回退" ${tempActive ? "checked" : ""} ${poolBusy ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></label><div><div class="cp-pool-temp-title">临时加入</div><div class="cp-pool-temp-sub">达标后回退到设定位置</div></div></div>
            ${tempActive ? poolTemporaryEditor(id, temp, config, poolBusy) : ""}
            ${poolReserveEditor(id, config.accountReserves?.[id], poolBusy || !inPool)}
          </div>
        </div>
      </div>`;
    }
    return `<div class="cp-acc-row cp-account-row" style="display:block;padding:0" data-record-id="${escapeHtml(id)}" data-active="${active}" data-open="${open}" ${!isStandalone ? `data-drag-account="${escapeHtml(id)}" draggable="true"` : ""}>
      <div class="cp-acc-line" data-cp-row-toggle="${escapeHtml(id)}" role="button" tabindex="0" aria-expanded="${open}" aria-label="${escapeHtml(displayName)}账户详情">
        <div class="cp-acc-lead"><span class="cp-acc-chev" aria-hidden="true">▶</span>${leadSlot}</div>
        <div class="cp-account-main">
          ${nameMarkup}
          <div class="cp-account-meta">${secondary ? `<span>${escapeHtml(secondary)}</span>` : ""}${account?.plan ? `<span>${escapeHtml(account.plan)}</span>` : ""}${routingSpan}</div>
        </div>
        <div class="cp-acc-meters" data-cp-meter-slot="${escapeHtml(id)}">${compactMetersMarkup(usageState)}</div>
        <div class="cp-acc-actions">
          ${primaryBtn}
          <div class="cp-more-wrap">
            <button type="button" class="cp-icon-btn" data-cp-more-toggle="${escapeHtml(id)}" aria-label="更多操作" aria-expanded="${menuOpen}">⋯</button>
            ${menuHtml}
          </div>
        </div>
      </div>
      ${detailMarkup}
    </div>`;
  }

  function legacyAccountMarkup(account) {
    const id = String(account?.recordId || "");
    const active = account?.active === true;
    const { realName, alias, displayName, secondary } = accountDisplay(account);
    const usageState = state.usage.get(id);
    const renaming = state.editing === id;
    const nameMarkup = renaming
      ? `<div class="cp-account-rename"><input class="cp-account-rename-input" data-cp-rename-input="${escapeHtml(id)}" value="${escapeHtml(state.aliasDraft)}" maxlength="80" placeholder="输入别名（留空恢复真名）" aria-label="账户别名"><span class="cp-account-rename-actions"><button type="button" class="cp-account-button" data-primary="true" data-cp-rename-save="${escapeHtml(id)}" ${state.aliasSaving === id ? "disabled" : ""}>${state.aliasSaving === id ? "保存中…" : "保存"}</button><button type="button" class="cp-account-button" data-cp-rename-cancel ${state.aliasSaving === id ? "disabled" : ""}>取消</button></span></div>`
      : `<div class="cp-account-name-line"><span class="cp-account-name">${escapeHtml(displayName)}</span>${alias ? `<span class="cp-account-inline-real">(${escapeHtml(realName)})</span>` : ""}<button type="button" class="cp-account-pencil" data-cp-rename-start="${escapeHtml(id)}" title="重命名别名" aria-label="重命名别名">${pencilIcon()}</button>${active ? '<span class="cp-account-badge">当前</span>' : ""}</div>`;
    const actionBusy = state.switching || state.deleting || state.webLoginStarting;
    return `<div class="cp-account-row" data-record-id="${escapeHtml(id)}" data-active="${active}">
      <div class="cp-account-main">
        ${nameMarkup}
        <div class="cp-account-meta">${secondary ? `<span>${escapeHtml(secondary)}</span>` : ""}${account?.plan ? `<span>${escapeHtml(account.plan)}</span>` : ""}</div>
        <div class="cp-account-usage" data-cp-usage-slot="${escapeHtml(id)}">${usageMarkup(usageState, id)}${extrasMarkup(usageState, account)}</div>
      </div>
      <div class="cp-account-row-actions"><button type="button" class="cp-account-button" data-primary="${!active}" data-cp-switch="${escapeHtml(id)}" ${active || actionBusy ? "disabled" : ""}>${state.switching === id ? "切换中…" : active ? "当前账户" : "切换"}</button><button type="button" class="cp-account-button" data-danger="true" data-cp-delete="${escapeHtml(id)}" ${active || actionBusy ? "disabled" : ""} title="${active ? "请先切换到其他账户再删除" : "删除已保存账户"}">${state.deleting === id ? "删除中…" : "删除"}</button></div>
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
    const parts = [];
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
    if (!parts.length && !panel?.open) return "";
    return `${parts.length ? `<div class="cp-account-extras">${parts.join("")}</div>` : ""}${panel?.open ? resetPanelMarkup(recordId, panel) : ""}`;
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
      } else {
        applyPoolSnapshot(result?.subscription);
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
    if (state.view === "accounts") syncUsageSlot(recordId);
    else if (state.view === "usage") renderUsageSummary();
    const current = () => viewIsCurrent(generation) && state.usage.get(recordId)?.request === request;
    try {
      const result = await invoke("/accounts/usage", { recordId });
      if (!current()) return;
      state.usage.set(recordId, { status: "ok", usage: result?.usage || {}, updatedAt: Date.now() });
    } catch (error) {
      if (!current()) return;
      state.usage.set(recordId, { ...previous, status: "error", message: error?.message || "额度暂不可用" });
    }
    if (state.view === "accounts") syncUsageSlot(recordId);
    else if (state.view === "usage") renderUsageSummary();
    if (state.popover?.root?.isConnected) renderUsagePopover();
  }

  function beginRename(recordId) {
    const account = state.accounts.find((value) => String(value?.recordId || "") === String(recordId));
    if (!account) return;
    state.editing = String(recordId);
    state.aliasDraft = String(account.alias || "");
    setMessage("");
    renderAccounts();
  }

  function cancelRename() {
    state.editing = "";
    state.aliasDraft = "";
    state.aliasSaving = "";
    renderAccounts();
  }

  async function saveRename(recordId) {
    if (!recordId || state.aliasSaving) return;
    const alias = String(state.aliasDraft || "").trim();
    if (alias.length > 80 || /[\u0000-\u001f\u007f]/.test(alias)) {
      setMessage("账户别名最多 80 个字符，不能包含控制字符。", "error");
      renderAccounts();
      return;
    }
    state.aliasSaving = String(recordId);
    setMessage("");
    renderAccounts();
    try {
      const result = await invoke("/accounts/rename", { recordId, alias });
      const nextAlias = result?.account?.alias || (alias || null);
      const account = state.accounts.find((value) => String(value?.recordId || "") === String(recordId));
      if (account) account.alias = nextAlias;
      const popAccount = state.popoverAccounts.find((value) => String(value?.recordId || "") === String(recordId));
      if (popAccount) popAccount.alias = nextAlias;
      state.editing = "";
      state.aliasDraft = "";
      setMessage(alias ? "账户别名已保存。" : "已恢复显示真名。", "success");
      if (state.popover?.root?.isConnected) renderUsagePopover();
    } catch (error) {
      setMessage(error?.message || "账户别名保存失败", "error");
    } finally {
      state.aliasSaving = "";
    }
    renderAccounts();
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
    const label = account ? (String(account.alias || "").trim() ? accountDisplay(account).fullName : (account.email || account.name || "这个账户")) : "这个账户";
    if (!window.confirm(`确定删除已保存账户“${label}”吗？\n\n这不会删除 ChatGPT 账户本身。`)) return;
    state.deleting = recordId;
    setMessage("");
    renderAccounts();
    try {
      await invoke("/accounts/delete", { recordId });
      state.accounts = state.accounts.filter((value) => String(value?.recordId || "") !== recordId);
      state.usage.delete(recordId);
      if (state.pool) {
        removeAccountFromSlots(state.pool, recordId);
        delete state.pool.accountReserves[recordId];
        delete state.pool.accountTemporary[recordId];
        delete state.pool.accountPriorityExit[recordId];
        state.tempDraftAccounts.delete(recordId);
        state.expandedAccounts.delete(recordId);
      }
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

  function parseAuthJsonObject(raw) {
    try {
      const value = JSON.parse(raw);
      return !!value && typeof value === "object" && !Array.isArray(value);
    } catch {
      return false;
    }
  }

  function renderImport() {
    const body = state.modal?.querySelector("[data-cp-body]");
    if (!body) return;
    const batch = state.importFiles;
    const isBatch = batch.length > 0;
    const validCount = batch.filter((item) => item.valid && item.status !== "ok").length;
    const invalidCount = batch.length - validCount;
    const importLabel = state.importing
      ? "导入中…"
      : isBatch
        ? `批量导入 (${validCount})`
        : "导入";
    const importDisabled = state.importing || (isBatch && validCount === 0);
    const contentMarkup = isBatch
      ? `<div class="cp-import-batch" data-cp-batch-list>
          <div class="cp-import-batch-head">
            <span>已选择 ${batch.length} 个文件（${validCount} 个可导入${invalidCount ? `，${invalidCount} 个无效` : ""}）</span>
            <button type="button" class="cp-import-batch-clear" data-cp-batch-clear ${state.importing ? "disabled" : ""}>清空列表</button>
          </div>
          <div class="cp-import-batch-list">${batch.map((item, idx) => {
            const st = item.status === "ok"
              ? { state: "ok", text: "已导入" }
              : item.status === "importing"
                ? { state: "pending", text: "导入中…" }
                : !item.valid || item.status === "error"
                  ? { state: "error", text: item.error || "无效的 JSON 对象" }
                  : { state: "pending", text: "待导入" };
            return `<div class="cp-import-batch-row" data-cp-batch-row="${idx}"><span class="cp-import-batch-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span><span class="cp-import-batch-status" data-state="${st.state}">${escapeHtml(st.text)}</span><button type="button" class="cp-import-batch-remove" data-cp-batch-remove="${idx}" aria-label="移出 ${escapeHtml(item.name)}" ${state.importing ? "disabled" : ""}>×</button></div>`;
          }).join("")}</div>
        </div>`
      : `<label class="cp-import-label"><span>auth.json 内容${state.sourceName ? ` · ${escapeHtml(state.sourceName)}` : ""}</span><textarea class="cp-import-textarea" data-cp-auth autocomplete="off" spellcheck="false" placeholder="粘贴完整的 auth.json 内容">${escapeHtml(state.draft)}</textarea></label>`;
    body.innerHTML = `${messageMarkup()}<div class="cp-import">
      <div class="cp-import-heading"><h3 class="cp-import-title">添加账户</h3><p class="cp-import-description">粘贴完整的 auth.json，或选取单个 / 多个文件批量导入，确认导入后才会保存。</p></div>
      ${contentMarkup}
      <input type="file" multiple class="cp-file-input" data-cp-file>
      <div class="cp-import-actions"><button type="button" class="cp-account-button" data-cp-back ${state.importing ? "disabled" : ""}>返回</button><div class="cp-import-submit-actions"><button type="button" class="cp-account-button" data-cp-choose ${state.importing ? "disabled" : ""}>选取文件</button><button type="button" class="cp-account-button" data-primary="true" data-cp-import ${importDisabled ? "disabled" : ""}>${escapeHtml(importLabel)}</button></div></div>
    </div>`;
    const textarea = body.querySelector("[data-cp-auth]");
    textarea?.addEventListener("input", () => { state.draft = textarea.value; });
    const input = body.querySelector("[data-cp-file]");
    body.querySelector("[data-cp-back]").addEventListener("click", () => switchView("accounts"));
    body.querySelector("[data-cp-choose]").addEventListener("click", () => input.click());
    body.querySelector("[data-cp-batch-clear]")?.addEventListener("click", () => {
      state.importFiles = [];
      setMessage("");
      renderImport();
    });
    body.querySelectorAll("[data-cp-batch-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.cpBatchRemove);
        if (Number.isInteger(idx) && idx >= 0 && idx < state.importFiles.length) {
          state.importFiles.splice(idx, 1);
          if (!state.importFiles.length) setMessage("");
          renderImport();
        }
      });
    });
    input.addEventListener("change", () => {
      const files = Array.from(input.files || []);
      input.value = "";
      if (files.length === 1) void readFile(files[0]);
      else if (files.length > 1) void readFiles(files);
    });
    body.querySelector("[data-cp-import]").addEventListener("click", () => void importAuth());
  }

  async function readFile(file) {
    state.importFiles = [];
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

  async function readFiles(files) {
    state.draft = "";
    state.sourceName = "";
    const entries = await Promise.all(files.map(async (file, idx) => {
      const name = file?.name || `auth-${idx + 1}.json`;
      try {
        const content = await file.text();
        const valid = parseAuthJsonObject(content);
        return { name, content, valid, error: valid ? "" : "不是有效的 JSON 对象", status: "pending" };
      } catch (error) {
        return { name, content: "", valid: false, error: error?.message || "无法读取文件", status: "error" };
      }
    }));
    state.importFiles = entries;
    const validCount = entries.filter((item) => item.valid).length;
    setMessage(
      validCount
        ? `已读取 ${entries.length} 个文件（${validCount} 个可导入），点击“批量导入”后才会保存。`
        : `已读取 ${entries.length} 个文件，但没有有效的 auth.json 对象。`,
      validCount ? "success" : "error",
    );
    renderImport();
  }

  async function importAuth() {
    if (state.importing) return;
    if (state.importFiles.length > 0) {
      await importBatchFiles();
      return;
    }
    const textarea = state.modal?.querySelector("[data-cp-auth]");
    if (textarea) state.draft = textarea.value;
    if (!parseAuthJsonObject(state.draft)) {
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

  async function importBatchFiles() {
    const queue = state.importFiles;
    const validTargets = queue.filter((item) => item.valid && item.status !== "ok");
    if (!validTargets.length) {
      setMessage("没有可导入的有效 auth.json 文件。", "error");
      renderImport();
      return;
    }
    state.importing = true;
    setMessage("");
    renderImport();
    let succeeded = 0;
    const remaining = [];
    for (const item of queue) {
      if (!item.valid) {
        remaining.push(item);
        continue;
      }
      if (item.status === "ok") continue;
      item.status = "importing";
      renderImport();
      try {
        await invoke("/accounts/import", { authContents: item.content });
        item.status = "ok";
        item.error = "";
        succeeded += 1;
      } catch (error) {
        item.status = "error";
        item.error = error?.message || String(error);
        remaining.push(item);
      }
    }
    state.importing = false;
    state.importFiles = remaining;
    if (!remaining.length) {
      state.view = "accounts";
      setMessage(
        state.signedOut
          ? `已批量导入 ${succeeded} 个账户，点击“切换”即可使用。`
          : `已批量导入 ${succeeded} 个账户。`,
        "success",
      );
      await loadAccounts();
    } else {
      setMessage(
        succeeded
          ? `已导入 ${succeeded} 个账户，${remaining.length} 个失败（见下方列表）。`
          : `批量导入失败（${remaining.length} 个文件未导入），请检查下方列表。`,
        "error",
      );
      renderImport();
    }
  }

  function switchView(view) {
    const next = view === "import" ? "import" : "accounts";
    const prev = state.view;
    if (prev === next && next !== "accounts") return;
    if (prev === "accounts" && next === "import") void poolAutosave.flush();
    if (next !== "import") state.importFiles = [];
    state.view = next;
    setMessage("");
    renderBody();
    if (next === "import") state.modal?.querySelector("[data-cp-auth]")?.focus();
    else if (next === "accounts" && prev !== "accounts") void loadAccounts();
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
    state.editing = "";
    state.aliasDraft = "";
    state.aliasSaving = "";
    state.webLoginStarting = false;
    state.message = "";
    state.messageType = "";
    state.importFiles = [];
    state.importing = false;
    state.pool = null;
    state.poolSaved = null;
    state.poolStates = [];
    state.poolModels = [];
    state.poolBusy = false;
    state.poolAdvancedOpen = false;
    state.expandedAccounts.clear();
    state.openMenuId = "";
    state.editingGroupId = "";
    state.groupNameDraft = "";
    state.dragPayload = null;
    state.tempDraftAccounts.clear();
    state.poolSaveState = { kind: "idle", text: "" };
    const overlay = document.createElement("div");
    overlay.id = ROOT_ID;
    overlay.className = "cp-account-overlay";
    overlay.innerHTML = `<section class="cp-account-dialog" role="dialog" aria-modal="true" aria-labelledby="cp-account-title">
      <header class="cp-account-header">
        <div class="cp-account-header-main">
          <div class="cp-account-title-row">
            <h2 class="cp-account-title" id="cp-account-title">账户管理</h2>
            <div class="cp-account-pool-meta">
              <div class="cp-pool-save-state" data-cp-pool-save-state role="status" aria-live="polite"></div>
              <div class="cp-pool-save-state" data-cp-pool-model-status role="status"></div>
            </div>
          </div>
          <p class="cp-account-subtitle" data-cp-subtitle></p>
        </div>
        <div class="cp-account-header-actions">
          <button type="button" class="cp-icon-btn" data-pool-refresh-all hidden title="刷新全部账户额度" aria-label="刷新全部账户额度">${refreshIcon()}</button>
          <button type="button" class="cp-account-close" aria-label="关闭">${closeIcon()}</button>
        </div>
      </header>
      <div class="cp-account-body" data-cp-body aria-live="polite"></div>
      <footer class="cp-account-footer" data-cp-footer hidden></footer>
    </section>`;
    overlay.querySelector("[data-pool-refresh-all]")?.addEventListener("click", () => refreshAllUsage());
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay || event.target.closest(".cp-account-close")) {
        closeModal();
        return;
      }
      if (state.openMenuId && !event.target.closest(".cp-more-wrap")) {
        state.openMenuId = "";
        renderAccounts();
      }
    });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (state.openMenuId) {
          event.preventDefault();
          state.openMenuId = "";
          renderAccounts();
          return;
        }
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
    void poolAutosave.flush();
    closeUsageSummary();
    closeUsagePopover();
    state.generation += 1;
    state.unsubscribe?.();
    state.unsubscribe = null;
    document.querySelectorAll(`[${ITEM_ATTR}],[data-codex-plus-usage-section],[${SIGNED_OUT_ATTR}],[${POPOVER_HEAD_ATTR}],[${POPOVER_ALL_ATTR}]`).forEach((node) => node.remove());
    document.querySelectorAll(`[${POPOVER_ATTR}],[${POPOVER_ROOT_ATTR}]`).forEach((node) => {
      node.removeAttribute(POPOVER_ATTR);
      node.removeAttribute(POPOVER_ROOT_ATTR);
      node.removeAttribute("data-cp-usage-tab");
    });
    document.getElementById(ROOT_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
  }

  async function flushSaves() {
    await poolAutosave.flush();
  }

  window.__codexPlusAccounts = {
    version: VERSION,
    install,
    health,
    destroy,
    open: openModal,
    flushSaves,
    updateModelStatus: updatePoolModelStatus,
    state,
  };
  install();
})();
