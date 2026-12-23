(() => {
  "use strict";
  const String = window.String;

  const core = window.__codexPlusCore;
  const VERSION = 35;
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
  const POPOVER_IDLE_POLLS = 3;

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
    astraChecks: new Map(),
    astraBatch: null,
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
    popoverPresenceTimer: null,
    popoverPresenceBusy: null,
    generation: 0,
    loading: false,
    switching: "",
    deleting: "",
    confirmDeleteId: "",
    confirmWebLogin: false,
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
    modelSelection: null,
    expandedAccounts: new Set(),
    expandedPolicies: new Set(),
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
    return `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>`;
  }

  function chevronIcon() {
    return `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>`;
  }

  function trashIcon() {
    return `<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>`;
  }

  function returnIcon() {
    return `<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>`;
  }

  function plusIcon() {
    return `<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`;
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

      /* Modal Shell & Theme Tokens */
      .cp-account-overlay { position:fixed; inset:0; z-index:2147483000; display:grid; place-items:center; padding:20px; background:rgba(0,0,0,.58); backdrop-filter:blur(2px); }
      .cp-account-dialog {
        --cp-bg:#1c1c1e; --cp-surface:#232326; --cp-surface-2:#2a2a2e; --cp-surface-hover:#313136;
        --cp-detail-bg:#1e1e21; --cp-input-bg:#171719;
        --cp-border:rgba(255,255,255,.10); --cp-border-strong:rgba(255,255,255,.16); --cp-divider:rgba(255,255,255,.07);
        --cp-text:#f3f3f5; --cp-muted:#9b9ba3; --cp-faint:#6c6c75; --cp-button:#2a2a2e;
        --cp-accent:#339cff; --cp-accent-hover:#2589e8; --cp-accent-soft:rgba(51,156,255,.15); --cp-accent-text:#7cc0ff;
        --cp-amber:#f59e0b; --cp-amber-soft:rgba(245,158,11,.13); --cp-amber-row:rgba(245,158,11,.085); --cp-amber-line:rgba(245,158,11,.15); --cp-amber-border:rgba(245,158,11,.50); --cp-amber-text:#fbbf24; --cp-amber-text-strong:#fde68a;
        --cp-danger:#f87171; --cp-danger-soft:rgba(248,113,113,.13); --cp-danger-solid:#dc2626; --cp-danger-solid-hover:#b91c1c;
        --cp-ok:#4ade80; --cp-track:rgba(255,255,255,.11); --cp-bar-normal:rgba(243,243,245,.78);
        width:min(680px,calc(100vw - 28px)); max-height:min(900px,calc(100vh - 28px));
        display:flex; flex-direction:column; overflow:hidden;
        border:1px solid var(--cp-border-strong); border-radius:14px;
        color:var(--cp-text); background:var(--cp-bg);
        box-shadow:0 24px 64px rgba(0,0,0,.52); color-scheme:dark; font-family:inherit;
      }
      .cp-account-dialog * { box-sizing:border-box; }
      .cp-account-dialog[data-wide="true"] { width:min(940px,calc(100vw - 28px)); }

      /* Header */
      .cp-account-header { display:flex; align-items:flex-start; justify-content:space-between; gap:14px; padding:18px 20px 12px; border-bottom:1px solid var(--cp-divider); }
      .cp-account-header-main { min-width:0; flex:1 1 auto; }
      .cp-account-header-actions { display:flex; align-items:center; gap:8px; flex:0 0 auto; }
      .cp-account-title-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px 10px; }
      .cp-account-title { margin:0; font-size:18px; line-height:24px; font-weight:600; letter-spacing:-.015em; }
      .cp-account-subtitle { margin:3px 0 0; color:var(--cp-muted); font-size:12.5px; line-height:18px; }
      .cp-account-pool-meta { display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; }
      .cp-account-pool-meta:empty { display:none; }
      .cp-pool-save-state { display:inline-flex; align-items:center; gap:5px; color:var(--cp-muted); font-size:11.5px; line-height:18px; }
      .cp-pool-save-state:empty { display:none; }
      .cp-pool-save-state[data-kind="saved"]::before { content:"✓"; color:var(--cp-ok); font-weight:700; }
      .cp-pool-save-state[data-kind="error"] { color:var(--cp-danger); }
      .cp-pool-save-state[data-kind="draft"] { color:var(--cp-amber-text); }

      /* Unified Buttons, Switches & Inputs */
      .cp-account-button {
        display:inline-flex; align-items:center; justify-content:center; gap:5px;
        min-width:64px; height:30px; border:1px solid var(--cp-border-strong); border-radius:8px;
        padding:0 12px; color:var(--cp-text); background:var(--cp-button);
        cursor:pointer; font:inherit; font-size:12px; font-weight:500; white-space:nowrap;
        transition:background-color .12s ease,border-color .12s ease,color .12s ease,opacity .12s ease;
      }
      .cp-account-button svg { flex:0 0 auto; }
      .cp-account-button:hover:not(:disabled) { background:var(--cp-surface-hover); }
      .cp-account-button[data-primary="true"] { border-color:var(--cp-accent); color:#fff; background:var(--cp-accent); }
      .cp-account-button[data-primary="true"]:hover:not(:disabled) { border-color:var(--cp-accent-hover); background:var(--cp-accent-hover); }
      .cp-account-button[data-danger="true"] { color:var(--cp-danger); }
      .cp-account-button[data-danger="true"]:hover:not(:disabled) { border-color:rgba(248,113,113,.45); background:var(--cp-danger-soft); }
      .cp-account-button[data-danger-solid="true"] { border-color:var(--cp-danger-solid); color:#fff; background:var(--cp-danger-solid); }
      .cp-account-button[data-danger-solid="true"]:hover:not(:disabled) { border-color:var(--cp-danger-solid-hover); background:var(--cp-danger-solid-hover); }
      .cp-account-button:disabled { cursor:not-allowed; opacity:.46; }
      .cp-btn-compact { min-width:0; height:28px; padding:0 10px; border-radius:7px; font-size:12px; }
      .cp-account-button[data-spinning="true"] svg { animation:cp-spin .7s linear infinite; }

      .cp-icon-btn,.cp-account-close {
        display:grid; flex:0 0 auto; place-items:center; width:28px; height:28px;
        border:1px solid transparent; border-radius:7px; padding:0;
        color:var(--cp-muted); background:transparent; cursor:pointer; font:inherit;
        transition:background-color .12s ease,color .12s ease,border-color .12s ease;
      }
      .cp-icon-btn:hover:not(:disabled),.cp-account-close:hover { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-icon-btn:disabled { opacity:.36; cursor:not-allowed; }
      .cp-icon-btn[data-spinning="true"] svg { animation:cp-spin .7s linear infinite; }
      .cp-remove:hover:not(:disabled) { color:var(--cp-danger); background:var(--cp-danger-soft); }

      .cp-account-dialog input[type="checkbox"] { appearance:auto!important; -webkit-appearance:checkbox!important; display:inline-block; flex:0 0 auto; width:15px; height:15px; margin:0; padding:0; accent-color:var(--cp-accent); cursor:pointer; }
      .cp-account-dialog input[type="checkbox"]:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-account-dialog input[type="checkbox"]:disabled { opacity:.45; cursor:not-allowed; }

      .cp-toggle { position:relative; display:inline-flex; flex:0 0 auto; width:34px; height:20px; cursor:pointer; }
      .cp-toggle input { position:absolute!important; inset:0; width:100%!important; height:100%!important; margin:0!important; opacity:0; cursor:pointer; z-index:1; }
      .cp-toggle-track { display:block; width:100%; height:100%; border-radius:999px; background:var(--cp-faint); opacity:.72; transition:background-color .14s ease,opacity .14s ease; }
      .cp-toggle-track::after { content:""; position:absolute; top:3px; left:3px; width:14px; height:14px; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.3); transition:transform .14s ease; }
      .cp-toggle input:checked + .cp-toggle-track { background:var(--cp-accent); opacity:1; }
      .cp-toggle[data-tone="amber"] input:checked + .cp-toggle-track { background:var(--cp-amber); opacity:1; }
      .cp-toggle input:checked + .cp-toggle-track::after { transform:translateX(14px); }
      .cp-toggle input:focus-visible + .cp-toggle-track { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-toggle[data-tone="amber"] input:focus-visible + .cp-toggle-track { outline-color:var(--cp-amber); }
      .cp-toggle input:disabled + .cp-toggle-track { opacity:.35; cursor:not-allowed; }
      .cp-toggle-sm { width:28px; height:16px; }
      .cp-toggle-sm .cp-toggle-track::after { top:2px; left:2px; width:12px; height:12px; }
      .cp-toggle-sm input:checked + .cp-toggle-track::after { transform:translateX(12px); }

      .cp-switch-row { display:inline-flex; align-items:center; gap:8px; color:var(--cp-text); font-size:12px; cursor:pointer; user-select:none; }
      .cp-switch-row.is-muted { color:var(--cp-muted); }

      .cp-pool-input {
        height:28px; border:1px solid var(--cp-border-strong); border-radius:7px; padding:0 8px;
        color:var(--cp-text); background:var(--cp-input-bg); font:inherit; font-size:12px; font-variant-numeric:tabular-nums;
      }
      .cp-pool-input:focus { border-color:var(--cp-accent); outline:0; box-shadow:0 0 0 2px var(--cp-accent-soft); }
      .cp-pool-input:disabled { opacity:.46; cursor:not-allowed; }

      /* Body & Status */
      .cp-account-body { min-height:240px; padding:14px 20px 20px; overflow:auto; }
      .cp-account-body:focus-visible { outline:2px solid var(--cp-accent); outline-offset:-2px; }
      .cp-account-status { margin-bottom:12px; border:1px solid var(--cp-border); border-radius:9px; padding:8px 12px; color:var(--cp-muted); background:var(--cp-surface); font-size:12px; line-height:1.45; }
      .cp-account-status[data-type="error"] { border-color:rgba(248,113,113,.4); color:var(--cp-danger); background:var(--cp-danger-soft); }
      .cp-account-status[data-type="success"] { border-color:rgba(51,156,255,.35); color:var(--cp-accent-text); background:var(--cp-accent-soft); }
      .cp-account-empty { display:grid; place-items:center; min-height:190px; color:var(--cp-muted); font-size:13px; text-align:center; }

      /* Aggregated Pool Master Card */
      .cp-pool-bar { display:grid; gap:10px; margin-bottom:14px; padding:12px 14px; border:1px solid var(--cp-border); border-radius:11px; background:var(--cp-surface); }
      .cp-pool-bar[data-enabled="true"] { border-color:rgba(51,156,255,.28); }
      .cp-pool-bar-top { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px 12px; }
      .cp-pool-bar-left { display:flex; align-items:center; gap:11px; min-width:0; flex:1 1 280px; }
      .cp-pool-bar-text { min-width:0; flex:1 1 auto; }
      .cp-pool-bar-actions { display:flex; flex-wrap:wrap; align-items:center; gap:7px; }
      .cp-pool-master { font-weight:600; font-size:13.5px; line-height:19px; }
      .cp-pool-next { margin-top:2px; color:var(--cp-muted); font-size:12px; line-height:1.4; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-pool-next strong { color:var(--cp-text); font-weight:600; }
      .cp-pool-advanced { display:grid; gap:10px; padding-top:11px; border-top:1px solid var(--cp-divider); }
      .cp-pool-adv-switches { display:grid; gap:8px; }
      .cp-pool-note { margin:0; color:var(--cp-muted); font-size:11.5px; line-height:1.5; }
      .cp-pool-models-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; color:var(--cp-muted); font-size:12px; font-weight:500; }
      .cp-model-seats { display:flex; flex-wrap:wrap; gap:5px; max-height:96px; overflow:auto; }
      .cp-model-seat { display:flex; min-width:0; max-width:220px; align-items:center; gap:6px; padding:5px 8px; border-radius:7px; border:1px solid var(--cp-border); font-size:12px; cursor:pointer; }
      .cp-model-seat span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
      .cp-model-seat:has(:checked), .cp-account-button[data-pool-model-account][data-selected="true"] { color:var(--cp-accent-text); background:var(--cp-accent-soft); border-color:var(--cp-accent); }
      .cp-pool-model .cp-pool-note { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cp-pool-models { max-height:220px; overflow:auto; border:1px solid var(--cp-border); border-radius:9px; background:var(--cp-bg); }
      .cp-pool-model { display:grid; grid-template-columns:auto minmax(0,1fr) minmax(0,1fr) auto; align-items:center; gap:8px; padding:6px 10px; border-bottom:1px solid var(--cp-divider); }
      .cp-pool-model .cp-pool-input { min-width:0; width:100%; }
      .cp-pool-model label { display:grid; gap:2px; cursor:pointer; min-width:0; }
      .cp-pool-model:last-child { border-bottom:0; }
      .cp-pool-model-id { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cp-muted); font:11px ui-monospace,SFMono-Regular,Consolas,monospace; }
      .cp-adv-chev { display:inline-flex; transition:transform .14s ease; }
      [aria-expanded="true"] .cp-adv-chev { transform:rotate(90deg); }

      /* Schedule & Group Sections */
      .cp-sched-section-head { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:4px 10px; margin:14px 2px 6px; font-size:11.5px; color:var(--cp-muted); }
      .cp-sched-section-head:first-child { margin-top:2px; }
      .cp-sched-section-title { display:inline-flex; align-items:baseline; gap:6px; font-weight:600; font-size:12.5px; color:var(--cp-text); }
      .cp-sched-section-count { font-weight:500; font-size:11.5px; color:var(--cp-muted); }
      .cp-sched-stack { display:grid; gap:0; }
      .cp-sched-slot { border:1px solid var(--cp-border); border-radius:11px; background:var(--cp-surface); overflow:hidden; transition:border-color .12s ease,box-shadow .12s ease; }
      .cp-insert { position:relative; height:10px; display:grid; align-items:center; color:var(--cp-muted); text-align:center; font-size:12px; }
      .cp-insert:only-child,[data-pool-drop-unassigned]:has(.cp-group-empty) { min-height:46px; border:1px dashed var(--cp-border-strong); border-radius:11px; }
      [data-dragging] .cp-insert::after { content:""; position:absolute; inset:4px 2px; border-radius:4px; background:var(--cp-accent-soft); }
      [data-dragging] .cp-insert[data-drag-over]::after { background:var(--cp-accent); box-shadow:0 0 0 3px var(--cp-accent-soft); }
      [data-dragging] .cp-insert:only-child::after { background:transparent; }
      .cp-insert:only-child[data-drag-over],[data-pool-drop-unassigned][data-drag-over],.cp-sched-slot[data-drag-over="true"] { border-color:var(--cp-accent); box-shadow:0 0 0 2px var(--cp-accent-soft); }
      .cp-group-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 12px; border-bottom:1px solid var(--cp-divider); background:var(--cp-surface-2); }
      .cp-group-head-left { display:flex; align-items:center; gap:7px; min-width:0; flex:1 1 auto; }
      .cp-group-head-right { display:flex; align-items:center; gap:6px; flex:0 0 auto; }
      .cp-group-title { font-size:13px; font-weight:600; color:var(--cp-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-group-hint { color:var(--cp-muted); font-size:11.5px; white-space:nowrap; }
      .cp-group-empty { padding:14px; color:var(--cp-faint); font-size:12px; text-align:center; }
      .cp-move-menu { position:fixed; z-index:10; width:min(222px,90vw); overflow:auto; overscroll-behavior:contain; padding:5px; border:1px solid var(--cp-border-strong); border-radius:11px; background:var(--cp-surface); box-shadow:0 8px 32px rgba(0,0,0,.24); }
      .cp-move-menu button { display:block; width:100%; text-align:left; font:inherit; font-size:13px; line-height:20px; color:var(--cp-text); background:transparent; border:0; padding:6px 10px; border-radius:6px; cursor:pointer; overflow-wrap:anywhere; }
      .cp-move-menu button:is(:hover,:focus-visible):enabled { background:var(--cp-accent-soft); outline:none; }
      .cp-move-menu button:disabled { color:var(--cp-accent-text); cursor:default; }
      .cp-move-menu button:disabled::after { content:" ✓"; }
      .cp-move-menu button:nth-child(2) { border-bottom:1px solid var(--cp-divider); }
      .cp-move-menu button:last-child { border-top:1px solid var(--cp-divider); }
      .cp-slot-num { display:inline-grid; place-items:center; min-width:20px; height:20px; border-radius:6px; padding:0 5px; background:var(--cp-accent-soft); color:var(--cp-accent-text); font-size:11px; font-weight:600; font-variant-numeric:tabular-nums; flex:0 0 auto; }

      /* Account List & Compact Row */
      .cp-account-list { overflow:hidden; border:1px solid var(--cp-border); border-radius:11px; background:var(--cp-surface); }
      .cp-group-list { border:0; border-radius:0; background:transparent; }
      .cp-acc-row { border-bottom:1px solid var(--cp-divider); position:relative; }
      [data-astra-result]:not(:empty) { padding:0 14px 9px; font-size:12px; line-height:18px; color:var(--cp-muted); overflow-wrap:anywhere; }
      [data-astra-result][data-warn="true"] { color:var(--cp-amber-text); }
      .cp-acc-row:last-child { border-bottom:0; }
      .cp-acc-row[data-active="true"] > .cp-acc-line { box-shadow:inset 3px 0 0 var(--cp-accent); background:rgba(51,156,255,.045); }
      .cp-acc-row[data-temporary="true"] { background:var(--cp-amber-row); box-shadow:inset 3px 0 0 var(--cp-amber); }
      .cp-acc-row[data-temporary="true"] > .cp-acc-line { box-shadow:none; background:linear-gradient(90deg,var(--cp-amber-line),transparent 65%); }
      .cp-acc-row[data-temporary="true"] > .cp-acc-line:hover { background:linear-gradient(90deg,rgba(245,158,11,.22),rgba(245,158,11,.05) 65%); }
      .cp-acc-line { display:grid; grid-template-columns:auto minmax(0,1fr) 232px auto; align-items:center; gap:12px; padding:10px 12px; cursor:pointer; transition:background-color .1s ease; }
      .cp-acc-line:hover { background:var(--cp-surface-hover); }
      .cp-acc-line:focus-visible { outline:2px solid var(--cp-accent); outline-offset:-2px; }
      .cp-acc-row[data-in-group="true"] > .cp-acc-line { padding-left:20px; }
      .cp-acc-lead { display:flex; align-items:center; gap:5px; flex:0 0 auto; }
      .cp-acc-chev { display:inline-grid; place-items:center; width:18px; height:18px; color:var(--cp-muted); transition:transform .14s ease,color .14s ease; }
      .cp-acc-row[data-open="true"] .cp-acc-chev { transform:rotate(90deg); color:var(--cp-text); }

      .cp-account-main { min-width:0; }
      .cp-account-name-line { display:flex; flex-wrap:wrap; align-items:center; gap:5px; min-width:0; }
      .cp-account-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13.5px; line-height:20px; font-weight:600; }
      .cp-account-inline-real { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cp-muted); font-size:12px; font-weight:400; }
      .cp-account-pencil { display:inline-grid; flex:0 0 auto; place-items:center; width:22px; height:22px; border:0; border-radius:6px; padding:0; color:var(--cp-muted); background:transparent; cursor:pointer; opacity:.45; transition:opacity .12s ease,background-color .12s ease,color .12s ease; }
      .cp-account-row:hover .cp-account-pencil,.cp-acc-line:hover .cp-account-pencil,.cp-group-head:hover .cp-account-pencil,.cp-account-pencil:hover,.cp-account-pencil:focus-visible { opacity:1; }
      .cp-account-pencil:hover { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-account-rename { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
      .cp-account-rename-input { min-width:0; width:min(210px,42vw); height:28px; border:1px solid var(--cp-accent); border-radius:7px; padding:0 8px; color:var(--cp-text); background:var(--cp-input-bg); font:inherit; font-size:12.5px; outline:0; }
      .cp-account-rename-actions { display:flex; gap:5px; }
      .cp-account-meta { display:flex; flex-wrap:wrap; align-items:center; gap:2px 6px; margin-top:2px; color:var(--cp-muted); font-size:11.5px; line-height:16px; }
      .cp-account-meta span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-meta-sep { color:var(--cp-faint); user-select:none; }

      /* Single-Source Quota Chips (Always Visible, Single-Line Reset Time) */
      .cp-acc-meters { min-width:0; font-variant-numeric:tabular-nums; }
      .cp-acc-quota-summary { display:grid; grid-template-columns:1fr 1fr; gap:7px; }
      .cp-quota-chip { display:grid; gap:3px; padding:5px 8px; border:1px solid var(--cp-divider); border-radius:7px; background:var(--cp-surface-2); min-width:0; }
      .cp-quota-chip-top { display:flex; align-items:baseline; justify-content:space-between; gap:4px; font-size:11px; line-height:1.15; }
      .cp-quota-chip-label { color:var(--cp-muted); }
      .cp-quota-chip-val { color:var(--cp-text); font-weight:600; }
      .cp-quota-chip[data-tone="warn"] .cp-quota-chip-val { color:var(--cp-amber-text); }
      .cp-quota-chip[data-tone="danger"] .cp-quota-chip-val { color:var(--cp-danger); }
      .cp-quota-chip[data-tone="muted"] .cp-quota-chip-val { color:var(--cp-faint); }
      .cp-quota-chip-bar { height:3px; border-radius:999px; background:var(--cp-track); overflow:hidden; }
      .cp-quota-chip-fill { display:block; height:100%; border-radius:inherit; background:var(--cp-bar-normal); }
      .cp-quota-chip[data-tone="warn"] .cp-quota-chip-fill { background:var(--cp-amber); }
      .cp-quota-chip[data-tone="danger"] .cp-quota-chip-fill { background:var(--cp-danger); }
      .cp-quota-chip-reset { color:var(--cp-muted); font-size:10px; line-height:1.15; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cp-acc-meter-status { font-size:11.5px; color:var(--cp-muted); text-align:right; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }

      /* Row Actions */
      .cp-acc-actions { display:flex; align-items:center; gap:5px; flex:0 0 auto; }
      .cp-account-state { display:inline-flex; align-items:center; justify-content:center; width:68px; height:28px; border-radius:7px; background:var(--cp-accent-soft); color:var(--cp-accent-text); font-size:11.5px; font-weight:600; white-space:nowrap; }
      .cp-acc-actions [data-cp-switch] { width:68px; padding:0; }

      /* Temporary Ghost Placeholder */
      .cp-temp-ghost {
        display:flex; align-items:center; gap:8px; min-height:42px; margin:6px 0; padding:7px 12px;
        border:1.5px dashed var(--cp-amber-border); border-radius:9px;
        color:var(--cp-amber-text);
        background:repeating-linear-gradient(135deg,var(--cp-amber-soft) 0 8px,transparent 8px 16px);
        pointer-events:none;
      }
      .cp-group-list .cp-temp-ghost,.cp-account-list .cp-temp-ghost { margin:6px 10px 8px; }
      .cp-temp-ghost-mark { width:20px; height:20px; border:1px solid var(--cp-amber-border); border-radius:6px; display:grid; place-items:center; flex:0 0 auto; color:var(--cp-amber-text); }
      .cp-temp-ghost-name { color:var(--cp-amber-text-strong); font-size:12.5px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-temp-ghost-note { color:var(--cp-amber-text); opacity:.86; font-size:11px; margin-left:auto; white-space:nowrap; }

      /* Expanded Two-Column Detail */
      .cp-acc-detail { padding:12px 14px 14px; background:var(--cp-detail-bg); border-top:1px solid var(--cp-divider); animation:cp-detail-in .14s ease-out; }
      .cp-acc-row[data-temporary="true"] .cp-acc-detail { background:rgba(245,158,11,.045); }
      .cp-acc-detail-grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:16px; }
      .cp-detail-card { display:grid; gap:10px; align-content:start; min-width:0; }
      .cp-detail-card + .cp-detail-card { border-left:1px solid var(--cp-divider); padding-left:16px; }
      .cp-detail-card-title-row { display:flex; align-items:center; justify-content:space-between; gap:10px; min-height:22px; }
      .cp-detail-card-title { margin:0; font-size:12.5px; font-weight:600; color:var(--cp-text); }
      .cp-detail-card-meta { color:var(--cp-muted); font-size:11px; }
      .cp-detail-block { display:grid; gap:7px; }
      .cp-detail-block + .cp-detail-block { padding-top:9px; border-top:1px solid var(--cp-divider); }

      /* Reserve & Temporary Inputs */
      .cp-pool-reserve { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
      .cp-field-inline { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 8px; border:1px solid var(--cp-divider); border-radius:8px; background:var(--cp-surface); color:var(--cp-muted); font-size:11.5px; }
      .cp-field-inline span { white-space:nowrap; }
      .cp-field-input-wrap { display:inline-flex; align-items:center; gap:4px; }
      .cp-field-inline input { width:58px; height:24px; padding:0 6px; text-align:right; font-size:12px; }
      .cp-field-unit { color:var(--cp-faint); font-size:11px; }

      .cp-pool-badge { display:inline-flex; align-items:center; border-radius:6px; padding:1px 6px; font-size:10.5px; line-height:16px; font-weight:600; color:var(--cp-muted); background:var(--cp-surface-2); flex:0 0 auto; }
      .cp-pool-badge[data-kind="temporary"] { color:var(--cp-amber-text); background:var(--cp-amber-soft); border:1px solid var(--cp-amber-border); }
      .cp-pool-routing { color:var(--cp-muted); }
      .cp-pool-health-list { display:grid; gap:4px; }
      .cp-pool-health { font-size:11px; line-height:1.45; color:var(--cp-muted); }
      .cp-pool-health[data-kind="temporary"] { color:var(--cp-amber-text); }
      .cp-pool-health[data-kind="temporary_completed"] { color:var(--cp-amber-text); }
      .cp-pool-health[data-kind="error"] { color:var(--cp-danger); }

      .cp-pool-temp-box { display:grid; gap:8px; font-size:12px; line-height:1.45; }
      .cp-temp-banner { padding:7px 9px; border:1px solid var(--cp-amber-border); border-radius:8px; background:var(--cp-amber-soft); color:var(--cp-amber-text-strong); font-size:11.5px; line-height:1.45; }
      .cp-pool-cond-grid { display:grid; grid-template-columns:1fr 1fr; gap:7px; }
      .cp-pool-time-row { display:flex; flex-wrap:wrap; align-items:center; gap:7px; }
      .cp-pool-time-row .cp-field-inline { flex:1 1 130px; }
      .cp-pool-presets { display:inline-flex; flex-wrap:wrap; align-items:center; gap:6px; }
      .cp-pool-time-section { display:grid; gap:6px; padding-top:2px; }
      .cp-pool-time-section-head { display:flex; align-items:center; justify-content:space-between; gap:8px; color:var(--cp-muted); font-size:11.5px; }
      .cp-pool-time-ranges { display:grid; gap:6px; }
      .cp-pool-time-range { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
      .cp-pool-time-input { width:106px; height:28px; padding:0 7px; }
      .cp-pool-auto-join { padding-top:2px; }
      .cp-pool-preset { height:28px; border:1px solid var(--cp-border-strong); border-radius:7px; padding:0 10px; background:var(--cp-button); color:var(--cp-muted); font:inherit; font-size:11.5px; font-weight:500; cursor:pointer; transition:background-color .12s ease,border-color .12s ease,color .12s ease; }
      .cp-pool-preset:hover:not(:disabled) { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-pool-preset[data-active="true"] { border-color:var(--cp-amber); background:var(--cp-amber-soft); color:var(--cp-amber-text-strong); }
      .cp-pool-preset:disabled { opacity:.45; cursor:not-allowed; }
      .cp-pool-temp-hint { color:var(--cp-amber-text); font-size:11.5px; line-height:1.45; }

      /* Footer */
      .cp-account-footer { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:12px 20px; border-top:1px solid var(--cp-divider); background:var(--cp-bg); flex:0 0 auto; }
      .cp-account-footer[hidden] { display:none!important; }
      .cp-account-footer-hint { color:var(--cp-muted); font-size:12px; }
      .cp-account-footer-actions { display:flex; align-items:center; gap:8px; }
      .cp-confirm-prompt { color:var(--cp-text); font-size:12px; }

      /* Legacy (Signed-Out / Non-Pool) Account Row */
      .cp-account-list-actions,.cp-account-row-actions { display:flex; justify-content:flex-end; align-items:center; gap:8px; }
      .cp-account-list-actions { margin-top:12px; }
      .cp-account-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px 14px; align-items:start; border:0; border-bottom:1px solid var(--cp-divider); padding:13px 15px; background:transparent; }
      .cp-account-row:last-child { border-bottom:0; }
      .cp-account-row[data-active="true"] { background:rgba(51,156,255,.055); box-shadow:inset 3px 0 0 var(--cp-accent); }
      .cp-account-badge { border-radius:6px; padding:1px 6px; color:var(--cp-accent-text); background:var(--cp-accent-soft); font-size:10.5px; line-height:17px; font-weight:600; }
      .cp-account-usage { display:grid; gap:7px; }
      .cp-usage-window { display:grid; grid-template-columns:auto minmax(25px,1fr) auto; align-items:center; gap:8px; color:var(--cp-text); font-size:11.5px; }
      .cp-usage-track { height:4px; overflow:hidden; border-radius:999px; background:var(--cp-track); }
      .cp-usage-fill { display:block; height:100%; border-radius:inherit; background:var(--cp-accent); }
      .cp-usage-reset { color:var(--cp-muted); white-space:nowrap; }
      .cp-usage-loading { color:var(--cp-muted); font-size:11.5px; }

      /* Credits & Reset Cards */
      .cp-account-extras { display:flex; flex-wrap:wrap; align-items:center; gap:6px 12px; color:var(--cp-muted); font-size:12px; font-variant-numeric:tabular-nums; }
      .cp-account-extras strong { color:var(--cp-text); font-weight:600; }
      .cp-reset-toggle { display:inline-flex; align-items:center; gap:4px; height:24px; padding:0 8px; border:1px solid var(--cp-border); border-radius:6px; background:var(--cp-button); color:var(--cp-accent-text); font:inherit; font-size:11.5px; font-weight:500; cursor:pointer; transition:background-color .12s ease,border-color .12s ease; }
      .cp-reset-toggle:hover:not(:disabled) { background:var(--cp-surface-hover); border-color:var(--cp-border-strong); }
      .cp-reset-toggle:disabled { color:var(--cp-muted); cursor:default; }
      .cp-reset-panel { display:grid; gap:8px; margin-top:2px; padding:9px 10px; border:1px solid var(--cp-border); border-radius:9px; background:var(--cp-surface); }
      .cp-reset-card { display:grid; gap:7px; padding-bottom:8px; border-bottom:1px solid var(--cp-divider); }
      .cp-reset-card:last-of-type { padding-bottom:0; border-bottom:0; }
      .cp-reset-item { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:10px; font-size:12px; }
      .cp-reset-item small { display:block; color:var(--cp-muted); font-size:11px; margin-top:2px; }
      .cp-reset-actions { display:flex; align-items:center; gap:6px; }
      .cp-reset-auto { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; font-size:11.5px; color:var(--cp-muted); }
      .cp-reset-check { display:inline-flex; align-items:center; gap:6px; cursor:pointer; user-select:none; color:var(--cp-text); font-size:11.5px; }
      .cp-reset-auto-meta { color:var(--cp-accent-text); font-size:11px; line-height:1.45; }
      .cp-reset-auto-badge { color:var(--cp-accent-text); font-size:11px; font-weight:500; }
      .cp-reset-note { color:var(--cp-muted); font-size:11px; line-height:1.5; }
      .cp-reset-note[data-type="error"] { color:var(--cp-danger); }
      .cp-reset-note[data-type="success"] { color:var(--cp-accent-text); }

      /* Bottom-Left Native Usage Popover Enhancement */
      [${POPOVER_ROOT_ATTR}][data-cp-usage-tab="all"] { min-width:332px!important; width:348px!important; max-width:calc(100vw - 24px)!important; }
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
      .cp-pop-all { color:inherit; font-family:inherit; font-variant-numeric:tabular-nums; }
      .cp-pop-summary { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:0 8px 6px; font-size:11px; opacity:.58; }
      .cp-pop-divider { height:1px; margin:0 6px; background:rgba(255,255,255,.08); }
      .cp-pop-cols { display:grid; grid-template-columns:minmax(0,1fr) 74px 78px; gap:8px; padding:7px 8px 4px; font-size:11px; opacity:.52; }
      .cp-pop-cols > :first-child { padding-left:12px; }
      .cp-pop-cols > :not(:first-child) { text-align:right; }
      .cp-pop-list { max-height:280px; overflow-y:auto; padding:2px 2px 4px; scrollbar-width:thin; }
      .cp-pop-row { display:grid; grid-template-columns:minmax(0,1fr) 74px 78px; align-items:center; gap:8px; padding:6px 6px; border-radius:7px; cursor:default; transition:background-color .1s ease; }
      .cp-pop-row:hover { background:rgba(255,255,255,.06); }
      .cp-pop-name-cell { display:flex; align-items:center; gap:6px; min-width:0; }
      .cp-pop-tasks { flex:none; color:#d97706; font-size:10px; white-space:nowrap; }
      @media (prefers-color-scheme:dark) { .cp-pop-tasks { color:#fbbf24; } }
      .cp-pop-dot { width:6px; height:6px; border-radius:999px; flex:0 0 auto; background:transparent; }
      .cp-pop-dot[data-active="true"] { background:#339cff; }
      .cp-pop-dot[data-in-use="true"] { background:#f59e0b; }
      .cp-pop-dot[data-active="true"][data-in-use="true"] { background:linear-gradient(135deg,#339cff 0 50%,#f59e0b 50% 100%); }
      .cp-pop-legend { display:flex; align-items:center; gap:10px; padding:2px 8px 5px; font-size:10px; opacity:.58; }
      .cp-pop-legend-item { display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
      .cp-pop-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12.5px; line-height:17px; }
      .cp-pop-row[data-active="true"] .cp-pop-name { font-weight:600; }
      .cp-pop-metric { display:grid; gap:3px; }
      .cp-pop-pct { text-align:right; font-size:11.5px; line-height:1; font-weight:600; }
      .cp-pop-reset { text-align:right; color:rgba(255,255,255,.56); font-size:10px; line-height:1.1; white-space:nowrap; }
      .cp-pop-pct[data-tone="warn"] { color:#eab308; }
      .cp-pop-pct[data-tone="danger"] { color:#f87171; }
      .cp-pop-pct[data-tone="muted"] { opacity:.48; font-weight:400; }
      .cp-pop-bar { height:2.5px; border-radius:999px; overflow:hidden; background:rgba(255,255,255,.11); }
      .cp-pop-bar-fill { display:block; height:100%; border-radius:inherit; background:rgba(255,255,255,.72); }
      .cp-pop-bar-fill[data-tone="warn"] { background:#eab308; }
      .cp-pop-bar-fill[data-tone="danger"] { background:#f87171; }
      .cp-pop-detail { padding:5px 8px 6px; font-size:11px; line-height:15px; opacity:.6; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cp-pop-empty { padding:16px 8px; text-align:center; font-size:12px; opacity:.62; }
      .cp-pop-footer { display:flex; align-items:center; justify-content:space-between; gap:4px; padding:4px 2px 2px; }
      .cp-pop-footer-btn { border:0; border-radius:7px; padding:6px 8px; background:transparent; color:inherit; font:inherit; font-size:12.5px; cursor:pointer; transition:background-color .1s ease,opacity .1s ease; }
      .cp-pop-footer-btn:hover { background:rgba(255,255,255,.06); }
      .cp-pop-footer-btn[data-secondary="true"] { font-size:12px; opacity:.66; }
      .cp-pop-footer-btn[data-secondary="true"]:hover { opacity:1; }

      /* Import View */
      .cp-import { display:grid; gap:12px; }
      .cp-import-heading { display:grid; gap:3px; }
      .cp-import-title { margin:0; font-size:14px; font-weight:600; }
      .cp-import-description { margin:0; color:var(--cp-muted); font-size:12px; }
      .cp-import-label { display:grid; gap:7px; color:var(--cp-text); font-size:12px; }
      .cp-import-textarea { width:100%; min-height:290px; resize:vertical; border:1px solid var(--cp-border-strong); border-radius:9px; padding:11px; color:var(--cp-text); background:var(--cp-input-bg); font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace; }
      .cp-import-textarea:focus { border-color:var(--cp-accent); outline:0; box-shadow:0 0 0 2px var(--cp-accent-soft); }
      .cp-import-batch { display:grid; gap:8px; }
      .cp-import-batch-head { display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:12px; color:var(--cp-muted); }
      .cp-import-batch-clear { border:0; padding:0; background:transparent; color:var(--cp-accent-text); font:inherit; cursor:pointer; }
      .cp-import-batch-clear:hover:not(:disabled) { text-decoration:underline; }
      .cp-import-batch-list { max-height:290px; overflow:auto; border:1px solid var(--cp-border); border-radius:9px; background:var(--cp-surface); }
      .cp-import-batch-row { display:grid; grid-template-columns:minmax(0,1fr) auto auto; align-items:center; gap:10px; padding:9px 12px; border-bottom:1px solid var(--cp-divider); font-size:12px; }
      .cp-import-batch-row:last-child { border-bottom:0; }
      .cp-import-batch-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cp-text); font-weight:500; }
      .cp-import-batch-status { color:var(--cp-muted); font-size:11px; white-space:nowrap; }
      .cp-import-batch-status[data-state="error"] { color:var(--cp-danger); }
      .cp-import-batch-status[data-state="ok"] { color:var(--cp-accent-text); }
      .cp-import-batch-remove { display:grid; place-items:center; width:22px; height:22px; border:0; border-radius:6px; padding:0; background:transparent; color:var(--cp-muted); cursor:pointer; font-size:14px; line-height:1; }
      .cp-import-batch-remove:hover:not(:disabled) { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-import-batch-remove:disabled { opacity:.4; cursor:default; }
      .cp-import-actions { display:flex; justify-content:space-between; gap:10px; }
      .cp-import-submit-actions { display:flex; gap:10px; }
      .cp-file-input { display:none!important; }

      /* Focus & Motion */
      .cp-account-close:focus-visible,.cp-account-button:focus-visible,.cp-icon-btn:focus-visible,.cp-pool-preset:focus-visible,.cp-reset-toggle:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      @keyframes cp-spin { to { transform:rotate(360deg); } }
      @keyframes cp-detail-in { from { opacity:.35; transform:translateY(-2px); } to { opacity:1; transform:none; } }
      @media (prefers-reduced-motion:reduce) { .cp-acc-detail,.cp-icon-btn,.cp-acc-line,.cp-toggle-track,.cp-toggle-track::after,.cp-acc-chev,.cp-adv-chev { animation:none!important; transition:none!important; } }

      /* Light Theme */
      html.light .cp-account-dialog,html[data-theme="light"] .cp-account-dialog {
        --cp-bg:#ffffff; --cp-surface:#f7f7f9; --cp-surface-2:#eff0f3; --cp-surface-hover:#e7e8ec;
        --cp-detail-bg:#f3f4f7; --cp-input-bg:#ffffff;
        --cp-border:rgba(0,0,0,.09); --cp-border-strong:rgba(0,0,0,.15); --cp-divider:rgba(0,0,0,.07);
        --cp-text:#18181b; --cp-muted:#5f606a; --cp-faint:#8e8f99; --cp-button:#ffffff;
        --cp-accent:#2589e8; --cp-accent-hover:#1d74c9; --cp-accent-soft:rgba(37,137,232,.11); --cp-accent-text:#0b6bcb;
        --cp-amber:#d97706; --cp-amber-soft:rgba(217,119,6,.11); --cp-amber-row:rgba(245,158,11,.08); --cp-amber-line:rgba(245,158,11,.13); --cp-amber-border:rgba(217,119,6,.46); --cp-amber-text:#b45309; --cp-amber-text-strong:#92400e;
        --cp-danger:#dc2626; --cp-danger-soft:rgba(220,38,38,.09); --cp-danger-solid:#dc2626; --cp-danger-solid-hover:#b91c1c;
        --cp-ok:#16a34a; --cp-track:rgba(0,0,0,.09); --cp-bar-normal:rgba(24,24,27,.72);
        color-scheme:light; box-shadow:0 24px 64px rgba(0,0,0,.18);
      }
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
      html.light .cp-pop-reset,html[data-theme="light"] .cp-pop-reset { color:rgba(0,0,0,.52); }
      html.light .cp-pop-bar-fill[data-tone="warn"],html[data-theme="light"] .cp-pop-bar-fill[data-tone="warn"] { background:#ca8a04; }
      html.light .cp-pop-bar-fill[data-tone="danger"],html[data-theme="light"] .cp-pop-bar-fill[data-tone="danger"] { background:#dc2626; }

      /* Responsive */
      @media (max-width:820px) {
        .cp-acc-line { grid-template-columns:auto minmax(0,1fr) auto; gap:8px 10px; }
        .cp-acc-meters { grid-column:2/-1; }
        .cp-acc-detail-grid { grid-template-columns:minmax(0,1fr); gap:12px; }
        .cp-detail-card + .cp-detail-card { border-left:0; padding-left:0; border-top:1px solid var(--cp-divider); padding-top:12px; }
      }
      @media (max-width:600px) {
        .cp-account-overlay { padding:8px; }
        .cp-account-header { flex-wrap:wrap; }
        .cp-account-header-main { min-width:145px; }
        .cp-account-dialog { max-height:calc(100vh - 16px); }
        .cp-account-row { grid-template-columns:1fr; }
        .cp-acc-actions { grid-column:1/-1; justify-content:flex-end; flex-wrap:wrap; }
        .cp-group-hint,.cp-sched-section-head > span + span { display:none; }
        .cp-account-body { padding:12px; }
        .cp-account-footer,.cp-account-list-actions,.cp-account-row-actions,.cp-import-actions,.cp-import-submit-actions { flex-direction:column; align-items:stretch; }
        .cp-pool-cond-grid,.cp-pool-reserve { grid-template-columns:1fr; }
        .cp-usage-window { grid-template-columns:auto 1fr; }
        .cp-usage-reset { grid-column:1/-1; }
        .cp-import-textarea { min-height:230px; }
        .cp-account-rename-input { width:100%; }
        .cp-pool-model { grid-template-columns:auto minmax(0,1fr) auto; }
        .cp-pool-model input.cp-pool-input { grid-row:2; grid-column:2/-1; }
      }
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
    if (state.popoverPresenceTimer != null) {
      window.clearInterval(state.popoverPresenceTimer);
      state.popoverPresenceTimer = null;
    }
    state.popoverPresenceBusy = null;
    state.popoverLoading = false;
    state.popoverHoverId = "";
    // Keep the quota cache but never paint a previous opening's activity.
    state.popoverAccounts = [];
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
    state.popover = { root, container, trigger, manageItem, head, allPanel, idlePolls: new Map() };
    state.popoverHoverId = "";
    state.popoverError = "";
    void loadPopoverAccounts({ force: false });
    state.popoverPresenceTimer = window.setInterval(() => {
      void refreshPopoverPresence();
    }, 1500);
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
    syncAstraChecks();
    if (dialog) dialog.dataset.wide = String(hasPool);
    if (subtitle) {
      subtitle.textContent = state.signedOut
        ? "当前未登录：选择已保存账户，或导入 auth.json 后切换"
        : state.view === "import"
          ? "粘贴 auth.json 或一次选取多个文件批量导入"
          : hasPool
            ? "拖动调整聚合顺位，拖入小组自动分配，拖到「未参与」暂停使用"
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
        if (state.confirmWebLogin && !state.webLoginStarting) {
          footer.innerHTML = `<span class="cp-confirm-prompt">将保存当前账户并重启 Codex 进入官方登录页，是否继续？</span><div class="cp-account-footer-actions"><button type="button" class="cp-account-button" data-cp-web-login-cancel ${busy ? "disabled" : ""}>取消</button><button type="button" class="cp-account-button" data-primary="true" data-cp-web-login-confirm ${busy ? "disabled" : ""}>确认重启登录</button></div>`;
          footer.querySelector("[data-cp-web-login-cancel]")?.addEventListener("click", () => { state.confirmWebLogin = false; syncModalHeader(); });
          footer.querySelector("[data-cp-web-login-confirm]")?.addEventListener("click", () => void executeWebLogin());
        } else {
          footer.innerHTML = `<span class="cp-account-footer-hint" data-cp-footer-hint>参与聚合 ${joined} / 共 ${state.accounts.length} 个账户</span><div class="cp-account-footer-actions"><button type="button" class="cp-account-button" data-cp-add ${busy ? "disabled" : ""}>导入 auth.json</button><button type="button" class="cp-account-button" data-primary="true" data-cp-web-login ${busy ? "disabled" : ""}>${state.webLoginStarting ? "正在重启…" : "网页登录新账户"}</button></div>`;
          footer.querySelector("[data-cp-add]")?.addEventListener("click", () => switchView("import"));
          footer.querySelector("[data-cp-web-login]")?.addEventListener("click", () => requestWebLogin());
        }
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

  function renderPopoverHead(popover, tab, accounts, pending) {
    const key = tab + "/" + accounts.length;
    if (popover.headKey === key) {
      const refresh = popover.head.querySelector("[data-cp-pop-refresh]");
      if (refresh && refresh.disabled !== pending) {
        refresh.disabled = pending;
        refresh.dataset.spinning = String(pending);
      }
      return;
    }
    popover.headKey = key;
    popover.root.setAttribute("data-cp-usage-tab", tab);
    popover.container.setAttribute("data-cp-usage-tab", tab);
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
  }

  function popoverRowTitle(account, entry, nowMs) {
    const flags = account.active ? ["当前登录"] : [];
    if (account.activeTasks) flags.push(`任务 ×${account.activeTasks}`);
    return [...flags, popoverDetailText(account, entry, nowMs)].join(" · ");
  }

  function activitySummary() {
    const tasks = state.popoverAccounts.filter(a => a.activeTasks > 0)
      .map(a => accountDisplay(a).displayName + " ×" + a.activeTasks);
    return tasks.length ? "任务中 · " + tasks.join("、") : "悬停账号查看真名与完整详情";
  }

  function renderUsagePopover() {
    const popover = state.popover;
    if (!popover?.root?.isConnected) return;
    const tab = readSavedPopoverTab();
    const accounts = state.popoverAccounts;
    const pending = state.popoverLoading || accounts.some((a) => state.usage.get(String(a?.recordId || ""))?.status === "loading");
    renderPopoverHead(popover, tab, accounts, pending);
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
    const pendingCount = accounts.filter((account) => state.usage.get(String(account?.recordId || ""))?.status === "loading").length;
    const summaryRight = accounts.length
      ? (readyCount ? `${available}/${accounts.length} 可用${pendingCount ? ` · ${pendingCount} 个读取中` : ""}` : (pending ? `读取中 ${pendingCount || accounts.length}/${accounts.length}` : `${accounts.length} 个账户`))
      : "";
    const renderMetric = (win, loading, errored, metric) => {
      const rem = win?.remaining;
      const tone = quotaTone(rem);
      const label = rem != null ? `${rem.toFixed(0)}%` : (loading ? "读取中" : errored ? "失败" : "—");
      const width = rem != null ? rem : 0;
      const reset = win?.resetAt ? core.formatUtc8Reset(win.resetAt, nowMs, { compact: true }) : "—";
      if (metric) {
        const pct = metric.querySelector(".cp-pop-pct");
        const time = metric.querySelector(".cp-pop-reset");
        const bar = metric.querySelector(".cp-pop-bar-fill");
        if (pct.textContent !== label) pct.textContent = label;
        if (time.textContent !== reset) time.textContent = reset;
        if (pct.dataset.tone !== tone) pct.dataset.tone = bar.dataset.tone = tone;
        if (bar.style.width !== width + "%") bar.style.width = width + "%";
        return "";
      }
      return `<div class="cp-pop-metric"><div class="cp-pop-pct" data-tone="${tone}">${escapeHtml(label)}</div><div class="cp-pop-reset">${escapeHtml(reset)}</div><div class="cp-pop-bar"><span class="cp-pop-bar-fill" data-tone="${tone}" style="width:${width}%"></span></div></div>`;
    };
    // Preserve the scrolling element, focus and hover while quota replies arrive.
    const layout = JSON.stringify([!!popover.manageItem, accounts.map(a => [a.recordId, a.active, accountDisplay(a).displayName])]);
    const reuse = accounts.length > 0 && popover.layout === layout;
    const rowsMarkup = accounts.length
      ? accounts.map((account) => {
        const id = String(account?.recordId || "");
        const active = account?.active === true;
        const inUse = account.activeTasks > 0;
        const { displayName } = accountDisplay(account);
        const entry = state.usage.get(id);
        const loading = !entry || (entry.status === "loading" && !entry.usage);
        const errored = entry?.status === "error" && !entry?.usage;
        const pair = entry?.usage ? accountWindowPair(entry.usage) : { short: null, long: null };
        const rowTip = popoverRowTitle(account, entry, nowMs);
        const row = reuse && popover.rows.get(id);
        if (row) {
          if (row.title !== rowTip) row.title = rowTip;
          setPopoverMarker(row, account.activeTasks);
          const metrics = row.querySelectorAll(".cp-pop-metric");
          renderMetric(pair.short, loading, errored, metrics[0]);
          renderMetric(pair.long, loading, errored, metrics[1]);
          return "";
        }
        return `<div class="cp-pop-row" data-cp-pop-row="${escapeHtml(id)}" data-active="${active}" data-in-use="${inUse}" title="${escapeHtml(rowTip)}"><div class="cp-pop-name-cell"><span class="cp-pop-dot" data-active="${active}" data-in-use="${inUse}"></span><span class="cp-pop-name">${escapeHtml(displayName)}</span></div>${renderMetric(pair.short, loading, errored)}${renderMetric(pair.long, loading, errored)}</div>`;
      }).join("")
      : `<div class="cp-pop-empty">${escapeHtml(state.popoverLoading ? "正在读取本地账户…" : (state.popoverError || "暂无已保存账户"))}</div>`;
    const hovered = state.popoverHoverId
      ? accounts.find((a) => String(a?.recordId || "") === state.popoverHoverId)
      : null;
    const defaultDetail = accounts.length ? activitySummary() : "";
    const detailText = hovered ? popoverDetailText(hovered, state.usage.get(String(hovered.recordId || "")), nowMs) : defaultDetail;
    if (reuse) {
      const [left, right] = popover.allPanel.querySelectorAll(".cp-pop-summary span");
      const detail = popover.allPanel.querySelector("[data-cp-pop-detail]");
      if (left.textContent !== summaryLeft) left.textContent = summaryLeft;
      if (right.textContent !== summaryRight) right.textContent = summaryRight;
      if (detail && detail.textContent !== detailText) detail.textContent = detailText;
      return;
    }
    popover.layout = layout;
    popover.rows = new Map();
    const manageBtn = popover.manageItem
      ? '<button type="button" class="cp-pop-footer-btn" data-secondary="true" data-cp-pop-manage-usage>管理用量</button>'
      : "";
    const legend = accounts.length ? '<div class="cp-pop-legend"><span class="cp-pop-legend-item"><span class="cp-pop-dot" data-active="true"></span>当前登录</span><span class="cp-pop-legend-item"><span class="cp-pop-dot" data-in-use="true"></span>任务进行中</span></div>' : "";
    popover.allPanel.innerHTML = `<div class="cp-pop-summary"><span>${escapeHtml(summaryLeft)}</span><span>${escapeHtml(summaryRight)}</span></div><div class="cp-pop-divider"></div>${accounts.length ? '<div class="cp-pop-cols"><span>账户</span><span>5 小时</span><span>每周</span></div>' : ""}${legend}<div class="cp-pop-list">${rowsMarkup}</div>${detailText ? `<div class="cp-pop-detail" data-cp-pop-detail>${escapeHtml(detailText)}</div>` : ""}<div class="cp-pop-divider"></div><div class="cp-pop-footer"><button type="button" class="cp-pop-footer-btn" data-cp-pop-open-accounts>管理账户</button>${manageBtn}</div>`;
    const detailEl = popover.allPanel.querySelector("[data-cp-pop-detail]");
    popover.allPanel.querySelectorAll("[data-cp-pop-row]").forEach((row) => {
      popover.rows.set(row.dataset.cpPopRow, row);
      const account = accounts.find(a => a.recordId === row.dataset.cpPopRow);
      if (account?.activeTasks) setPopoverTasks(row, account.activeTasks);
      row.addEventListener("mouseenter", () => {
        const id = row.dataset.cpPopRow;
        state.popoverHoverId = id;
        const acc = state.popoverAccounts.find((a) => String(a?.recordId || "") === id);
        if (detailEl && acc) detailEl.textContent = popoverDetailText(acc, state.usage.get(id), Date.now());
      });
    });
    popover.allPanel.querySelector(".cp-pop-list")?.addEventListener("mouseleave", () => {
      state.popoverHoverId = "";
      if (detailEl) detailEl.textContent = activitySummary();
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

  function setPopoverTasks(row, count) {
    let badge = row.querySelector(".cp-pop-tasks");
    if (!count) { badge?.remove(); return; }
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "cp-pop-tasks";
      badge.title = "包含正在请求的任务和执行工具中的池对话，任务数不代表实时扣量";
      row.querySelector(".cp-pop-name-cell").appendChild(badge);
    }
    const text = "任务 ×" + count;
    if (badge.textContent !== text) badge.textContent = text;
  }

  function setPopoverMarker(row, tasks) {
    const inUse = tasks > 0;
    const dot = row.querySelector(".cp-pop-dot");
    if (row.dataset.inUse !== String(inUse)) {
      row.dataset.inUse = String(inUse);
      dot.dataset.inUse = String(inUse);
    }
    setPopoverTasks(row, tasks);
  }

  // Tool calls often leave short gaps between streams. Require several
  // successful idle observations, scoped to this popover and this account.
  function stablePopoverActivity(id, count, previous) {
    const idle = state.popover.idlePolls;
    if (!count && previous) {
      const misses = (idle.get(id) || 0) + 1;
      if (misses < POPOVER_IDLE_POLLS) {
        idle.set(id, misses);
        return previous;
      }
    }
    idle.delete(id);
    return count;
  }

  function taskCount(value, busy) {
    return Number.isSafeInteger(value) && value > 0 ? value : busy ? 1 : 0;
  }

  // Only while the popover is open. Never load turns, messages or attachments.
  // Keep this independent of the fast broker poll, including on slow clients.
  async function refreshPopoverTasks(popover) {
    const client = window.__codexPlusModelRouting?.requestClient?.("local");
    if (!client?.sendRequest || popover.taskPending || Date.now() < popover.nextTaskRead) return;
    popover.taskPending = true;
    popover.nextTaskRead = Date.now() + 6000;
    try {
      const list = await client.sendRequest("thread/list", {
        limit: 50, sortKey: "updated_at", archived: false, modelProviders: [], useStateDbOnly: true,
      }, { priority: "background", timeoutMs: 4000 });
      if (state.popover !== popover || !Array.isArray(list?.data)) return;
      popover.activeThreads = list.data.filter(t => t?.status?.type === "active"
        && typeof t.id === "string" && t.model?.startsWith?.("cp-pool-")).map(t => t.id);
      popover.tasksUntil = Date.now() + 12000;
      void refreshPopoverPresence();
    } catch {
      // Older clients can still show in-flight tasks.
    } finally {
      popover.taskPending = false;
    }
  }

  async function refreshPopoverPresence() {
    const generation = state.popoverGeneration;
    if (!popoverIsCurrent(generation) || state.popoverPresenceBusy != null || state.popoverLoading) return;
    state.popoverPresenceBusy = generation;
    try {
      // The full account list also snapshots credentials. Poll only in-memory activity.
      const popover = state.popover;
      void refreshPopoverTasks(popover);
      const activeThreads = Date.now() < popover.tasksUntil ? popover.activeThreads : [];
      const result = await invoke("/accounts/activity", { activeThreads });
      if (!popoverIsCurrent(generation) || !Array.isArray(result?.recordIds)) return;
      const busy = new Set(result.recordIds);
      const hasTasks = busy.size || result.official || Object.values(result.activeTasks || {}).some(n => n > 0);
      let changed = false;
      for (const account of state.popoverAccounts) {
        const id = account.recordId;
        const pool = taskCount(result.activeTasks?.[id], busy.has(id));
        const direct = account.active ? taskCount(result.officialTasks, result.official === true) : 0;
        // Never retain the previous account when a task moves to another row.
        const count = stablePopoverActivity(id, pool + direct, hasTasks ? 0 : account.activeTasks);
        if (account.activeTasks === count) continue;
        changed = true;
        account.activeTasks = count;
        const row = state.popover.rows?.get(id);
        if (row) {
          setPopoverMarker(row, count);
          row.title = popoverRowTitle(account, state.usage.get(id), Date.now());
        }
      }
      if (changed && !state.popoverHoverId) {
        const detail = state.popover.allPanel.querySelector("[data-cp-pop-detail]");
        if (detail) detail.textContent = activitySummary();
      }
    } catch {
      // Presence is an optional visual hint. Keep the last known marker on transient bridge errors.
    } finally {
      if (state.popoverPresenceBusy === generation) state.popoverPresenceBusy = null;
    }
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
      const previous = new Map(force ? state.popoverAccounts.map(a => [a.recordId, a]) : []);
      state.popoverAccounts = (Array.isArray(result?.accounts) ? result.accounts : []).map(a => ({
        ...a, activeTasks: taskCount(a.activeTasks, a.quotaInUse) || previous.get(a.recordId)?.activeTasks || 0,
      }));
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
    void refreshPopoverTasks(state.popover);
    const now = Date.now();
    const queue = state.popoverAccounts
      .map((a) => String(a?.recordId || ""))
      .filter((id) => {
        if (!id) return false;
        const entry = state.usage.get(id);
        if (force) return true;
        if (!entry || entry.status === "error") return true;
        if (entry.status === "ok" && entry.updatedAt && now - entry.updatedAt < POPOVER_USAGE_TTL_MS) return false;
        // A previous popover may have closed before its queue drained. Its
        // generation can no longer publish results, so requeue those rows.
        return entry.status !== "loading" || entry.popoverOwner != null;
      });
    for (const id of queue) {
      state.usage.set(id, { ...state.usage.get(id), status: "loading", popoverOwner: generation });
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
    const workers = Math.min(5, queue.length);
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
      || temp?.untilReset === "long"
      || (Array.isArray(temp?.timeRanges) && temp.timeRanges.length > 0);
  }

  function isPoolTemporary(config, id) {
    return Object.prototype.hasOwnProperty.call(config?.accountTemporary || {}, id);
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
    const rawOrder = Array.isArray(config?.accountOrder) ? [...new Set(config.accountOrder.map(String).filter((id) => validIds.has(id)))] : [];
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
      modelAccounts: Object.fromEntries(Object.entries(config?.modelAccounts || {}).map(
        ([model, ids]) => [model, ids.filter((id) => validIds.has(id))],
      )),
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

  function accountOrigin(config, id) {
    const current = findAccountSlot(config, id);
    if (!current) return { kind: "leave" };
    return current.groupId ? { kind: "group", groupId: current.groupId }
      : { kind: "position", index: current.slotIndex };
  }

  function sameTemporaryOrigin(current, fallback) {
    if (!fallback || fallback.kind === "leave") return current == null;
    if (!current) return false;
    if (fallback.kind === "group") return current.groupId === fallback.groupId;
    return current.kind === "account" && current.slotIndex === Number(fallback.index);
  }

  function temporaryGhostState(config, byId) {
    const positions = new Map();
    const groups = new Map();
    const unassigned = [];
    const slots = config?.poolSlots || [];
    for (const [id, rule] of Object.entries(config?.accountTemporary || {})) {
      const account = byId.get(id);
      const fallback = rule?.fallback;
      if (!account || !fallback) continue;
      const current = findAccountSlot(config, id);
      if (sameTemporaryOrigin(current, fallback)) continue;
      const { displayName } = accountDisplay(account);
      const label = fallback.kind === "group"
        ? "原小组"
        : fallback.kind === "leave"
          ? "原位置：未参与"
          : `原顺位 #${Number(fallback.index) + 1}`;
      const markup = `<div class="cp-temp-ghost" data-temp-ghost-for="${escapeHtml(id)}" aria-hidden="true"><span class="cp-temp-ghost-mark">${returnIcon()}</span><span class="cp-temp-ghost-name">${escapeHtml(displayName)}</span><span class="cp-temp-ghost-note">${escapeHtml(label)} · 达标或关闭后归位</span></div>`;
      if (fallback.kind === "group") {
        const list = groups.get(fallback.groupId) || [];
        list.push(markup);
        groups.set(fallback.groupId, list);
      } else if (fallback.kind === "leave") {
        unassigned.push(markup);
      } else {
        const rawIndex = Math.max(0, Number(fallback.index) || 0);
        const visualIndex = current?.kind === "account" && current.slotIndex < rawIndex
          ? Math.min(rawIndex + 1, slots.length)
          : Math.min(rawIndex, slots.length);
        const list = positions.get(visualIndex) || [];
        list.push(markup);
        positions.set(visualIndex, list);
      }
    }
    return { positions, groups, unassigned };
  }

  // A destination index refers to the schedule after removing the source.
  function placeAccount(config, id, target) {
    const group = target.kind === "group" && poolGroups(config).find((g) => g.id === target.groupId);
    if (group && (group.members || []).includes(id)) return;
    removeAccountFromSlots(config, id);
    if (group) (group.members ||= []).push(id);
    else if (target.kind === "position") {
      const idx = Math.max(0, Math.min(Number(target.index) || 0, config.poolSlots.length));
      config.poolSlots.splice(idx, 0, { kind: "account", recordId: id });
    }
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

  function fallbackLabel(config, fallback, compact = false) {
    if (!fallback || fallback.kind === "leave") return "未参与";
    if (fallback.kind === "position") return `第 ${fallback.index + 1} 位`;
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
      if (state.modelSelection) {
        state.modelSelection = new Set(state.accounts.filter((a) => state.modelSelection.has(a.recordId)).map((a) => a.recordId));
      }
      state.poolModels = (snapshot.config.models || []).map((model) => ({ ...model }));
      state.poolStates = extractPoolStates(snapshot);
      state.poolGeneration += 1;
      setPoolSaveState("idle");
    } else {
      state.pool = null;
      state.poolSaved = null;
      state.poolModels = [];
      state.poolStates = [];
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
    if (Array.isArray(temp?.timeRanges) && temp.timeRanges.length) {
      const formatRange = (range) => {
        const toText = (value) => {
          const minutes = Number(value);
          if (!Number.isFinite(minutes)) return "--:--";
          return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
        };
        return `${toText(range?.startMinutes)}-${toText(range?.endMinutes)}`;
      };
      parts.push(`时间段 ${temp.timeRanges.map(formatRange).join("、")}（UTC+8）`);
    }
    if (temp?.autoJoin) parts.push("自动加入");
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
    return { ready, score, active, text: `${reason}${active ? ` · ${active} 个活跃对话` : ""}${score != null ? ` · ${score.toFixed(1)}%/天` : ""}` };
  }

  function poolNextHtml() {
    const config = state.pool;
    if (!config) return "";
    if (!config.enabled) return "已停用 · 打开左侧开关即可启用多账户聚合调度";
    if (Object.keys(config.modelAccounts).length) {
      const active = state.poolModels.filter((m) => modelSeats(m).some((id) => config.accountOrder.includes(id)));
      return active.length ? `按模型分配 · ${active.length} 个模型有参与账户 · 按顺位和小组调度` : "暂无可调度模型 · 请给参与账户分配模型";
    }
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
      const nameInput = root.querySelector(`[data-pool-model-name="${i}"]`);
      if (nameInput) model.displayName = nameInput.value;
    });
  }

  function poolPayload(config) {
    let pending = 0;
    // While a condition is incomplete, never save a temporary drag as permanent.
    for (const [id, temp] of Object.entries(config.accountTemporary || {})) {
      if (hasTemporaryCondition(temp) && (config.accountOrder.includes(id)
        || temp.autoJoin
        || ["position", "group"].includes(temp.fallback?.kind))) continue;
      if (!pending++) config = cloneJson(config);
      const original = state.poolSaved?.accountTemporary?.[id];
      placeAccount(config, id, accountOrigin(state.poolSaved, id));
      if (original) config.accountTemporary[id] = original;
      else delete config.accountTemporary[id];
    }
    const poolSlots = [];
    const accountOrder = [];
    const accountPriority = [];
    const seen = new Set();
    for (const slot of config.poolSlots || []) {
      if (slot.kind === "account") {
        if (!seen.has(slot.recordId)) {
          seen.add(slot.recordId);
          poolSlots.push({ kind: "account", recordId: slot.recordId });
          accountOrder.push(slot.recordId);
          accountPriority.push(slot.recordId);
        }
      } else if (slot.kind === "group") {
        const members = [];
        for (const m of slot.members || []) {
          if (!seen.has(m)) {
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
      if (!hasTemporaryCondition(temp)) continue;
      const copy = cloneJson(temp);
      if (copy.fallback?.kind === "group" && !validGroupIds.has(copy.fallback.groupId)) {
        copy.fallback = { kind: "leave" };
      }
      accountTemporary[id] = copy;
    }
    return {
      payload: {
        enabled: config.enabled === true && (accountOrder.length > 0 || Object.keys(accountTemporary).length > 0),
        autoActivate: config.autoActivate === true,
        forcePriority: config.forcePriority === true,
        proxyUrl: String(config.proxyUrl || ""),
        accountOrder,
        accountPriority,
        poolSlots,
        accountPriorityExit,
        accountTemporary,
        accountReserves: cloneJson(config.accountReserves || {}),
        modelAccounts: cloneJson(config.modelAccounts),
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
      // Reflect the broker's default alias after a reset, without replacing a newer draft.
      if (unchanged && result?.config?.models) {
        state.poolModels.forEach((model, i) => {
          const saved = result.config.models[i];
          if (saved?.modelId !== model.modelId || !saved.displayName || saved.displayName === model.displayName) return;
          const input = body?.querySelector(`[data-pool-model-name="${i}"]`);
          if (input && input.value !== model.displayName) return;
          model.displayName = saved.displayName;
          if (input) input.value = saved.displayName;
        });
      }
      let configChanged = false;
      if (result?.config && unchanged && pending === 0 && poolPayload(config).pending === 0) {
        const normalized = normalizePoolConfig(result.config, state.accounts);
        configChanged = JSON.stringify(normalized) !== JSON.stringify(config);
        Object.assign(config, normalized);
      }
      const previousStates = JSON.stringify(state.poolStates);
      state.poolStates = extractPoolStates(result);
      setPoolSaveState(pending ? "draft" : "saved", pending ? "临时调整待完成 · 请设置条件并移动到账户顺位或小组" : "");
      if (state.modal && state.view === "accounts" && !state.dragPayload && !isEditingInModal()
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
      const firstRead = !state.poolModels.length;
      state.poolModels = (result?.models || []).map((m) => ({ ...m }));
      const discovered = new Set(state.poolModels.map((m) => m.modelId));
      state.pool.modelAccounts = Object.fromEntries(Object.entries(state.pool.modelAccounts).filter(([key]) => discovered.has(key)));
      if (firstRead && state.modelSelection?.size) {
        state.pool.modelAccounts = Object.fromEntries(state.poolModels.filter((m) => m.visible)
          .map((m) => [m.modelId, [...state.modelSelection]]));
      }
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

  function poolReserveEditor(id, reserve, disabled, inPool = true) {
    const summary = [["shortTermPercent", "5h"], ["longTermPercent", "周"]]
      .filter(([key]) => reserve?.[key] != null)
      .map(([key, name]) => `${name} ≥ ${reserve[key]}%`)
      .join(" · ");
    const fields = [["shortTermPercent", "5h 保留"], ["longTermPercent", "周保留"]]
      .map(([key, label]) => `<label class="cp-field-inline"><span>${label}</span><span class="cp-field-input-wrap"><input class="cp-pool-input" type="number" min="0" max="100" step="1" placeholder="不限" aria-label="${label} %" data-pool-reserve="${key}" data-pool-reserve-account="${escapeHtml(id)}" value="${escapeHtml(reserve?.[key] ?? "")}" ${disabled ? "disabled" : ""}><span class="cp-field-unit">%</span></span></label>`)
      .join("");
    const metaText = !inPool ? "加入调度顺序后生效" : (summary || "不限制");
    return `<div class="cp-detail-block">
      <div class="cp-detail-card-title-row"><h4 class="cp-detail-card-title">保留额度</h4><span class="cp-detail-card-meta" data-pool-reserve-summary="${escapeHtml(id)}">${escapeHtml(metaText)}</span></div>
      <div class="cp-pool-reserve">${fields}</div>
    </div>`;
  }

  function poolTemporaryEditor(id, temp, config, disabled) {
    const quotaFields = [
      ["shortTermPercent", "5h 本次用 ≥", 1, 100],
      ["shortRemainingPercent", "5h 剩余 ≤", 0, 100],
      ["longTermPercent", "周本次用 ≥", 1, 100],
      ["weeklyRemainingPercent", "周剩余 ≤", 0, 100],
    ].map(([key, label, min, max]) => `<label class="cp-field-inline"><span>${label}</span><span class="cp-field-input-wrap"><input class="cp-pool-input" type="number" min="${min}" max="${max}" step="1" placeholder="不限" aria-label="临时规则 ${label} %" data-pool-temp="${key}" data-pool-temp-account="${escapeHtml(id)}" value="${escapeHtml(temp?.[key] ?? "")}" ${disabled ? "disabled" : ""}><span class="cp-field-unit">%</span></span></label>`).join("");
    const durationField = `<label class="cp-field-inline"><span>限时</span><span class="cp-field-input-wrap"><input class="cp-pool-input" type="number" min="1" max="43200" step="1" placeholder="不限" aria-label="临时规则 限时分钟" data-pool-temp="durationMinutes" data-pool-temp-account="${escapeHtml(id)}" value="${escapeHtml(temp?.durationMinutes ?? "")}" ${disabled ? "disabled" : ""}><span class="cp-field-unit">分钟</span></span></label>`;
    const presets = [["short", "下次 5h 重置"], ["long", "下次周重置"]]
      .map(([preset, label]) => `<button type="button" class="cp-pool-preset" data-pool-temp-preset="${preset}" data-pool-temp-account="${escapeHtml(id)}" data-active="${temp?.untilReset === preset}" aria-pressed="${temp?.untilReset === preset}" ${disabled ? "disabled" : ""}>${label}</button>`)
      .join("");
    const timeRanges = Array.isArray(temp?.timeRanges) ? temp.timeRanges : [];
    const minuteToTime = (value) => {
      const minutes = Number(value);
      if (!Number.isFinite(minutes) || minutes < 0 || minutes >= 24 * 60) return "";
      return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    };
    const timeRows = timeRanges.map((range, index) => `<div class="cp-pool-time-range" data-pool-temp-time-row="${index}">
      <input class="cp-pool-input cp-pool-time-input" type="time" step="60" aria-label="临时时间段 ${index + 1} 开始时间（UTC+8）" data-pool-temp-time="startMinutes" data-pool-temp-time-index="${index}" value="${minuteToTime(range?.startMinutes)}" ${disabled ? "disabled" : ""}>
      <span class="cp-field-unit">至</span>
      <input class="cp-pool-input cp-pool-time-input" type="time" step="60" aria-label="临时时间段 ${index + 1} 结束时间（UTC+8）" data-pool-temp-time="endMinutes" data-pool-temp-time-index="${index}" value="${minuteToTime(range?.endMinutes)}" ${disabled ? "disabled" : ""}>
      <button type="button" class="cp-pool-preset" data-pool-temp-time-remove="${index}" ${disabled ? "disabled" : ""}>删除</button>
    </div>`).join("");
    const hint = temporaryHintText(id, temp, config);
    const transitionText = temp?.autoJoin
      ? "满足任一条件时移出，条件重新满足后自动加入。"
      : "满足任一条件或关闭开关后自动归位。";
    return `<div class="cp-pool-temp-box" data-pool-temp-box="${escapeHtml(id)}">
      <div class="cp-temp-banner">已记住原位置：<strong>${escapeHtml(fallbackLabel(config, temp.fallback))}</strong>。规则采用“或”关系，${transitionText}</div>
      <div class="cp-pool-cond-grid">${quotaFields}</div>
      <div class="cp-pool-time-row">${durationField}<div class="cp-pool-presets">${presets}</div></div>
      <div class="cp-pool-time-section">
        <div class="cp-pool-time-section-head"><span>每日时间段</span><span class="cp-detail-card-meta">UTC+8，超出所有时间段时移出</span></div>
        <div class="cp-pool-time-ranges">${timeRows}</div>
        <button type="button" class="cp-pool-preset" data-pool-temp-time-add ${disabled || timeRanges.length >= 24 ? "disabled" : ""}>＋ 添加时间段</button>
      </div>
      <label class="cp-switch-row cp-pool-auto-join"><span>自动加入</span><span class="cp-toggle" data-tone="amber"><input type="checkbox" data-pool-temp-auto-join data-pool-temp-account="${escapeHtml(id)}" ${temp?.autoJoin ? "checked" : ""} ${disabled ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></span></label>
      <div class="cp-pool-temp-hint" data-pool-temp-hint="${escapeHtml(id)}">${escapeHtml(hint || "设置至少一项条件后生效。")}</div>
    </div>`;
  }

  function modelSeats(model) {
    if (!model.visible) return [];
    const map = state.pool.modelAccounts;
    return Object.hasOwn(map, model.modelId) ? map[model.modelId] : state.accounts.map((a) => a.recordId);
  }

  function modelPickerMarkup(config, busy) {
    const selection = state.modelSelection;
    const disabled = busy || !selection.size ? "disabled" : "";
    const seats = state.accounts.map((account) => {
      const { displayName, fullName } = accountDisplay(account);
      const id = account.recordId;
      const suffix = config.accountOrder.includes(id) ? "" : " · 未参与";
      return `<label class="cp-model-seat" title="${escapeHtml(fullName + suffix)}">
        <input type="checkbox" data-model-seat="${escapeHtml(id)}" ${selection.has(id) ? "checked" : ""} ${busy ? "disabled" : ""}>
        <span>${escapeHtml(displayName + suffix)}</span></label>`;
    }).join("");
    const models = state.poolModels.map((m, i) => {
      const ids = modelSeats(m);
      const matched = ids.filter((id) => selection.has(id)).length;
      const names = state.accounts.filter((a) => ids.includes(a.recordId)).map(accountDisplay);
      const subset = names.slice(0, 2).map((a) => a.displayName).join("、");
      const summary = !ids.length ? "未分配" : !Object.hasOwn(config.modelAccounts, m.modelId)
        ? "全部账户（默认）" : !ids.some((id) => config.accountOrder.includes(id))
          ? "已分配 · 未参与调度" : ids.length > 2 ? `${ids.length} 个账户 · ${subset}…` : subset;
      const onlySelected = matched === selection.size && ids.length === matched && Object.hasOwn(config.modelAccounts, m.modelId);
      return `<div class="cp-pool-model">
        <input id="cp-seat-model-${i}" type="checkbox" data-pool-model-visible="${i}" ${matched && matched === selection.size ? "checked" : ""} ${matched && matched < selection.size ? "data-mixed" : ""} ${disabled}>
        <label for="cp-seat-model-${i}" title="${escapeHtml(names.map((a) => a.fullName).join("、") || summary)}">
          <span class="cp-pool-model-id">${escapeHtml(m.modelId)}</span>
          <span class="cp-pool-note">${escapeHtml(summary)}</span>
        </label>
        <input class="cp-pool-input" data-pool-model-name="${i}" value="${escapeHtml(m.displayName || m.modelId)}" placeholder="留空恢复默认别名" aria-label="${escapeHtml(m.modelId)} 的全局显示名称" ${busy ? "disabled" : ""}>
        <button type="button" class="cp-account-button cp-btn-compact" data-model-only="${i}" title="其他账户将不再使用该模型" ${disabled || (onlySelected ? "disabled" : "")}>仅限所选</button>
      </div>`;
    }).join("");
    return `<div class="cp-pool-advanced" data-model-picker>
      <div class="cp-pool-models-head"><span>已选 ${selection.size} / ${state.accounts.length} 个账户</span>
        <div class="cp-pool-bar-actions">
          <button type="button" class="cp-account-button cp-btn-compact" data-model-all ${busy ? "disabled" : ""}>全选</button>
          <button type="button" class="cp-account-button cp-btn-compact" data-model-clear ${busy ? "disabled" : ""}>清空选择</button>
        </div>
      </div>
      <div class="cp-model-seats">${seats}</div>
      <div class="cp-pool-models-head"><span>勾选或取消只修改所选账户。「仅限所选」会移除其他账户的该模型。别名全局共用。</span>
        <button type="button" class="cp-account-button cp-btn-compact" data-pool-discover ${busy || !config.accountOrder.length || !selection.size ? "disabled" : ""}>${busy ? "读取中…" : "读取模型"}</button>
      </div>
      ${models ? `<div class="cp-pool-models">${models}</div>` : '<p class="cp-pool-note">将账户加入调度顺序后读取模型，首次读取会分配给所选账户。</p>'}
    </div>`;
  }

  function bindModelPicker(body) {
    const select = (ids) => {
      syncPoolModels(body);
      state.modelSelection = ids == null ? null : new Set(ids);
      renderAccounts();
    };
    const all = () => state.accounts.map((a) => a.recordId);
    body.querySelector("[data-pool-models-toggle]")?.addEventListener("click", () => select(state.modelSelection ? null : all()));
    body.querySelectorAll("[data-pool-model-account]").forEach((button) => {
      button.addEventListener("click", () => {
        select([button.dataset.poolModelAccount]);
        body.scrollTop = 0;
        body.querySelector(".cp-pool-models")?.scrollTo?.(0, 0);
        body.querySelector("[data-model-seat]:checked")?.scrollIntoView?.({ block: "nearest" });
      });
    });
    if (!state.modelSelection) return;
    body.querySelector("[data-model-all]").addEventListener("click", () => select(all()));
    body.querySelector("[data-model-clear]").addEventListener("click", () => select([]));
    body.querySelectorAll("[data-model-seat]").forEach((input, index) => {
      input.addEventListener("change", () => {
        select(Array.from(body.querySelectorAll("[data-model-seat]:checked"), (element) => element.dataset.modelSeat));
        body.querySelectorAll("[data-model-seat]")[index]?.focus({ preventScroll: true });
      });
    });
    const assign = (i, enabled, exclusive) => {
      syncPoolModels(body);
      const model = state.poolModels[i];
      const ids = new Set(exclusive ? [] : modelSeats(model));
      for (const id of state.modelSelection) {
        if (enabled) ids.add(id);
        else ids.delete(id);
      }
      state.pool.modelAccounts = { ...state.pool.modelAccounts, [model.modelId]: [...ids] };
      model.visible = ids.size > 0;
      renderAccounts();
      body.querySelector(`[data-pool-model-visible="${i}"]`)?.focus({ preventScroll: true });
      poolAutosave.schedule(0);
    };
    body.querySelectorAll("[data-pool-model-visible]").forEach((input) => {
      input.indeterminate = input.hasAttribute("data-mixed");
      input.addEventListener("change", () => assign(input.dataset.poolModelVisible, input.checked, false));
    });
    body.querySelectorAll("[data-model-only]").forEach((button) => {
      button.addEventListener("click", () => assign(button.dataset.modelOnly, true, true));
    });
  }

  function poolBarMarkup() {
    const config = state.pool;
    if (!config || state.signedOut) return "";
    const busy = state.poolBusy;
    const advanced = state.poolAdvancedOpen
      ? `<div class="cp-pool-advanced" data-pool-advanced>
          <div class="cp-pool-adv-switches">
            <label class="cp-switch-row"><span class="cp-toggle cp-toggle-sm"><input type="checkbox" data-pool-force-priority ${config.forcePriority ? "checked" : ""} ${busy ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></span><span>强制按顺位优先（高顺位恢复时覆盖已有会话绑定）</span></label>
            <label class="cp-switch-row"><span class="cp-toggle cp-toggle-sm"><input type="checkbox" data-pool-auto-activate ${config.autoActivate ? "checked" : ""} ${busy ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></span><span>自动启动空闲账户的 5h 和每周计时（含已加入自动小组的当前账户，会发送极短消息）</span></label>
          </div>
          <p class="cp-pool-note">默认已有会话沿用原账户；新会话按顺序表从上到下选号，小组内优先选活跃对话少的账户，数量相同时按周剩余额度 ÷ 距重置天数排序。活跃对话包括近 10 分钟使用过或仍在请求中的对话。</p>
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
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-new-group ${busy ? "disabled" : ""}>${plusIcon()}<span>新建小组</span></button>
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-models-toggle aria-expanded="${!!state.modelSelection}"><span>模型</span><span class="cp-adv-chev" aria-hidden="true">${chevronIcon()}</span></button>
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-advanced-toggle aria-expanded="${state.poolAdvancedOpen}"><span>高级</span><span class="cp-adv-chev" aria-hidden="true">${chevronIcon()}</span></button>
        </div>
      </div>
      ${state.modelSelection ? modelPickerMarkup(config, busy) : ""}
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
      if (tempHint) tempHint.textContent = temporaryHintText(id, config.accountTemporary?.[id], config) || "设置至少一个条件后生效。";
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
    const chip = (label, win) => {
      const rem = win?.remaining;
      const tone = quotaTone(rem);
      const val = rem != null ? `${rem.toFixed(0)}%` : "—";
      const width = rem != null ? rem : 0;
      const reset = win?.resetAt ? core.formatUtc8Reset(win.resetAt, Date.now(), { compact: true }) : "—";
      return `<div class="cp-quota-chip" data-tone="${tone}"><div class="cp-quota-chip-top"><span class="cp-quota-chip-label">${label}</span><span class="cp-quota-chip-val">${val}</span></div><div class="cp-quota-chip-bar"><span class="cp-quota-chip-fill" style="width:${width}%"></span></div><div class="cp-quota-chip-reset" title="重置 ${escapeHtml(reset)}">${escapeHtml(reset)}</div></div>`;
    };
    return `<div class="cp-acc-quota-summary">${chip("5h", pair.short)}${chip("周", pair.long)}</div>`;
  }

  function detailUsageMarkup(entry, account) {
    const id = String(account?.recordId || "");
    const extras = extrasMarkup(entry, account);
    const loading = !entry || entry.status === "loading";
    const statusNote = loading
      ? (entry?.usage ? "" : '<div class="cp-usage-loading">正在读取余额与重置卡…</div>')
      : entry.status === "error"
        ? `<div class="cp-usage-status"><span class="cp-usage-loading">${escapeHtml(entry.message || "额度暂不可用")}</span><button type="button" class="cp-account-button cp-btn-compact" data-cp-usage-retry="${escapeHtml(id)}">重试</button></div>`
        : "";
    if (!extras && !statusNote) return '<div class="cp-usage-loading">暂无余额或重置卡信息</div>';
    return `${extras}${statusNote}`;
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
    const hasPool = !state.signedOut && state.pool != null;
    const meterSlot = body.querySelector(`[data-cp-meter-slot="${id}"]`);
    if (meterSlot) {
      meterSlot.innerHTML = compactMetersMarkup(usageState);
      const retry = meterSlot.parentElement.querySelector("[data-cp-usage-retry]");
      if (retry) {
        retry.disabled = usageState?.status === "loading";
        retry.dataset.spinning = String(usageState?.status === "loading");
      }
    }
    const slot = body.querySelector(`[data-cp-usage-slot="${id}"]`);
    if (slot) {
      slot.innerHTML = hasPool
        ? detailUsageMarkup(usageState, account)
        : `${usageMarkup(usageState, id)}${extrasMarkup(usageState, account)}`;
      slot.querySelectorAll("[data-cp-usage-retry]").forEach((button) => {
        button.addEventListener("click", (event) => { event.stopPropagation(); void loadUsage(button.dataset.cpUsageRetry); });
      });
      bindResetActions(slot);
    } else if (!meterSlot && !isEditingInModal()) {
      renderAccounts();
      return;
    }
    syncPoolDynamicDom(id);
  }

  function astraSeats() {
    const model = state.poolModels.find((m) => m.modelId === "gpt-6.3-astra");
    return model && state.pool ? modelSeats(model) : [];
  }

  function astraTargets() {
    const seats = new Set(astraSeats());
    return (state.pool?.accountOrder || []).filter((id) => seats.has(id));
  }

  function astraResult(result) {
    const p = result.topP?.value;
    const audio = result.audio;
    const text = p === 1 ? "1.0" : p ?? result.topP?.message ?? "未知";
    const sound = audio?.status === "ok" ? "通过" : audio?.status === "rejected"
      ? (audio.http === 400 ? "不支持（HTTP 400）" : "不支持（流式拒绝）") : audio?.message || "未知";
    const suspect = p === 0.98 && audio?.status === "rejected";
    const match = p === 1 && audio?.status === "ok";
    const label = suspect ? "疑似 Luna" : match ? "符合 Astra 特征" : "无法判断";
    return { text: `${label} · 1 秒静音 ${sound} · top_p ${text}`, warn: suspect };
  }

  function syncAstraChecks() {
    const all = state.modal?.querySelector("[data-astra-all]");
    if (!all) return;
    all.hidden = state.signedOut || !state.pool || state.view !== "accounts";
    const count = astraTargets().length;
    const batch = state.astraBatch;
    all.disabled = !!batch || !count || !!state.poolBusy;
    all.textContent = batch ? `快测 ${batch.done}/${batch.total}` : `Astra 快测 · ${count}`;
    all.title = "仅测参与调度且已分配 GPT-6.3 Astra 的账户。每账户最多两次请求，会消耗额度。";
    const seats = new Set(astraSeats());
    state.modal.querySelectorAll("[data-astra-check]").forEach((button) => {
      const id = button.dataset.astraCheck;
      const entry = state.astraChecks.get(id);
      button.disabled = !!batch || !!entry?.busy || !!state.poolBusy || !seats.has(id);
      button.title = seats.has(id) ? "快测 GPT-6.3 Astra 的 top_p 和 1 秒静音，会消耗额度" : "请先为该账户分配 GPT-6.3 Astra";
      const slot = button.closest(".cp-acc-row").querySelector("[data-astra-result]");
      slot.textContent = entry?.text || "";
      slot.dataset.warn = String(!!entry?.warn);
      slot.title = entry?.time ? `${entry.time} · 仅供参考，无法确认后端模型身份` : "";
    });
  }

  async function checkAstra(recordId, batch = false) {
    if (state.astraChecks.get(recordId)?.busy) return;
    const modal = state.modal;
    state.astraChecks.set(recordId, { busy: true, text: "正在快测 GPT-6.3 Astra…" });
    syncAstraChecks();
    try {
      await poolAutosave.flush();
      if (state.modal !== modal) { state.astraChecks.delete(recordId); return; }
      if (state.poolSaveState.kind === "error") throw new Error(state.poolSaveState.text);
      const result = await invoke("/accounts/astra-check", { recordId, batch }, { timeoutMs: 95000 });
      state.astraChecks.set(recordId, { ...astraResult(result), time: core.formatUtc8DateTime(Date.now()) });
    } catch (error) {
      state.astraChecks.set(recordId, { text: `Astra 快测 · ${error.message || "请求失败"}` });
    } finally {
      syncAstraChecks();
    }
  }

  async function checkAstraBatch() {
    if (state.astraBatch) return;
    const modal = state.modal;
    const queue = astraTargets().filter((id) => !state.astraChecks.get(id)?.busy);
    const batch = state.astraBatch = { done: 0, total: queue.length };
    async function worker() {
      while (queue.length && state.modal === modal && state.view === "accounts") {
        const id = queue.shift();
        if (astraTargets().includes(id)) await checkAstra(id, true);
        batch.done++;
        syncAstraChecks();
      }
    }
    try { await Promise.all([worker(), worker()]); }
    finally { state.astraBatch = null; syncAstraChecks(); }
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
    const workers = Math.min(5, queue.length);
    for (let index = 0; index < workers; index += 1) void worker();
  }

  function renderAccounts() {
    const body = state.modal?.querySelector("[data-cp-body]");
    if (!body) return;
    state.modal.querySelector(".cp-move-menu")?.remove();
    const prevScroll = body.scrollTop;
    const modelsScroll = body.querySelector(".cp-pool-models")?.scrollTop || 0;
    const seatsScroll = body.querySelector(".cp-model-seats")?.scrollTop || 0;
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
      const actionsMarkup = state.signedOut
        ? `<div class="cp-account-list-actions"><button type="button" class="cp-account-button" data-cp-add ${busy ? "disabled" : ""}>导入 auth.json</button></div>`
        : state.confirmWebLogin && !state.webLoginStarting
          ? `<div class="cp-account-list-actions"><span class="cp-confirm-prompt">将保存当前账户并重启 Codex 进入官方登录页，是否继续？</span><button type="button" class="cp-account-button" data-cp-web-login-cancel ${busy ? "disabled" : ""}>取消</button><button type="button" class="cp-account-button" data-primary="true" data-cp-web-login-confirm ${busy ? "disabled" : ""}>确认重启登录</button></div>`
          : `<div class="cp-account-list-actions"><button type="button" class="cp-account-button" data-cp-add ${busy ? "disabled" : ""}>导入 auth.json</button><button type="button" class="cp-account-button" data-primary="true" data-cp-web-login ${busy ? "disabled" : ""}>${state.webLoginStarting ? "正在重启…" : "网页登录新账户"}</button></div>`;
      body.innerHTML = `${messageMarkup()}${listMarkup}${actionsMarkup}`;
      body.scrollTop = prevScroll;
      bindCommonAccountActions(body);
      body.querySelector("[data-cp-add]")?.addEventListener("click", () => switchView("import"));
      body.querySelector("[data-cp-web-login]")?.addEventListener("click", () => requestWebLogin());
      body.querySelector("[data-cp-web-login-cancel]")?.addEventListener("click", () => { state.confirmWebLogin = false; renderAccounts(); });
      body.querySelector("[data-cp-web-login-confirm]")?.addEventListener("click", () => void executeWebLogin());
      focusActiveInlineInput(body);
      return;
    }
    const byId = new Map(state.accounts.map((a) => [String(a?.recordId || ""), a]));
    const ghosts = temporaryGhostState(config, byId);
    const slots = config.poolSlots || [];
    const inPoolIds = new Set(config.accountOrder || []);
    const otherIds = state.accounts.map((a) => String(a?.recordId || "")).filter((id) => !inPoolIds.has(id));
    let listMarkup = "";
    if (!state.accounts.length) {
      listMarkup = '<div class="cp-account-empty">暂无已保存账户。可导入 auth.json，或通过官方登录页面添加。</div>';
    } else {
      const gap = (index) => `<div class="cp-insert" data-insert="${index}">${slots.length ? "" : "拖到这里，作为第 1 位"}</div>`;
      const ghostAt = (index) => (ghosts.positions.get(index) || []).join("");
      const slotsMarkup = `<div class="cp-sched-section-head"><span class="cp-sched-section-title">调度顺序<span class="cp-sched-section-count">${slots.length}</span></span><span>拖动调整位置 · 点击账户展开设置</span></div>
        <div class="cp-sched-stack" data-pool-schedule>${gap(0)}${ghostAt(0)}${slots.map((slot, idx) => (
          slot.kind === "account" ? standaloneSlotMarkup(byId.get(slot.recordId), idx, slots.length, config)
            : groupSlotMarkup(slot, idx, slots.length, byId, config, ghosts.groups)
        ) + gap(idx + 1) + ghostAt(idx + 1)).join("")}</div>`;
      const unassignedGhosts = (ghosts.unassigned || []).join("");
      const otherRows = otherIds.map((id) => poolAccountRowMarkup(byId.get(id), { slotIndex: -1, groupId: null, config })).join("");
      const otherMarkup = `<div class="cp-sched-section-head"><span class="cp-sched-section-title">未参与<span class="cp-sched-section-count">${otherIds.length}</span></span></div>
        <div class="cp-account-list" data-pool-drop-unassigned>${otherRows || unassignedGhosts ? `${otherRows}${unassignedGhosts}` : '<div class="cp-group-empty">拖到这里，停止参与聚合</div>'}</div>`;
      listMarkup = `${slotsMarkup}${otherMarkup}`;
    }
    body.innerHTML = `${messageMarkup()}${poolBarMarkup()}${listMarkup}`;
    body.scrollTop = prevScroll;
    bindCommonAccountActions(body);
    bindPoolActions(body);
    syncAstraChecks();
    const models = body.querySelector(".cp-pool-models");
    if (models) models.scrollTop = modelsScroll;
    const seats = body.querySelector(".cp-model-seats");
    if (seats) seats.scrollTop = seatsScroll;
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
    body.querySelectorAll("[data-astra-check]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void checkAstra(button.dataset.astraCheck);
      });
    });
    body.querySelectorAll("[data-cp-switch]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void switchAccount(button.dataset.cpSwitch, button);
      });
    });
    body.querySelectorAll("[data-cp-delete]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        requestDeleteAccount(button.dataset.cpDelete);
      });
    });
    body.querySelectorAll("[data-cp-delete-confirm]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void executeDeleteAccount(button.dataset.cpDeleteConfirm);
      });
    });
    body.querySelectorAll("[data-cp-delete-cancel]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        state.confirmDeleteId = "";
        renderAccounts();
      });
    });
    body.querySelectorAll("[data-cp-rename-start]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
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

  function openMoveMenu(button, config, move) {
    const id = button.dataset.moveAccount;
    const dialog = button.closest(".cp-account-dialog");
    const origin = accountOrigin(config, id);
    const options = [
      { label: "单独排在最前", kind: "position", index: 0 },
      { label: "单独排在最后", kind: "position", index: config.poolSlots.length },
      ...poolGroups(config).map((group) => ({ label: group.name, kind: "group", groupId: group.id })),
      { label: "未参与", kind: "leave" },
    ];
    const menu = document.createElement("div");
    menu.className = "cp-move-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "移动账户到");
    const close = (restore = false) => {
      menu.remove();
      button.setAttribute("aria-expanded", "false");
      if (restore) button.focus({ preventScroll: true });
    };
    for (const target of options) {
      const current = target.kind === origin.kind && (target.kind === "position"
        ? origin.index === Math.min(target.index, config.poolSlots.length - 1)
        : target.groupId === origin.groupId);
      const item = document.createElement("button");
      item.type = "button";
      item.tabIndex = -1;
      item.setAttribute("role", "menuitem");
      item.textContent = target.label;
      item.title = target.label;
      item.disabled = current;
      item.addEventListener("click", () => { close(); move(target); });
      menu.appendChild(item);
    }
    menu.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || event.key === "Tab") {
        event.stopPropagation();
        if (event.key === "Escape") event.preventDefault();
        close(true);
        return;
      }
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = [...menu.querySelectorAll("button:enabled")];
      const next = items.indexOf(document.activeElement) + (event.key === "ArrowDown" ? 1 : -1);
      items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (next + items.length) % items.length].focus();
    });
    menu.addEventListener("focusout", (event) => {
      if (!menu.contains(event.relatedTarget) && event.relatedTarget !== button) close();
    });
    button.setAttribute("aria-expanded", "true");
    dialog.appendChild(menu);
    const rect = button.getBoundingClientRect();
    menu.style.left = Math.max(8, rect.right - menu.offsetWidth) + "px";
    const above = rect.top - 12, below = window.innerHeight - rect.bottom - 12;
    const upward = menu.offsetHeight > below && above > below;
    menu.style.maxHeight = Math.min(320, Math.max(above, below)) + "px";
    menu.style.top = (upward ? rect.top - menu.offsetHeight - 4 : rect.bottom + 4) + "px";
    menu.querySelector("button:enabled")?.focus({ preventScroll: true });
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
    bindModelPicker(body);
    body.querySelectorAll("[data-pool-model-name]").forEach((input) => {
      input.addEventListener("input", () => {
        syncPoolModels(body);
        saveSoon(POOL_TYPING_DELAY);
      });
    });
    // Row expand / collapse
    body.querySelectorAll("[data-cp-row-toggle]").forEach((line) => {
      const toggleRow = (event) => {
        if (event.target.closest("button,input,select,a,label,.cp-account-rename")) return;
        const id = line.dataset.cpRowToggle;
        if (state.expandedAccounts.has(id)) state.expandedAccounts.delete(id);
        else state.expandedAccounts.add(id);
        renderAccounts();
      };
      line.addEventListener("click", toggleRow);
      line.addEventListener("keydown", (event) => {
        if (event.target !== line || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        toggleRow(event);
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
    body.querySelectorAll("[data-pool-temp-switch]").forEach((input) => {
      input.addEventListener("change", (event) => {
        event.stopPropagation();
        syncPoolModels(body);
        const id = input.dataset.poolTempSwitch;
        if (input.checked) {
          config.accountTemporary[id] = { fallback: accountOrigin(config, id) };
          state.expandedAccounts.add(id);
        } else {
          const rule = config.accountTemporary[id];
          if (rule?.fallback) placeAccount(config, id, rule.fallback);
          delete config.accountTemporary[id];
        }
        renderAccounts();
        saveSoon();
        if (input.checked) body.querySelector(`[data-pool-temp-account="${id}"]`)?.focus();
      });
    });
    // Temporary conditions (5h / week / duration / reset presets)
    body.querySelectorAll("[data-pool-temp]").forEach((input) => {
      input.addEventListener("input", () => {
        const id = input.dataset.poolTempAccount;
        const temp = config.accountTemporary[id];
        const key = input.dataset.poolTemp;
        const value = input.value.trim();
        temp[key] = value === "" ? null : Number(value);
        if (key === "durationMinutes" && value !== "") temp.untilReset = null;
        syncPoolDynamicDom(id);
        saveSoon(POOL_TYPING_DELAY);
      });
    });
    body.querySelectorAll("[data-pool-temp-time]").forEach((input) => {
      input.addEventListener("input", () => {
        const id = input.closest("[data-pool-temp-box]")?.dataset.poolTempBox;
        const index = Number(input.dataset.poolTempTimeIndex);
        const key = input.dataset.poolTempTime;
        const temp = id && config.accountTemporary[id];
        if (!temp || !Number.isInteger(index) || !["startMinutes", "endMinutes"].includes(key)) return;
        const [hours, minutes] = String(input.value || "").split(":").map(Number);
        temp.timeRanges ||= [];
        temp.timeRanges[index] ||= { startMinutes: 9 * 60, endMinutes: 18 * 60 };
        if (Number.isFinite(hours) && Number.isFinite(minutes)) {
          temp.timeRanges[index][key] = hours * 60 + minutes;
        } else {
          temp.timeRanges.splice(index, 1);
          renderAccounts();
          saveSoon();
          return;
        }
        syncPoolDynamicDom(id);
        saveSoon(POOL_TYPING_DELAY);
      });
    });
    body.querySelectorAll("[data-pool-temp-time-add]").forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.closest("[data-pool-temp-box]")?.dataset.poolTempBox;
        const temp = id && config.accountTemporary[id];
        if (!temp) return;
        temp.timeRanges ||= [];
        if (temp.timeRanges.length >= 24) return;
        temp.timeRanges.push({ startMinutes: 9 * 60, endMinutes: 18 * 60 });
        renderAccounts();
        saveSoon();
      });
    });
    body.querySelectorAll("[data-pool-temp-time-remove]").forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.closest("[data-pool-temp-box]")?.dataset.poolTempBox;
        const temp = id && config.accountTemporary[id];
        const index = Number(button.dataset.poolTempTimeRemove);
        if (!temp || !Array.isArray(temp.timeRanges) || !Number.isInteger(index)) return;
        temp.timeRanges.splice(index, 1);
        renderAccounts();
        saveSoon();
      });
    });
    body.querySelectorAll("[data-pool-temp-auto-join]").forEach((input) => {
      input.addEventListener("change", () => {
        const id = input.dataset.poolTempAccount;
        const temp = config.accountTemporary[id];
        if (!temp) return;
        temp.autoJoin = input.checked;
        syncPoolDynamicDom(id);
        saveSoon();
      });
    });
    body.querySelectorAll("[data-pool-temp-preset]").forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.dataset.poolTempAccount;
        const preset = button.dataset.poolTempPreset;
        const temp = config.accountTemporary[id];
        if (temp.untilReset === preset) {
          temp.untilReset = null;
        } else {
          temp.untilReset = preset;
          temp.durationMinutes = null;
          const durationInput = body.querySelector(`[data-pool-temp="durationMinutes"][data-pool-temp-account="${id}"]`);
          if (durationInput) durationInput.value = "";
        }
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
        if (summaryEl) summaryEl.textContent = summary || "不限制";
        syncPoolDynamicDom(id);
        saveSoon(POOL_TYPING_DELAY);
      });
    });
    const finishMove = (payload, destination, keepScroll = false) => {
      syncPoolModels(body);
      if (payload.id) {
        placeAccount(config, payload.id, destination);
      } else if (!movePoolSlot(config, payload.index, destination.index)) return;
      if (!config.accountOrder.length && !Object.keys(config.accountTemporary).length) config.enabled = false;
      renderAccounts();
      saveSoon();
      const moved = payload.id && body.querySelector(`[data-record-id="${payload.id}"] .cp-acc-line`);
      if (!keepScroll) moved?.scrollIntoView?.({ block: "nearest" });
      if (!keepScroll) moved?.focus({ preventScroll: true });
    };
    body.querySelectorAll("[data-move-account]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const open = button.getAttribute("aria-expanded") === "true";
        state.modal.querySelector(".cp-move-menu")?.remove();
        body.querySelectorAll('[data-move-account][aria-expanded="true"]').forEach((el) => el.setAttribute("aria-expanded", "false"));
        if (!open) openMoveMenu(button, config, (target) => finishMove({ id: button.dataset.moveAccount }, target, event.detail > 0));
      });
    });
    // Keyboard moves follow the same
    // sequence of group centres, insertion lines and the unassigned list.
    body.querySelectorAll("[data-drag-account], [data-drag-slot]").forEach((node) => {
      const payload = node.dataset.dragAccount ? { id: node.dataset.dragAccount }
        : { index: Number(node.dataset.dragSlot) };
      node.addEventListener("dragstart", (event) => {
        if (state.poolBusy || state.editing || state.editingGroupId) return event.preventDefault();
        state.dragPayload = payload;
        body.dataset.dragging = payload.id ? "account" : "group";
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", "codex-plus");
        }
      });
      node.addEventListener("dragend", clearDrag);
      if (!payload.id) return;
      node.addEventListener("keydown", (event) => {
        if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key) || state.poolBusy) return;
        event.preventDefault();
        const origin = accountOrigin(config, payload.id);
        const options = [];
        let index = 0;
        for (const slot of config.poolSlots) {
          if (slot.recordId === payload.id) continue;
          options.push({ kind: "position", index: index++ });
          if (slot.kind === "group") options.push({ kind: "group", groupId: slot.id });
        }
        options.push({ kind: "position", index }, { kind: "leave" });
        const current = options.findIndex((item) => item.kind === origin.kind
          && item.index === origin.index && item.groupId === origin.groupId);
        const next = options[current + (event.key === "ArrowUp" ? -1 : 1)];
        if (next) finishMove(payload, next);
      });
    });
    function clearDrag() {
      state.dragPayload = null;
      delete body.dataset.dragging;
      body.querySelectorAll("[data-drag-over]").forEach((el) => delete el.dataset.dragOver);
    }
    function destinationFor(el, event, payload) {
      if (el.hasAttribute("data-pool-drop-unassigned")) return payload.id && { kind: "leave" };
      let gap = Number(el.dataset.insert);
      if (el.hasAttribute("data-pool-slot")) {
        const rect = el.getBoundingClientRect();
        const y = event.clientY - rect.top;
        if (payload.id && el.dataset.groupId && (!rect.height || (y > 9 && y < rect.height - 9))) {
          return { kind: "group", groupId: el.dataset.groupId };
        }
        const after = y > rect.height / 2;
        gap = Number(el.dataset.poolSlot) + Number(after);
        el = body.querySelector(`[data-insert="${gap}"]`);
      }
      const origin = payload.id ? accountOrigin(config, payload.id).index : payload.index;
      return { kind: "position", index: gap - Number(origin < gap), marker: el };
    }
    body.querySelectorAll("[data-insert], [data-pool-slot], [data-pool-drop-unassigned]").forEach((el) => {
      el.addEventListener("dragover", (event) => {
        if (!state.dragPayload) return;
        const dest = destinationFor(el, event, state.dragPayload);
        body.querySelectorAll("[data-drag-over]").forEach((item) => delete item.dataset.dragOver);
        if (!dest) return;
        event.preventDefault();
        (dest.marker || el).dataset.dragOver = "true";
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const bounds = body.getBoundingClientRect();
        if (event.clientY < bounds.top + 36) body.scrollTop -= 18;
        if (event.clientY > bounds.bottom - 36) body.scrollTop += 18;
      });
      el.addEventListener("drop", (event) => {
        const payload = state.dragPayload;
        if (!payload) return;
        event.preventDefault();
        const dest = destinationFor(el, event, payload);
        clearDrag();
        if (dest) finishMove(payload, dest);
      });
    });
  }

  function standaloneSlotMarkup(account, slotIndex, slotTotal, config) {
    if (!account) return "";
    return `<div class="cp-sched-slot" data-pool-slot="${slotIndex}">${poolAccountRowMarkup(account, { slotIndex, slotTotal, groupId: null, config })}</div>`;
  }

  function groupSlotMarkup(group, slotIndex, slotTotal, byId, config, groupGhosts = new Map()) {
    const busy = state.poolBusy;
    const members = (group.members || [])
      .filter((id) => byId.has(id))
      .sort(compareLoad);
    const editing = state.editingGroupId === group.id;
    const titleMarkup = editing
      ? `<div class="cp-account-rename"><input class="cp-account-rename-input" style="height:24px;width:150px" data-pool-group-rename-input="${escapeHtml(group.id)}" value="${escapeHtml(state.groupNameDraft)}" maxlength="40" aria-label="小组名称"><span class="cp-account-rename-actions"><button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-pool-group-rename-save="${escapeHtml(group.id)}">保存</button><button type="button" class="cp-account-button cp-btn-compact" data-pool-group-rename-cancel>取消</button></span></div>`
      : `<span class="cp-group-title">${escapeHtml(group.name)}</span><button type="button" class="cp-account-pencil" data-pool-group-rename-start="${escapeHtml(group.id)}" title="重命名小组" aria-label="重命名小组">${pencilIcon()}</button><span class="cp-group-hint">${members.length} 个 · 活跃对话少的优先</span>`;
    const ghostMarkup = (groupGhosts.get(group.id) || []).join("");
    const memberMarkup = members.map((id) => poolAccountRowMarkup(byId.get(id), { slotIndex, slotTotal, groupId: group.id, config })).join("");
    const bodyMarkup = members.length || ghostMarkup
      ? `<div class="cp-account-list cp-group-list">${memberMarkup}${ghostMarkup}</div>`
      : '<div class="cp-group-empty">将账户拖到这里</div>';
    return `<section class="cp-sched-slot" data-pool-slot="${slotIndex}" data-group-id="${escapeHtml(group.id)}">
      <div class="cp-group-head" data-drag-slot="${slotIndex}" draggable="true">
        <div class="cp-group-head-left">
          <span class="cp-slot-num">${slotIndex + 1}</span>
          ${titleMarkup}
        </div>
        <div class="cp-group-head-right">
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-group-delete="${escapeHtml(group.id)}" title="解散小组（成员移回未参与）" ${busy ? "disabled" : ""}>解散</button>
        </div>
      </div>
      ${bodyMarkup}
    </section>`;
  }

  function poolAccountRowMarkup(account, ctx) {
    const id = String(account?.recordId || "");
    const active = account?.active === true;
    const { config, slotIndex, groupId } = ctx;
    const { realName, alias, displayName, secondary } = accountDisplay(account);
    const usageState = state.usage.get(id);
    const renaming = state.editing === id;
    const open = state.expandedAccounts.has(id);
    const inPool = slotIndex >= 0;
    const isStandalone = inPool && !groupId;
    const tempActive = isPoolTemporary(config, id);
    const temp = config.accountTemporary?.[id];
    const poolBusy = state.poolBusy;
    const actionBusy = state.switching || state.deleting || state.webLoginStarting;
    const confirmingDelete = state.confirmDeleteId === id;
    const leadSlot = isStandalone ? `<span class="cp-slot-num">${slotIndex + 1}</span>` : "";
    const tempBadge = tempActive
      ? `<span class="cp-pool-badge" data-kind="temporary" title="${escapeHtml(temporaryHintText(id, temp, config) || "待设置条件")}">临时 → ${escapeHtml(fallbackLabel(config, temp?.fallback, true))}</span>`
      : "";
    const nameMarkup = renaming
      ? `<div class="cp-account-rename"><input class="cp-account-rename-input" data-cp-rename-input="${escapeHtml(id)}" value="${escapeHtml(state.aliasDraft)}" maxlength="80" placeholder="输入别名（留空恢复真名）" aria-label="账户别名"><span class="cp-account-rename-actions"><button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-cp-rename-save="${escapeHtml(id)}" ${state.aliasSaving === id ? "disabled" : ""}>${state.aliasSaving === id ? "保存中…" : "保存"}</button><button type="button" class="cp-account-button cp-btn-compact" data-cp-rename-cancel ${state.aliasSaving === id ? "disabled" : ""}>取消</button></span></div>`
      : `<div class="cp-account-name-line"><span class="cp-account-name">${escapeHtml(displayName)}</span>${alias ? `<span class="cp-account-inline-real">(${escapeHtml(realName)})</span>` : ""}<button type="button" class="cp-account-pencil" data-cp-rename-start="${escapeHtml(id)}" title="重命名别名" aria-label="重命名别名">${pencilIcon()}</button>${tempBadge}</div>`;
    const metaParts = [];
    if (secondary) metaParts.push(`<span>${escapeHtml(secondary)}</span>`);
    if (account?.plan) metaParts.push(`<span>${escapeHtml(account.plan)}</span>`);
    metaParts.push(`<span class="cp-pool-routing" data-pool-routing="${escapeHtml(id)}">${escapeHtml(poolRoutingInfo(id).text)}</span>`);
    const metaMarkup = metaParts.join('<span class="cp-meta-sep" aria-hidden="true">·</span>');
    const primaryBtn = active
      ? '<span class="cp-account-state" aria-label="当前账户">当前账户</span>'
      : `<button type="button" class="cp-account-button cp-btn-compact" data-cp-switch="${escapeHtml(id)}" ${actionBusy ? "disabled" : ""}>${state.switching === id ? "切换中…" : "切换"}</button>`;
    const assigned = state.poolModels.filter((m) => modelSeats(m).includes(id));
    const modelButton = `<button type="button" class="cp-account-button cp-btn-compact" data-pool-model-account="${escapeHtml(id)}" data-selected="${!!state.modelSelection?.has(id)}" title="${escapeHtml(assigned.map((m) => m.displayName || m.modelId).join("、") || "未分配模型")}" aria-label="为 ${escapeHtml(displayName)} 选择模型" ${poolBusy ? "disabled" : ""}>模型 ${assigned.length}</button>`;
    const moveButton = `<button type="button" class="cp-icon-btn" data-move-account="${escapeHtml(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="移动 ${escapeHtml(displayName)} 到分组" title="移动到分组或未参与" ${poolBusy ? "disabled" : ""}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M8 13h8m-3-3 3 3-3 3"/></svg></button>`;
    const astraButton = `<button type="button" class="cp-icon-btn" data-astra-check="${escapeHtml(id)}" aria-label="快测 ${escapeHtml(displayName)} 的 GPT-6.3 Astra"><svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 2 4 14h7l-1 8 10-12h-7z"/></svg></button>`;
    const actionsMarkup = confirmingDelete
      ? `<button type="button" class="cp-account-button cp-btn-compact" data-danger-solid="true" data-cp-delete-confirm="${escapeHtml(id)}" ${actionBusy ? "disabled" : ""}>${state.deleting === id ? "删除中…" : "确认删除"}</button><button type="button" class="cp-account-button cp-btn-compact" data-cp-delete-cancel ${actionBusy ? "disabled" : ""}>取消</button>`
      : `${modelButton}${primaryBtn}${moveButton}${astraButton}<button type="button" class="cp-icon-btn" data-cp-usage-retry="${escapeHtml(id)}" data-spinning="${usageState?.status === "loading"}" title="刷新此账户额度" aria-label="刷新 ${escapeHtml(displayName)} 额度" ${usageState?.status === "loading" ? "disabled" : ""}>${refreshIcon()}</button><button type="button" class="cp-icon-btn cp-remove" data-cp-delete="${escapeHtml(id)}" title="${active ? "请先切换到其他账户" : "删除已保存账户"}" aria-label="删除 ${escapeHtml(displayName)}" ${active || actionBusy ? "disabled" : ""}>${trashIcon()}</button>`;

    const tempToggle = `<label class="cp-switch-row" title="${tempActive ? "关闭临时状态并自动回到原位置" : "记住当前位置，拖动后达标自动归位"}"><span>${tempActive ? "已启用" : "启用"}</span><span class="cp-toggle" data-tone="amber"><input type="checkbox" data-pool-temp-switch="${escapeHtml(id)}" aria-label="临时加入 ${escapeHtml(displayName)}" ${tempActive ? "checked" : ""} ${poolBusy ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></span></label>`;

    let detailMarkup = "";
    if (open) {
      const healthItems = poolHealthItems(id);
      const healthHtml = healthItems.length
        ? `<div class="cp-pool-health-list">${healthItems.map((item) => `<span class="cp-pool-health" data-kind="${escapeHtml(item.kind)}">${escapeHtml(item.text)}</span>`).join("")}</div>`
        : "";
      detailMarkup = `<div class="cp-acc-detail" data-cp-acc-detail="${escapeHtml(id)}">
        <div class="cp-acc-detail-grid">
          <div class="cp-detail-card">
            ${poolReserveEditor(id, config.accountReserves?.[id], poolBusy || !inPool, inPool)}
            <div class="cp-detail-block">
              <div class="cp-detail-card-title-row"><h4 class="cp-detail-card-title">余额与重置卡</h4></div>
              <div class="cp-account-usage" data-cp-usage-slot="${escapeHtml(id)}">${detailUsageMarkup(usageState, account)}</div>
              ${healthHtml}
            </div>
          </div>
          <div class="cp-detail-card">
            <div class="cp-detail-card-title-row"><h4 class="cp-detail-card-title">临时加入</h4>${tempToggle}</div>
            ${tempActive ? poolTemporaryEditor(id, temp, config, poolBusy) : '<p class="cp-pool-note">开启后记录当前位置，拖动到其他顺位或小组；满足条件或关闭开关后自动回到原位置。</p>'}
          </div>
        </div>
      </div>`;
    }
    return `<div class="cp-acc-row cp-account-row" style="display:block;padding:0" data-record-id="${escapeHtml(id)}" data-active="${active}" data-open="${open}" data-temporary="${tempActive}" data-in-group="${!!groupId}">
      <div class="cp-acc-line" data-drag-account="${escapeHtml(id)}" draggable="${!renaming}" data-cp-row-toggle="${escapeHtml(id)}" role="button" tabindex="0" aria-expanded="${open}" aria-label="${escapeHtml(displayName)}账户详情">
        <div class="cp-acc-lead">${leadSlot}<span class="cp-acc-chev" aria-hidden="true">${chevronIcon()}</span></div>
        <div class="cp-account-main">
          ${nameMarkup}
          <div class="cp-account-meta">${metaMarkup}</div>
        </div>
        <div class="cp-acc-meters" data-cp-meter-slot="${escapeHtml(id)}">${compactMetersMarkup(usageState)}</div>
        <div class="cp-acc-actions">${actionsMarkup}</div>
      </div>
      <div data-astra-result role="status"></div>
      ${detailMarkup}
    </div>`;
  }

  function legacyAccountMarkup(account) {
    const id = String(account?.recordId || "");
    const active = account?.active === true;
    const { realName, alias, displayName, secondary } = accountDisplay(account);
    const usageState = state.usage.get(id);
    const renaming = state.editing === id;
    const confirmingDelete = state.confirmDeleteId === id;
    const nameMarkup = renaming
      ? `<div class="cp-account-rename"><input class="cp-account-rename-input" data-cp-rename-input="${escapeHtml(id)}" value="${escapeHtml(state.aliasDraft)}" maxlength="80" placeholder="输入别名（留空恢复真名）" aria-label="账户别名"><span class="cp-account-rename-actions"><button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-cp-rename-save="${escapeHtml(id)}" ${state.aliasSaving === id ? "disabled" : ""}>${state.aliasSaving === id ? "保存中…" : "保存"}</button><button type="button" class="cp-account-button cp-btn-compact" data-cp-rename-cancel ${state.aliasSaving === id ? "disabled" : ""}>取消</button></span></div>`
      : `<div class="cp-account-name-line"><span class="cp-account-name">${escapeHtml(displayName)}</span>${alias ? `<span class="cp-account-inline-real">(${escapeHtml(realName)})</span>` : ""}<button type="button" class="cp-account-pencil" data-cp-rename-start="${escapeHtml(id)}" title="重命名别名" aria-label="重命名别名">${pencilIcon()}</button>${active ? '<span class="cp-account-badge">当前</span>' : ""}</div>`;
    const actionBusy = state.switching || state.deleting || state.webLoginStarting;
    const astraButton = `<button type="button" class="cp-icon-btn" data-astra-check="${escapeHtml(id)}" aria-label="快测 ${escapeHtml(displayName)} 的 GPT-6.3 Astra"><svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 2 4 14h7l-1 8 10-12h-7z"/></svg></button>`;
    const actionsMarkup = confirmingDelete
      ? `<button type="button" class="cp-account-button cp-btn-compact" data-danger-solid="true" data-cp-delete-confirm="${escapeHtml(id)}" ${actionBusy ? "disabled" : ""}>${state.deleting === id ? "删除中…" : "确认删除"}</button><button type="button" class="cp-account-button cp-btn-compact" data-cp-delete-cancel ${actionBusy ? "disabled" : ""}>取消</button>`
      : `<button type="button" class="cp-account-button cp-btn-compact" data-primary="${!active}" data-cp-switch="${escapeHtml(id)}" ${active || actionBusy ? "disabled" : ""}>${state.switching === id ? "切换中…" : active ? "当前账户" : "切换"}</button><button type="button" class="cp-account-button cp-btn-compact" data-danger="true" data-cp-delete="${escapeHtml(id)}" ${active || actionBusy ? "disabled" : ""} title="${active ? "请先切换到其他账户再删除" : "删除已保存账户"}">${state.deleting === id ? "删除中…" : "删除"}</button>`;
    return `<div class="cp-account-row" data-record-id="${escapeHtml(id)}" data-active="${active}">
      <div class="cp-account-main">
        ${nameMarkup}
        <div class="cp-account-meta">${secondary ? `<span>${escapeHtml(secondary)}</span>` : ""}${account?.plan ? `<span>${escapeHtml(account.plan)}</span>` : ""}</div>
        <div class="cp-account-usage" data-cp-usage-slot="${escapeHtml(id)}">${usageMarkup(usageState, id)}${extrasMarkup(usageState, account)}</div>
      </div>
      <div class="cp-account-row-actions">${actionsMarkup}</div>
    </div>`;
  }

  function usageMarkup(entry, recordId) {
    const loading = !entry || entry.status === "loading";
    const message = loading ? (entry?.usage ? "正在刷新…" : "额度读取中…") : entry.status === "error" ? entry.message || "额度暂不可用" : "";
    const updated = entry?.updatedAt && entry.status !== "ok" ? `上次更新 ${core.formatUtc8DateTime(entry.updatedAt)}` : "";
    const status = state.pool && !state.signedOut ? (message ? `<div class="cp-usage-loading">${escapeHtml(message)}</div>` : "") : `<div class="cp-usage-status"><span class="cp-usage-loading">${escapeHtml([message, updated].filter(Boolean).join(" · "))}</span><button type="button" class="cp-account-button" data-cp-usage-retry="${escapeHtml(recordId)}" ${loading ? "disabled" : ""}>${loading ? "刷新中…" : entry.status === "error" ? "重试" : "刷新额度"}</button></div>`;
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
            <label class="cp-reset-check"><span class="cp-toggle cp-toggle-sm"><input type="checkbox" data-cp-reset-rule="short" data-record-id="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" data-expires-at="${escapeHtml(credit.expires_at || "")}" ${onShort ? "checked" : ""} ${busy || ruleBusy || unsupported ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></span><span>5h 耗尽自动用</span></label>
            <label class="cp-reset-check"><span class="cp-toggle cp-toggle-sm"><input type="checkbox" data-cp-reset-rule="long" data-record-id="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" data-expires-at="${escapeHtml(credit.expires_at || "")}" ${onLong ? "checked" : ""} ${busy || ruleBusy || unsupported ? "disabled" : ""}><span class="cp-toggle-track" aria-hidden="true"></span></span><span>周额度耗尽自动用</span></label>
          </div>${autoHint}`
        : "";
      const actions = confirming
        ? `<button type="button" class="cp-account-button cp-btn-compact" data-primary="true" data-cp-reset-confirm="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" ${busy ? "disabled" : ""}>${panel.busy === id ? "重置中…" : "确认使用"}</button><button type="button" class="cp-account-button cp-btn-compact" data-cp-reset-cancel="${escapeHtml(recordId)}" ${busy ? "disabled" : ""}>取消</button>`
        : `<button type="button" class="cp-account-button cp-btn-compact" data-cp-reset-use="${escapeHtml(recordId)}" data-credit-id="${escapeHtml(id)}" ${busy || unsupported ? "disabled" : ""} title="${unsupported ? "当前套餐不支持这张重置卡" : "立即重置该账户的 5 小时与周额度"}">使用</button>`;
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
      for (const id of state.astraChecks.keys()) if (!ids.has(id)) state.astraChecks.delete(id);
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
    const workers = Math.min(5, queue.length);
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

  function requestDeleteAccount(recordId) {
    if (!recordId || state.switching || state.deleting || state.webLoginStarting) return;
    state.confirmDeleteId = String(recordId);
    state.confirmWebLogin = false;
    setMessage("");
    renderAccounts();
  }

  async function executeDeleteAccount(recordId) {
    if (!recordId || state.switching || state.deleting || state.webLoginStarting) return;
    state.confirmDeleteId = "";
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

  function requestWebLogin() {
    if (state.switching || state.deleting || state.webLoginStarting) return;
    state.confirmWebLogin = true;
    state.confirmDeleteId = "";
    setMessage("");
    renderAccounts();
  }

  async function executeWebLogin() {
    if (state.switching || state.deleting || state.webLoginStarting) return;
    state.confirmWebLogin = false;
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
    state.confirmDeleteId = "";
    state.confirmWebLogin = false;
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
    state.modelSelection = null;
    state.expandedAccounts.clear();
    state.editingGroupId = "";
    state.groupNameDraft = "";
    state.dragPayload = null;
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
          <button type="button" class="cp-account-button cp-btn-compact" data-astra-all hidden>Astra 快测</button>
          <button type="button" class="cp-account-button cp-btn-compact" data-pool-refresh-all hidden title="刷新全部账户额度" aria-label="刷新全部账户额度">${refreshIcon()}<span>刷新额度</span></button>
          <button type="button" class="cp-account-close" aria-label="关闭">${closeIcon()}</button>
        </div>
      </header>
      <div class="cp-account-body" data-cp-body aria-live="polite"></div>
      <footer class="cp-account-footer" data-cp-footer hidden></footer>
    </section>`;
    const dismissMoveMenu = () => {
      overlay.querySelector(".cp-move-menu")?.remove();
      overlay.querySelector('[data-move-account][aria-expanded="true"]')?.setAttribute("aria-expanded", "false");
    };
    overlay.addEventListener("pointerdown", (event) => {
      if (!event.target.closest(".cp-move-menu,[data-move-account]")) dismissMoveMenu();
    });
    overlay.querySelector("[data-cp-body]").addEventListener("scroll", dismissMoveMenu);
    overlay.querySelector("[data-astra-all]").addEventListener("click", () => void checkAstraBatch());
    overlay.querySelector("[data-pool-refresh-all]")?.addEventListener("click", () => refreshAllUsage());
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay || event.target.closest(".cp-account-close")) {
        closeModal();
        return;
      }
    });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (state.confirmDeleteId || state.confirmWebLogin) {
          state.confirmDeleteId = "";
          state.confirmWebLogin = false;
          renderAccounts();
          return;
        }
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
