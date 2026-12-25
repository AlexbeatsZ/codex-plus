(() => {
  "use strict";
  const String = window.String;
  const core = window.__codexPlusCore;
  const VERSION = 38;
  const OBSERVER_KEY = "api";
  const ITEM_ATTR = "data-codex-plus-api-item";
  const TEST_ITEM_ATTR = "data-codex-plus-model-test-item";
  const ACCOUNT_ATTR = "data-codex-plus-account-item";
  const ROOT_ID = "codex-plus-api-modal";
  const TEST_ROOT_ID = "codex-plus-model-test-modal";
  const STYLE_ID = "codex-plus-api-style";
  const state = {
    unsubscribe: null,
    scanQueued: false,
    view: "list",
    providers: [],
    editing: null,
    confirmDeleteId: "",
    models: [],
    loading: false,
    message: "",
    error: false,
    subscription: null,
    subscriptionAccounts: [],
    subscriptionStates: [],
    subscriptionLoaded: false,
    accountUsage: new Map(),
    usageGeneration: 0,
    saveState: { kind: "idle", text: "" },
  };

  if (window.__codexPlusApi?.version === VERSION) { window.__codexPlusApi.install(); return; }
  window.__codexPlusApi?.destroy?.();

  function cableIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 19h1a4 4 0 0 0 0-8h-1"></path><path d="M7 5H6a4 4 0 0 0 0 8h1"></path><line x1="8" x2="16" y1="12" y2="12"></line></svg>`;
  }

  function modelTestIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v14H4z"></path><path d="M8 9h8M8 13h5"></path><path d="m16 17 2 2 3-3"></path></svg>`;
  }

  function closeIcon() {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>`;
  }

  function installStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style"); style.id = STYLE_ID;
    style.textContent = `
      .codex-plus-api-menu-item .cp-api-menu-row { display:flex!important; width:100%!important; min-width:0; flex-direction:row!important; align-items:center!important; gap:8px!important; white-space:nowrap!important; }
      .codex-plus-api-menu-item .cp-api-menu-row svg { flex:0 0 auto; width:16px; height:16px; opacity:.72; }
      .cp-api-overlay { position:fixed; inset:0; z-index:2147483001; display:grid; place-items:center; padding:20px; background:rgba(0,0,0,.56); }
      .cp-api-dialog { --cp-bg:#1f1f20; --cp-surface:#242425; --cp-surface-hover:#2a2a2c; --cp-border:#38383a; --cp-divider:#303032; --cp-text:#f0f0f1; --cp-muted:#9c9ca3; --cp-button:#29292b; --cp-accent:#339cff; --cp-accent-hover:#2d8fe8; width:min(760px,calc(100vw - 28px)); max-height:min(760px,calc(100vh - 28px)); display:flex; flex-direction:column; overflow:hidden; border:1px solid var(--cp-border); border-radius:12px; color:var(--cp-text); background:var(--cp-bg); box-shadow:0 24px 64px rgba(0,0,0,.48); color-scheme:dark; font-family:inherit; }
      .cp-api-header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; padding:20px 20px 12px; }
      .cp-api-title { margin:0; font-size:17px; line-height:24px; font-weight:600; letter-spacing:-.01em; }
      .cp-api-subtitle { margin:2px 0 0; color:var(--cp-muted); font-size:12px; line-height:18px; }
      .cp-api-close { display:grid; flex:0 0 auto; place-items:center; width:28px; height:28px; border:0; border-radius:7px; padding:0; color:var(--cp-muted); background:transparent; cursor:pointer; }
      .cp-api-close:hover { color:var(--cp-text); background:var(--cp-surface-hover); }
      .cp-api-close svg { width:16px; height:16px; }
      .cp-api-body { padding:12px 20px 20px; overflow:auto; }
      .cp-api-toolbar,.cp-api-actions { display:flex; align-items:center; justify-content:space-between; gap:10px; color:var(--cp-muted); font-size:12px; }
      .cp-api-list { overflow:hidden; margin-top:12px; border:1px solid var(--cp-border); border-radius:12px; background:var(--cp-surface); }
      .cp-api-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:12px; border:0; border-bottom:1px solid var(--cp-divider); padding:13px 14px; background:transparent; }
      .cp-api-row:last-child { border-bottom:0; }
      .cp-api-name { font-size:14px; font-weight:600; }
      .cp-api-meta { margin-top:3px; color:var(--cp-muted); font-size:12px; overflow:hidden; text-overflow:ellipsis; }
      .cp-api-button { min-height:30px; border:1px solid var(--cp-border); border-radius:8px; padding:0 11px; color:var(--cp-text); background:var(--cp-button); cursor:pointer; font-size:12px; font-weight:500; }
      .cp-api-button:hover:not(:disabled) { background:var(--cp-surface-hover); }
      .cp-api-button[data-primary="true"] { border-color:var(--cp-accent); background:var(--cp-accent); color:#fff; }
      .cp-api-button[data-primary="true"]:hover:not(:disabled) { border-color:var(--cp-accent-hover); background:var(--cp-accent-hover); }
      .cp-api-button[data-danger="true"] { color:#f87171; }
      .cp-api-button[data-danger="true"]:hover:not(:disabled) { border-color:rgba(248,113,113,.45); background:rgba(248,113,113,.12); }
      .cp-api-button[data-danger-solid="true"] { border-color:#dc2626; background:#dc2626; color:#fff; }
      .cp-api-button[data-danger-solid="true"]:hover:not(:disabled) { border-color:#b91c1c; background:#b91c1c; }
      .cp-api-button:disabled { opacity:.5; cursor:not-allowed; }
      .cp-api-toggle { position:relative; display:inline-flex; flex:0 0 auto; width:34px; height:20px; cursor:pointer; }
      .cp-api-toggle input { position:absolute!important; inset:0; width:100%!important; height:100%!important; margin:0!important; opacity:0; cursor:pointer; z-index:1; }
      .cp-api-toggle-track { display:block; width:100%; height:100%; border-radius:999px; background:#6c6c75; opacity:.72; transition:background-color .14s ease,opacity .14s ease; }
      .cp-api-toggle-track::after { content:""; position:absolute; top:3px; left:3px; width:14px; height:14px; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.3); transition:transform .14s ease; }
      .cp-api-toggle input:checked + .cp-api-toggle-track { background:var(--cp-accent); opacity:1; }
      .cp-api-toggle input:checked + .cp-api-toggle-track::after { transform:translateX(14px); }
      .cp-api-toggle input:focus-visible + .cp-api-toggle-track { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-api-switch-row { display:inline-flex; align-items:center; gap:9px; color:var(--cp-text); font-size:12.5px; cursor:pointer; user-select:none; }
      .cp-api-row-actions { display:flex; align-items:center; gap:6px; flex:0 0 auto; }
      .cp-api-dialog input[type="checkbox"] { appearance:auto; display:inline-block; box-sizing:border-box; flex:0 0 auto; width:16px; height:16px; margin:0 6px 0 0; padding:0; vertical-align:middle; accent-color:var(--cp-accent); cursor:pointer; }
      .cp-api-dialog input[type="checkbox"]:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-api-dialog input[type="checkbox"]:disabled { opacity:.5; cursor:default; }
      .cp-sub-next { padding:12px 14px; border:1px solid var(--cp-border); border-left:3px solid var(--cp-accent); border-radius:8px; font-size:12px; line-height:1.7; background:var(--cp-surface); }
      .cp-sub-next strong { display:block; font-size:15px; font-weight:600; overflow-wrap:anywhere; }
      .cp-sub-count { color:var(--cp-muted); font-weight:400; margin-left:5px; }
      .cp-sub-group .cp-api-list { margin-top:8px; }
      .cp-sub-group > .cp-api-actions { font-size:12px; }
      .cp-api-button:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-sub-row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:11px 12px; border-bottom:1px solid var(--cp-divider); }
      .cp-sub-row:last-child { border-bottom:0; }
      .cp-sub-row[data-temp="true"] { background:rgba(51,156,255,.045); box-shadow:inset 2px 0 0 var(--cp-accent); }
      .cp-sub-row label { flex:1; min-width:0; font-size:12px; overflow-wrap:anywhere; }
      .cp-sub-row-head { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
      .cp-sub-badge { display:inline-flex; align-items:center; border-radius:999px; padding:1px 7px; font-size:10px; line-height:17px; font-weight:600; color:var(--cp-muted); background:rgba(255,255,255,.07); }
      .cp-sub-badge[data-kind="pool"] { color:#8cc9ff; background:rgba(51,156,255,.14); }
      .cp-sub-badge[data-kind="temp"] { color:#7dd3fc; background:rgba(56,189,248,.16); }
      .cp-sub-badge[data-kind="temporary"] { color:#fbbf24; background:rgba(245,158,11,.16); }
      .cp-sub-badge[data-kind="done"] { color:#fcd34d; background:rgba(245,158,11,.15); }
      .cp-sub-note { color:var(--cp-muted); font-size:12px; line-height:1.6; margin:0; }
      .cp-sub-row small { display:block; color:var(--cp-muted); margin-top:4px; }
      .cp-sub-health { display:block; margin-top:4px; font-size:11px; line-height:1.5; color:var(--cp-muted); }
      .cp-sub-health[data-kind="temporary"] { color:#8cc9ff; }
      .cp-sub-health[data-kind="temporary_completed"] { color:#fcd34d; }
      .cp-sub-health[data-kind="error"] { color:#fca5a5; }
      .cp-sub-row .cp-api-button { min-width:32px; padding:0 8px; }
      .cp-sub-row-actions { display:flex; align-items:center; gap:6px; flex:0 0 auto; }
      .cp-sub-usage { flex:0 0 100%; display:grid; gap:5px; padding-left:22px; box-sizing:border-box; }
      .cp-sub-usage-item { display:grid; grid-template-columns:auto minmax(80px,1fr) auto; align-items:center; gap:8px; color:var(--cp-text); font-size:11px; font-variant-numeric:tabular-nums; }
      .cp-sub-usage-track { height:4px; overflow:hidden; border-radius:999px; background:var(--cp-divider); }
      .cp-sub-usage-fill { display:block; height:100%; border-radius:inherit; background:var(--cp-accent); }
      .cp-sub-usage-fill[data-low="true"] { background:#f59e0b; }
      .cp-sub-usage-fill[data-empty="true"] { background:#ef4444; }
      .cp-sub-usage-reset { color:var(--cp-muted); white-space:nowrap; }
      .cp-sub-usage-status { display:flex; align-items:center; flex-wrap:wrap; gap:8px; color:var(--cp-muted); font-size:11px; }
      .cp-sub-temp { flex:0 0 100%; display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; margin-left:22px; padding:8px 10px; border-radius:8px; border:1px solid rgba(51,156,255,.28); background:rgba(51,156,255,.06); box-sizing:border-box; max-width:calc(100% - 22px); }
      .cp-sub-temp-row { flex:0 0 100%; display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; }
      .cp-sub-temp-presets { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
      .cp-sub-temp-preset { min-height:26px!important; padding:0 10px!important; border-radius:999px; font-size:11px; }
      .cp-sub-temp-preset[data-active="true"] { border-color:var(--cp-accent); background:rgba(51,156,255,.22); color:#fff; }
      .cp-sub-row .cp-sub-temp label { display:flex; flex:0 1 auto; align-items:center; gap:6px; color:var(--cp-text); font-size:12px; }
      .cp-sub-temp input { width:78px; min-height:28px; padding:4px 7px; }
      .cp-sub-temp-hint { flex:0 0 100%; color:#8cc9ff; font-size:11px; line-height:1.45; }
      .cp-sub-temp-hint:empty { display:none; }
      .cp-sub-policy { flex:0 0 100%; margin-left:22px; max-width:calc(100% - 22px); box-sizing:border-box; }
      .cp-sub-policy summary { color:var(--cp-muted); font-size:11px; line-height:24px; cursor:pointer; }
      .cp-sub-policy summary:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .cp-sub-policy .cp-sub-temp { margin:5px 0 0; max-width:100%; }
      .cp-sub-policy .cp-sub-reserve { padding:5px 0 0; }
      .cp-sub-row-head { flex-wrap:nowrap; }
      @media(max-width:520px) { .cp-sub-row > label { flex-basis:100%; } .cp-sub-row-actions { margin-left:22px; } }
      .cp-sub-reserve { display:flex; flex:0 0 100%; flex-wrap:wrap; gap:8px 16px; padding-left:22px; box-sizing:border-box; }
      .cp-sub-row .cp-sub-reserve label { display:flex; flex:0 1 auto; align-items:center; gap:6px; color:var(--cp-muted); }
      .cp-sub-reserve input { width:78px; min-height:30px; padding:4px 7px; }
      .cp-api-sub-overview { border-top:1px solid var(--cp-divider); padding:10px 14px 12px; background:rgba(255,255,255,.015); }
      .cp-api-sub-overview-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:8px; color:var(--cp-muted); font-size:11px; }
      .cp-api-sub-overview-title { font-size:12px; font-weight:600; color:var(--cp-text); }
      .cp-api-sub-overview-list { display:grid; gap:8px; }
      .cp-api-sub-card { border:1px solid var(--cp-divider); border-radius:9px; padding:8px 10px; background:var(--cp-bg); display:grid; gap:5px; }
      .cp-api-sub-card-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px; font-size:12px; }
      .cp-api-sub-card-name { font-weight:600; color:var(--cp-text); }
      .cp-api-sub-card .cp-sub-usage { padding-left:0; }
      .cp-api-form { display:grid; gap:12px; }
      .cp-api-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
      .cp-api-field { display:grid; gap:6px; color:var(--cp-text); font-size:12px; }
      .cp-api-input,.cp-api-select { box-sizing:border-box; width:100%; min-height:34px; border:1px solid var(--cp-border); border-radius:8px; padding:7px 9px; color:var(--cp-text); background:#181819; }
      .cp-api-input:focus,.cp-api-select:focus { border-color:var(--cp-accent); outline:0; box-shadow:0 0 0 2px rgba(51,156,255,.16); }
      .cp-api-select { color-scheme:dark; }
      .cp-api-select option { color:var(--cp-text); background:var(--cp-bg); }
      .cp-api-models { max-height:310px; overflow:auto; border:1px solid var(--cp-border); border-radius:10px; background:var(--cp-surface); }
      .cp-api-model { display:grid; grid-template-columns:auto minmax(110px,1fr) minmax(110px,1fr) minmax(100px,.7fr) minmax(120px,.8fr); align-items:center; gap:8px; border:0; border-bottom:1px solid var(--cp-divider); padding:8px 10px; }
      .cp-api-model:last-child { border-bottom:0; }
      .cp-api-model-id { overflow:hidden; text-overflow:ellipsis; color:var(--cp-muted); font:11px ui-monospace,monospace; }
      .cp-api-save-state { display:inline-flex; align-items:center; gap:6px; margin-top:4px; color:var(--cp-muted); font-size:12px; line-height:18px; }
      .cp-api-save-state:empty { display:none; }
      .cp-api-save-state[data-kind="saved"]::before { content:"✓"; color:#4ade80; }
      .cp-api-save-state[data-kind="error"] { color:#fca5a5; }
      html.light .cp-api-save-state[data-kind="error"],html[data-theme="light"] .cp-api-save-state[data-kind="error"] { color:#b91c1c; }
      .cp-api-status { margin-bottom:10px; border:1px solid rgba(51,156,255,.36); border-radius:8px; padding:8px 10px; color:#8cc9ff; background:var(--cp-surface); font-size:12px; }
      .cp-api-status[data-error="true"] { border-color:rgba(248,113,113,.4); color:#fca5a5; }
      .cp-api-empty { margin-top:12px; padding:60px 10px; border:1px solid var(--cp-border); border-radius:12px; color:var(--cp-muted); background:var(--cp-surface); text-align:center; font-size:13px; }
      .cp-api-close:focus-visible,.cp-api-button:focus-visible { outline:2px solid var(--cp-accent); outline-offset:2px; }
      .codex-plus-model-test-menu-item .cp-api-menu-row { display:flex!important; width:100%!important; min-width:0; flex-direction:row!important; align-items:center!important; gap:8px!important; white-space:nowrap!important; }
      .codex-plus-model-test-menu-item .cp-api-menu-row svg { flex:0 0 auto; width:16px; height:16px; opacity:.72; }
      .cp-model-test-dialog { --cp-bg:#1f1f20; --cp-surface:#242425; --cp-surface-hover:#2a2a2c; --cp-border:#38383a; --cp-divider:#303032; --cp-text:#f0f0f1; --cp-muted:#9c9ca3; --cp-button:#29292b; --cp-accent:#339cff; width:min(760px,calc(100vw - 28px)); max-height:min(800px,calc(100vh - 28px)); display:flex; flex-direction:column; overflow:hidden; border:1px solid var(--cp-border); border-radius:12px; color:var(--cp-text); background:var(--cp-bg); box-shadow:0 24px 64px rgba(0,0,0,.48); color-scheme:dark; font-family:inherit; }
      .cp-model-test-body { padding:12px 20px 20px; overflow:auto; }
      .cp-model-test-columns { display:grid; grid-template-columns:minmax(220px,.82fr) minmax(280px,1.18fr); gap:14px; }
      .cp-model-test-source-kind { flex:0 0 auto; min-width:34px; color:var(--cp-accent); font-size:10px; font-weight:700; letter-spacing:.02em; }
      .cp-model-test-note { margin:0 0 14px; color:var(--cp-muted); font-size:12px; line-height:1.6; }
      .cp-model-test-tabs { display:flex; gap:6px; margin-bottom:12px; }
      .cp-model-test-tab { min-height:30px; border:1px solid var(--cp-border); border-radius:8px; padding:0 12px; color:var(--cp-muted); background:var(--cp-button); cursor:pointer; font-size:12px; }
      .cp-model-test-tab[data-active="true"] { border-color:var(--cp-accent); color:#fff; background:var(--cp-accent); }
      .cp-model-test-select { width:100%; min-height:34px; border:1px solid var(--cp-border); border-radius:8px; padding:0 10px; color:var(--cp-text); background:var(--cp-surface); font:inherit; }
      .cp-model-test-section { margin-top:14px; }
      .cp-model-test-section-title { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:8px; color:var(--cp-text); font-size:12px; font-weight:600; }
      .cp-model-test-models { overflow:hidden; border:1px solid var(--cp-border); border-radius:10px; background:var(--cp-surface); }
      .cp-model-test-model { display:flex; align-items:center; gap:9px; min-height:38px; border-bottom:1px solid var(--cp-divider); padding:0 11px; cursor:pointer; }
      .cp-model-test-model:last-child { border-bottom:0; }
      .cp-model-test-model:hover { background:var(--cp-surface-hover); }
      .cp-model-test-model input[type="checkbox"] { appearance:auto!important; -webkit-appearance:checkbox!important; position:static!important; display:inline-block!important; flex:0 0 auto!important; width:16px!important; height:16px!important; min-width:16px!important; min-height:16px!important; margin:0 2px 0 0!important; padding:0!important; opacity:1!important; visibility:visible!important; accent-color:var(--cp-accent); background:initial!important; border:initial!important; cursor:pointer; }
      .cp-model-test-model input[type="checkbox"]:checked { appearance:auto!important; -webkit-appearance:checkbox!important; }
      .cp-model-test-model-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; }
      .cp-model-test-model-id { margin-left:auto; color:var(--cp-muted); font:10px ui-monospace,monospace; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-model-test-empty { border:1px solid var(--cp-border); border-radius:10px; padding:24px 12px; color:var(--cp-muted); background:var(--cp-surface); text-align:center; font-size:12px; }
      .cp-model-test-actions { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:14px; }
      .cp-model-test-status { min-height:18px; color:var(--cp-muted); font-size:12px; line-height:18px; }
      .cp-model-test-status[data-error="true"] { color:#fca5a5; }
      .cp-model-test-results { display:grid; gap:10px; margin-top:16px; }
      .cp-model-test-options { display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin-top:14px; font-size:12px; }
      .cp-model-test-options select { border:1px solid var(--cp-border); background:var(--cp-surface); color:inherit; padding:4px; border-radius:6px; font-size:12px; }
      .cp-model-test-result details { margin-top:6px; line-height:1.6; overflow-wrap:anywhere; }
      .cp-model-test-result summary { cursor:pointer; color:var(--cp-muted); }
      .cp-model-test-result { font-size:12px; border:1px solid var(--cp-border); border-radius:10px; padding:11px 12px; background:var(--cp-surface); }
      .cp-model-test-result-head { display:flex; justify-content:space-between; gap:10px; }
      .cp-model-test-result-title { min-width:0; font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .cp-model-test-result-meta { margin-top:3px; color:var(--cp-muted); font-size:11px; }
      .cp-model-test-probe { display:grid; grid-template-columns:auto minmax(0,1fr); gap:8px 10px; margin-top:9px; padding-top:9px; border-top:1px solid var(--cp-divider); font-size:11px; }
      .cp-model-test-probe-label { color:var(--cp-muted); }
      .cp-model-test-hash { color:var(--cp-muted); font:10px ui-monospace,monospace; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      html.light .cp-model-test-dialog,html[data-theme="light"] .cp-model-test-dialog { --cp-bg:#fff; --cp-surface:#f7f7f8; --cp-surface-hover:#ececef; --cp-border:#dedee1; --cp-divider:#e7e7e9; --cp-text:#202123; --cp-muted:#6e6e75; --cp-button:#fff; color-scheme:light; box-shadow:0 24px 64px rgba(0,0,0,.2); }
      html.light .cp-api-dialog,html[data-theme="light"] .cp-api-dialog { --cp-bg:#fff; --cp-surface:#f7f7f8; --cp-surface-hover:#ececef; --cp-border:#dedee1; --cp-divider:#e7e7e9; --cp-text:#202123; --cp-muted:#6e6e75; --cp-button:#fff; color-scheme:light; box-shadow:0 24px 64px rgba(0,0,0,.2); }
      html.light .cp-api-input,html.light .cp-api-select,html[data-theme="light"] .cp-api-input,html[data-theme="light"] .cp-api-select { background:#fff; }
      html.light .cp-api-select,html[data-theme="light"] .cp-api-select { color-scheme:light; }
      html.light .cp-sub-badge,html[data-theme="light"] .cp-sub-badge { background:rgba(0,0,0,.06); }
      html.light .cp-sub-badge[data-kind="pool"],html[data-theme="light"] .cp-sub-badge[data-kind="pool"] { color:#1d4ed8; background:rgba(59,130,246,.12); }
      html.light .cp-sub-badge[data-kind="temp"],html[data-theme="light"] .cp-sub-badge[data-kind="temp"] { color:#0369a1; background:rgba(14,165,233,.14); }
      html.light .cp-sub-badge[data-kind="temporary"],html[data-theme="light"] .cp-sub-badge[data-kind="temporary"] { color:#b45309; background:rgba(245,158,11,.16); }
      html.light .cp-sub-badge[data-kind="done"],html[data-theme="light"] .cp-sub-badge[data-kind="done"] { color:#b45309; background:rgba(245,158,11,.14); }
      html.light .cp-sub-health[data-kind="temporary"],html[data-theme="light"] .cp-sub-health[data-kind="temporary"],html.light .cp-sub-temp-hint,html[data-theme="light"] .cp-sub-temp-hint { color:#1d4ed8; }
      html.light .cp-sub-temp-preset[data-active="true"],html[data-theme="light"] .cp-sub-temp-preset[data-active="true"] { border-color:var(--cp-accent); background:rgba(51,156,255,.15); color:#1d4ed8; }
      html.light .cp-sub-health[data-kind="temporary_completed"],html[data-theme="light"] .cp-sub-health[data-kind="temporary_completed"] { color:#b45309; }
      html.light .cp-sub-health[data-kind="error"],html[data-theme="light"] .cp-sub-health[data-kind="error"] { color:#b91c1c; }
      html.light .cp-api-sub-overview,html[data-theme="light"] .cp-api-sub-overview { background:rgba(0,0,0,.015); }
      @media(max-width:600px) { .cp-api-overlay{padding:8px}.cp-api-dialog{max-height:calc(100vh - 16px)}.cp-api-grid{grid-template-columns:1fr}.cp-api-model{grid-template-columns:auto 1fr}.cp-api-model-id{grid-column:2}.cp-api-row{grid-template-columns:1fr}.cp-sub-usage-item{grid-template-columns:auto 1fr}.cp-sub-usage-reset{grid-column:1/-1}.cp-model-test-columns{grid-template-columns:1fr} }
    `;
    document.head.appendChild(style);
  }

  const text = core.text;
  const esc = core.escapeHtml;
  const invoke = core.invoke;
  const mutationMayContainMenu = core.mutationMayContainMenu;

  function realApiProviders(providers) {
    return (Array.isArray(providers) ? providers : []).filter((provider) => provider?.kind !== "subscription");
  }

  const modelTestState = {
    apiProviders: [],
    accounts: [],
    effort: 'high',
    rounds: 1,
    reading: false,
    selectedSources: new Set(),
    selectedModels: new Set(),
    loading: true,
    running: false,
    status: "",
    error: false,
    results: [],
    history: [],
    activeJobId: null,
    pollTimer: null,
  };

  function modelTestSourceKey(kind, id) {
    return `${kind}:${id}`;
  }

  function modelTestSourceLabel(source) {
    if (source?.kind === "api") return source.name || "未命名 API";
    return accountLabel(source, false);
  }

  function modelTestSources() {
    const api = modelTestState.apiProviders
      .filter((provider) => provider.enabled !== false)
      .map((provider) => ({
        key: modelTestSourceKey("api", provider.id),
        kind: "api",
        id: provider.id,
        label: modelTestSourceLabel({ ...provider, kind: "api" }),
        models: (provider.models || []).filter((model) => model.visible !== false),
      }));
    const accounts = modelTestState.accounts.map((account) => ({
      key: modelTestSourceKey("account", account.recordId),
      kind: "account",
      id: account.recordId,
      label: modelTestSourceLabel({ ...account, kind: "account" }),
      models: account.models,
    }));
    return [...api, ...accounts].filter((source) => source.id && source.models.length);
  }

  function modelTestToken(value) {
    return String(value || "")
      .trim()
      .toLowerCase()
      .replace(/^codex[\/\s]+/, "")
      .replace(/[\s-]+/g, "");
  }

  function modelTestAliases(model) {
    return new Set([model?.modelId, model?.displayName].map(modelTestToken).filter(Boolean));
  }

  function modelTestMatchingModel(models, candidate) {
    const candidateAliases = modelTestAliases(candidate);
    return models.find((model) => {
      const aliases = modelTestAliases(model);
      return [...candidateAliases].some((alias) => aliases.has(alias));
    });
  }

  function modelTestCommonModels() {
    const sources = modelTestSources().filter((source) => modelTestState.selectedSources.has(source.key));
    if (!sources.length) return [];
    const first = sources[0];
    const account = sources.find((source) => source.kind === "account");
    const result = [];
    const seen = new Set();
    for (const candidate of first.models) {
      const key = modelTestToken(candidate.modelId || candidate.displayName);
      if (!key || seen.has(key)) continue;
      const matches = { [first.key]: candidate };
      let available = true;
      for (const source of sources.slice(1)) {
        const match = modelTestMatchingModel(source.models, candidate);
        if (!match) {
          available = false;
          break;
        }
        matches[source.key] = match;
      }
      if (!available) continue;
      seen.add(key);
      const display = account ? matches[account.key] : candidate;
      result.push({
        key,
        modelId: display.modelId,
        displayName: display.displayName || display.modelId,
        matches,
      });
    }
    return result;
  }

  function fingerprintProbability(value) {
    if (!Number.isFinite(value)) return "—";
    if (value > 0.9999 && value < 1) return ">99.99%";
    if (value > 0 && value < 0.0001) return "<0.01%";
    return (value * 100).toFixed(2) + "%";
  }

  function modelTestResultMarkup(result) {
    const probes = result.probes || [];
    const fp = result.dubiasFingerprint || {};
    const rounds = fp.rounds || [];
    const reported = [...new Set(probes.map(p => p.reportedModel).filter(Boolean))].join("、");
    const state = {ok: "完成", partial: "部分完成", failed: "失败", skipped: "已跳过"}[result.status] || "未完成";
    const reasons = {NOT_MODEL: "数字序列异常", INSUFFICIENT: "有效样本不足", NO_MAJORITY: "没有候选获得过半轮次支持", PARTIAL: "部分样本排名"};
    const formatCandidate = (c) => c.probability != null && Number.isFinite(Number(c.probability))
      ? `${c.model} ${fingerprintProbability(c.probability)}`
      : Number.isFinite(Number(c.score))
        ? `${c.model} (分 ${Number(c.score).toFixed(3)})`
        : c.model;
    let verdict = reasons[fp.status] || "未完成评分";
    if (!rounds.length && !("effort" in result)) {
      verdict = "旧版记录" + (fp.model ? ` · 当时首选 ${fp.model}` : "");
    } else if (fp.model && rounds.length) {
      const first = rounds[0];
      const topProb = first.candidates?.[0]?.probability;
      const confidence = rounds.length === 1
        ? (topProb != null && Number.isFinite(Number(topProb))
            ? `库内概率 ${fingerprintProbability(topProb)}`
            : `部分样本（${Number(first.usedProbes ?? result.successfulProbes ?? 0)}/3 条有效，未校准概率）`)
        : `${fp.hits}/${fp.scoredRounds || rounds.length} 轮首选${fp.partial ? "（含部分样本）" : ""}`;
      const stability = fp.partial ? "样本不足 3 条" : (fp.stable ? "排名稳定" : "排名对样本敏感");
      verdict = `指纹首选 ${fp.model} · ${confidence} · ${fp.expectedModelMatch ? "与请求一致" : "与请求不一致"} · ${stability}`;
    }
    const detail = rounds.map((round, i) => {
      const ranking = (round.candidates || []).map(formatCandidate).join(" · ");
      const partialNote = round.partial ? `（${Number(round.usedProbes ?? 0)}/3 有效）` : "";
      const drop = Array.isArray(round.dropOne) && round.dropOne.some(Boolean)
        ? `<div>依次去掉一条后的首选 · ${esc(round.dropOne.filter((_, idx) => round.probes?.[idx]?.valid !== false).map(m => m || "无排名").join(" / "))}</div>`
        : "";
      return `<div class="cp-model-test-result-meta">第 ${i+1} 轮${partialNote} · ${esc(ranking || reasons[round.status] || "无排名")}</div>${drop}`;
    }).join("");
    const stats = probes.map((p, i) => `<div class="cp-model-test-probe"><span>探针 ${i+1}</span>
      <span>${esc(p.message || `${Number(p.validNumbers || 0)} 个有效数字 · ${Number(p.uniqueNumbers || 0)} 个不同数字`)} · ${Number(p.latencyMs || 0)} ms</span></div>`).join("");
    return `<article class="cp-model-test-result">
      <div class="cp-model-test-result-head"><div class="cp-model-test-result-title">${esc(result.label || result.modelId)}</div><span>${state}</span></div>
      <div class="cp-model-test-result-meta">请求 ${esc(result.modelId)}${result.effort ? " · " + esc(result.effort) : ""} · 返回 ${esc(reported || "未提供型号")} · ${Number(result.successfulProbes || 0)}/${rounds.length * 3 || probes.length} 条有效</div>
      ${["failed","skipped"].includes(result.status) ? "" : `<div>${esc(verdict)}</div>`}
      ${result.message ? `<div class="cp-model-test-status" data-error="true">${esc(result.message)}</div>` : ""}
      ${stats ? `<details><summary>查看探针${rounds.length ? `与候选排名（Dubias · ${Number(fp.bankSize)} 个模型）` : ""}</summary>${detail}${stats}</details>` : ""}
    </article>`;
  }

  function historyRow(entry) {
    const date = new Date(Number(entry.completedAt)).toLocaleString();
    const id = esc(entry.jobId);
    return `<div class="cp-model-test-actions"><span class="cp-model-test-result-meta">${esc(date)} · ${Number(entry.targetCount)} 个组合 · ${entry.rounds ? Number(entry.rounds)+" 轮" : "旧版记录"}</span>
      <div><button class="cp-api-button" data-test-detail="${id}">查看</button>
      ${entry.canRescore ? `<button class="cp-api-button" data-test-rescore="${id}">离线重算</button>` : ""}</div></div>`;
  }

  async function readModelTest(jobId, rescore) {
    if (modelTestState.reading) return;
    const modal = document.getElementById(TEST_ROOT_ID);
    modelTestState.reading = true;
    modelTestState.status = rescore ? "正在离线重算…" : "正在读取历史记录…";
    modelTestState.error = false;
    renderModelTestBody();
    try {
      const job = await invoke(rescore ? "/model-test/rescore" : "/model-test/detail", {jobId}, {timeoutMs: 100000});
      if (!modal.isConnected) return;
      modelTestState.results = job.result.results || [];
      modelTestState.error = !!job.result.scoreError;
      modelTestState.status = job.result.scoreError || `${new Date(Number(job.completedAt)).toLocaleString()} · ${rescore ? "离线重算完成，原记录已保留" : "历史结果"}`;
    } catch (error) {
      if (!modal.isConnected) return;
      modelTestState.error = true;
      modelTestState.status = error?.message || "历史记录读取失败";
    } finally {
      if (modal.isConnected) {
        modelTestState.reading = false;
        renderModelTestBody();
        modal.querySelector("[data-test-status]")?.scrollIntoView?.({block:"nearest"});
      }
    }
  }

  function renderModelTestBody() {
    const root = document.querySelector(`#${TEST_ROOT_ID} [data-model-test-body]`);
    if (!root) return;
    const sources = modelTestSources();
    const commonModels = modelTestCommonModels();
    const commonKeys = new Set(commonModels.map((model) => model.key));
    for (const key of [...modelTestState.selectedModels]) {
      if (!commonKeys.has(key)) modelTestState.selectedModels.delete(key);
    }
    const sourceRows = sources.length ? sources.map((source) => `<label class="cp-model-test-model cp-model-test-source"><input type="checkbox" data-test-source="${esc(source.key)}" ${modelTestState.selectedSources.has(source.key) ? "checked" : ""}><span class="cp-model-test-source-kind">${source.kind === "api" ? "API" : "账户"}</span><span class="cp-model-test-model-name" title="${esc(source.label)}">${esc(source.label)}</span><span class="cp-model-test-model-id">${source.models.length} 个模型</span></label>`).join("") : '<div class="cp-model-test-empty">没有可用的 API 或账户。</div>';
    const modelRows = commonModels.length ? commonModels.map((model) => `<label class="cp-model-test-model"><input type="checkbox" data-test-model="${esc(model.key)}" ${modelTestState.selectedModels.has(model.key) ? "checked" : ""}><span class="cp-model-test-model-name">${esc(model.displayName || model.modelId)}</span><span class="cp-model-test-model-id">${esc(model.modelId)}</span></label>`).join("") : '<div class="cp-model-test-empty">请选择至少一个来源。这里只显示所有已选来源都能匹配的模型，匹配默认模型名或自定义别名均可。</div>';
    const targetCount = modelTestState.selectedSources.size * modelTestState.selectedModels.size;
    const combinations = targetCount * modelTestState.rounds;
    const overLimit = combinations > 64;
    const locked = modelTestState.running || modelTestState.reading;
    const historyMarkup = modelTestState.history.length ? `<section class="cp-model-test-section">
      <div class="cp-model-test-section-title"><span>历史结果</span><span>最近 ${modelTestState.history.length} 次</span></div>
      ${modelTestState.history.map(historyRow).join("")}</section>` : "";
    const options = `<div class="cp-model-test-options">
      <label>账户推理强度 <select data-test-effort ${locked ? "disabled" : ""}>${["high","low"].map(v => `<option value="${v}" ${modelTestState.effort === v ? "selected" : ""}>${v}</option>`).join("")}</select></label>
      <label>轮数 <select data-test-rounds ${locked ? "disabled" : ""}>${[1,3,5,10].map(n => `<option ${modelTestState.rounds === n ? "selected" : ""}>${n}</option>`).join("")}</select></label>
      <span>${overLimit ? "来源 × 模型 × 轮数不能超过 64" : `每轮 3 条 · 最多 ${combinations * 3} 条探针`}</span></div>`;
    root.innerHTML = `<p class="cp-model-test-note">只显示所选来源共有的模型。测试直接使用所选账户，可能消耗保留额度。外接 API 按各自协议请求。关闭窗口后测试仍在后台运行。最近 50 次结果和完整探针回答保存在本机。</p>
      ${modelTestState.loading ? '<div class="cp-model-test-empty">正在读取可测试来源…</div>' : `<div class="cp-model-test-columns"><section class="cp-model-test-section"><div class="cp-model-test-section-title"><span>来源（可多选）</span><span>${modelTestState.selectedSources.size} 个已选</span></div><div class="cp-model-test-models">${sourceRows}</div><div class="cp-model-test-actions"><button type="button" class="cp-api-button" data-test-select-sources>全选</button><button type="button" class="cp-api-button" data-test-clear-sources>清空</button></div></section><section class="cp-model-test-section"><div class="cp-model-test-section-title"><span>共同模型（可多选）</span><span>${modelTestState.selectedModels.size}/${commonModels.length} 个已选</span></div><div class="cp-model-test-models">${modelRows}</div><div class="cp-model-test-actions"><button type="button" class="cp-api-button" data-test-select-all>全选</button><button type="button" class="cp-api-button" data-test-clear>清空</button></div></section></div>${options}`}
      <div class="cp-model-test-actions"><div class="cp-model-test-status" data-test-status data-error="${modelTestState.error}">${esc(modelTestState.status)}</div>
      <button type="button" class="cp-api-button" data-primary="true" data-test-run ${!targetCount || overLimit || locked || modelTestState.loading ? "disabled" : ""}>${modelTestState.running ? "后台测试中…" : "开始测试"}</button></div>
      ${modelTestState.results.length ? `<div class="cp-model-test-results"><p class="cp-model-test-note">库内概率只表示当前档案中的相对匹配度。指纹差异无法单独证明模型降级。</p>${modelTestState.results.map(modelTestResultMarkup).join("")}</div>` : ""}
      ${historyMarkup}`;
    root.querySelectorAll("[data-test-detail],[data-test-rescore]").forEach(button => {
      button.disabled = locked;
      button.addEventListener("click", () => void readModelTest(button.dataset.testDetail || button.dataset.testRescore, !!button.dataset.testRescore));
    });
    root.querySelector("[data-test-effort]")?.addEventListener("change", e => {
      modelTestState.effort = e.target.value;
    });
    root.querySelector("[data-test-rounds]")?.addEventListener("change", e => {
      modelTestState.rounds = Number(e.target.value);
      renderModelTestBody();
    });
    root.querySelectorAll("[data-test-source]").forEach((input) => input.addEventListener("change", () => {
      if (input.checked) modelTestState.selectedSources.add(input.dataset.testSource);
      else modelTestState.selectedSources.delete(input.dataset.testSource);
      modelTestState.status = "";
      renderModelTestBody();
    }));
    root.querySelectorAll("[data-test-model]").forEach((input) => input.addEventListener("change", () => {
      if (input.checked) modelTestState.selectedModels.add(input.dataset.testModel);
      else modelTestState.selectedModels.delete(input.dataset.testModel);
      renderModelTestBody();
    }));
    root.querySelector("[data-test-select-sources]")?.addEventListener("click", () => {
      sources.forEach((source) => modelTestState.selectedSources.add(source.key));
      renderModelTestBody();
    });
    root.querySelector("[data-test-clear-sources]")?.addEventListener("click", () => {
      modelTestState.selectedSources.clear();
      modelTestState.selectedModels.clear();
      renderModelTestBody();
    });
    root.querySelector("[data-test-select-all]")?.addEventListener("click", () => {
      commonModels.forEach((model) => modelTestState.selectedModels.add(model.key));
      renderModelTestBody();
    });
    root.querySelector("[data-test-clear]")?.addEventListener("click", () => {
      modelTestState.selectedModels.clear();
      renderModelTestBody();
    });
    root.querySelector("[data-test-run]")?.addEventListener("click", () => void runModelTest());
  }

  async function loadModelTestSources(modal) {
    modelTestState.loading = true;
    renderModelTestBody();
    try {
      const [providers, subscription, accounts, history] = await Promise.all([
        invoke("/api-providers/list", {}),
        invoke("/api-providers/subscription/get", {}),
        invoke("/accounts/list", {}),
        invoke("/model-test/history", {}),
      ]);
      if (!modal.isConnected) return;
      modelTestState.apiProviders = (providers.providers || []).filter((provider) => provider.kind !== "subscription");
      const assignments = subscription.config?.modelAccounts || {};
      modelTestState.accounts = (accounts.accounts || subscription.accounts || []).map((account) => ({
        ...account,
        models: (subscription.config?.models || []).filter((model) =>
          model.visible !== false && (!Object.hasOwn(assignments, model.modelId) || assignments[model.modelId].includes(account.recordId))),
      }));
      modelTestState.history = Array.isArray(history.history) ? history.history : [];
      const running = Array.isArray(history.running) ? history.running[0] : null;
      if (running?.jobId) {
        modelTestState.activeJobId = running.jobId;
        modelTestState.running = true;
        pollModelTest(running.jobId);
      }
      modelTestState.loading = false;
      modelTestState.status = "";
      renderModelTestBody();
    } catch (error) {
      if (!modal.isConnected) return;
      modelTestState.loading = false;
      modelTestState.error = true;
      modelTestState.status = error?.message || "无法读取可测试来源";
      renderModelTestBody();
    }
  }

  function pollModelTest(jobId) {
    clearTimeout(modelTestState.pollTimer);
    const modal = document.getElementById(TEST_ROOT_ID);
    const current = () => modal?.isConnected && jobId === modelTestState.activeJobId;
    let failures = 0;
    const check = async () => {
      if (!current()) return;
      try {
        const job = await invoke("/model-test/status", {jobId});
        if (!current()) return;
        if (job.state === "running") {
          failures = 0;
          modelTestState.status = `后台测试中 · 已处理 ${Number(job.done || 0)}/${Number(job.total || 0)} 条（含跳过）`;
          modal.querySelector("[data-test-status]").textContent = modelTestState.status;
          modelTestState.pollTimer = setTimeout(check, 1000);
          return;
        }
        modelTestState.running = false;
        modelTestState.activeJobId = null;
        modelTestState.results = job.result?.results || [];
        const warning = [job.result?.message, job.result?.scoreError, job.warning].filter(Boolean).join(" · ");
        modelTestState.error = !!warning || job.state !== "completed";
        modelTestState.status = warning || (modelTestState.error ? "后台模型测试失败" : `测试完成，共 ${modelTestState.results.length} 个组合。`);
        renderModelTestBody();
        const history = await invoke("/model-test/history", {});
        if (modal.isConnected && Array.isArray(history.history)) {
          modelTestState.history = history.history;
          renderModelTestBody();
        }
      } catch (error) {
        if (!current()) return;
        if (++failures < 3) {
          modelTestState.pollTimer = setTimeout(check, 1500);
          return;
        }
        modelTestState.status = "无法确认后台进度，请重新打开模型测试查看。";
        modelTestState.error = true;
        renderModelTestBody();
      }
    };
    void check();
  }

  async function runModelTest() {
    const modal = document.getElementById(TEST_ROOT_ID);
    const sources = modelTestSources().filter((source) => modelTestState.selectedSources.has(source.key));
    const models = modelTestCommonModels().filter((model) => modelTestState.selectedModels.has(model.key));
    if (modelTestState.running || modelTestState.reading || sources.length * models.length * modelTestState.rounds > 64) return;
    if (!sources.length) {
      modelTestState.error = true;
      modelTestState.status = "请至少选择一个账户或 API 来源。";
      renderModelTestBody();
      return;
    }
    if (!models.length) {
      modelTestState.error = true;
      modelTestState.status = "请至少选择一个共同模型。";
      renderModelTestBody();
      return;
    }
    modelTestState.running = true;
    modelTestState.results = [];
    modelTestState.error = false;
    const combinationCount = sources.length * models.length;
    modelTestState.status = `正在测试 ${combinationCount} 个来源 × 模型组合，每组 ${modelTestState.rounds} 轮，每轮 3 条探针…`;
    renderModelTestBody();
    const targets = [];
    for (const source of sources) {
      for (const model of models) {
        const matched = model.matches[source.key];
        if (!matched) continue;
        targets.push(source.kind === "api" ? {
          kind: "api", key: `${source.key}:${matched.modelId}`, providerId: source.id, modelId: matched.modelId,
          label: `${source.label} · ${matched.displayName || matched.modelId}`,
        } : {
          kind: "account", key: `${source.key}:${matched.modelId}`, recordId: source.id, modelId: matched.modelId,
          label: `${source.label} · ${matched.displayName || matched.modelId}`,
        });
      }
    }
    try {
      const result = await invoke("/model-test/start", {
        targets, probeCount: 3, effort: modelTestState.effort, rounds: modelTestState.rounds,
      });
      if (!modal.isConnected) return;
      if (!result?.jobId) throw new Error("未收到任务编号，请重新打开窗口检查后台任务。");
      modelTestState.activeJobId = result.jobId;
      modelTestState.status = "后台测试已启动，关闭窗口不会取消。";
      renderModelTestBody();
      pollModelTest(result.jobId);
    } catch (error) {
      if (!modal.isConnected) return;
      modelTestState.error = true;
      modelTestState.status = error?.message || "模型测试失败";
      modelTestState.running = false;
      renderModelTestBody();
    }
  }

  function closeModelTest() {
    clearTimeout(modelTestState.pollTimer);
    modelTestState.running = false;
    modelTestState.reading = false;
    modelTestState.activeJobId = null;
    document.getElementById(TEST_ROOT_ID)?.remove();
  }

  function openModelTest() {
    closeModelTest();
    installStyle();
    modelTestState.selectedSources.clear();
    modelTestState.selectedModels.clear();
    modelTestState.results = [];
    modelTestState.loading = true;
    modelTestState.status = "";
    modelTestState.error = false;
    const overlay = document.createElement("div");
    overlay.id = TEST_ROOT_ID;
    overlay.className = "cp-api-overlay";
    overlay.innerHTML = `<section class="cp-model-test-dialog" role="dialog" aria-modal="true" aria-labelledby="cp-model-test-title"><header class="cp-api-header"><div><h2 class="cp-api-title" id="cp-model-test-title">模型测试</h2><div class="cp-api-subtitle">模型指纹探测</div></div><button type="button" class="cp-api-close" aria-label="关闭">${closeIcon()}</button></header><div class="cp-model-test-body" data-model-test-body></div></section>`;
    overlay.addEventListener("click", (event) => { if (event.target === overlay || event.target.closest(".cp-api-close")) closeModelTest(); });
    overlay.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault(); closeModelTest(); } });
    document.body.appendChild(overlay);
    renderModelTestBody();
    void loadModelTestSources(overlay);
  }

  function createItem(template) {
    const item = template.cloneNode(false); item.removeAttribute("id"); item.removeAttribute("aria-haspopup"); item.removeAttribute("data-state");
    item.setAttribute(ITEM_ATTR, "true"); item.setAttribute("role", "menuitem"); item.setAttribute("aria-label", "API 接入"); item.tabIndex = -1; item.classList.add("codex-plus-api-menu-item");
    item.innerHTML = `<div class="cp-api-menu-row">${cableIcon()}<div>API 接入</div></div>`;
    item.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); openModal(); }, true);
    return item;
  }

  function createModelTestItem(template) {
    const item = template.cloneNode(false); item.removeAttribute("id"); item.removeAttribute("aria-haspopup"); item.removeAttribute("data-state");
    item.setAttribute(TEST_ITEM_ATTR, "true"); item.setAttribute("role", "menuitem"); item.setAttribute("aria-label", "模型测试"); item.tabIndex = -1; item.classList.add("codex-plus-model-test-menu-item");
    item.innerHTML = `<div class="cp-api-menu-row">${modelTestIcon()}<div>模型测试</div></div>`;
    item.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); openModelTest(); }, true);
    return item;
  }

  function scan() {
    for (const { parent, settings: item } of core.profileMenus()) {
      let api = parent.querySelector(`:scope > [${ITEM_ATTR}]`);
      if (!api) {
        api = createItem(item); const account = parent.querySelector(`:scope > [${ACCOUNT_ATTR}]`);
        if (account) parent.insertBefore(api, account); else item.insertAdjacentElement("afterend", api);
      }
      if (!parent.querySelector(`:scope > [${TEST_ITEM_ATTR}]`)) {
        const modelTest = createModelTestItem(item);
        api.insertAdjacentElement("afterend", modelTest);
      }
    }
  }

  function queueScan(records) {
    if ((records && !mutationMayContainMenu(records)) || state.scanQueued) return;
    state.scanQueued = true;
    queueMicrotask(() => {
      state.scanQueued = false;
      scan();
    });
  }

  // 自动保存：每次改动后排队保存，输入框防抖，保存串行执行且保存中的新改动会在完成后再存一次。
  function createAutosave(run) {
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
        setSaveState("pending", "有改动，即将自动保存…");
        timer = setTimeout(() => void execute(), delay);
      },
      flush() { return timer ? execute() : running || Promise.resolve(); },
      cancel() { if (timer) clearTimeout(timer); timer = null; },
    };
  }

  const TYPING_DELAY = 700;
  const providerAutosave = createAutosave(saveProviderNow);

  function updateModelStatus() {
    const node = document.querySelector(`#${ROOT_ID} [data-api-model-status]`);
    if (!node) return;
    const pending = window.__codexPlusModelRouting?.pendingModels?.() || [];
    const text = pending.length ? `等待 Codex 加载模型能力（${pending.length}）。同步完成前暂不可用。` : "";
    if (node.textContent !== text) node.textContent = text;
    node.title = pending.map(model => model.displayName).join("、");
  }

  function setSaveState(kind, textValue = "") {
    const labels = { saving: "正在保存…", saved: "已自动保存" };
    state.saveState = { kind, text: textValue || labels[kind] || "" };
    const node = document.querySelector(`#${ROOT_ID} [data-api-save-state]`);
    if (node) { node.dataset.kind = kind; node.textContent = state.saveState.text; }
  }

  function status() { return state.message ? `<div class="cp-api-status" data-error="${state.error}">${esc(state.message)}</div>` : ""; }
  let viewGeneration = 0;
  function currentView() {
    const generation = viewGeneration;
    return () => generation === viewGeneration && !!body();
  }
  function accountLabel(account, includeEmail = true) {
    if (!account) return "账户已删除，请移出";
    const email = String(account.email || "").trim().toLowerCase();
    const namePart = (value) => {
      const part = String(value || "").trim();
      return part.toLowerCase() === email ? "" : part;
    };
    const alias = namePart(account.alias);
    const realName = namePart(account.name);
    const base = alias && realName ? `${alias} (${realName})` : alias || realName;
    if (!includeEmail) return base || "未命名账户";
    return [base, account.email].filter(Boolean).join(" · ") || "ChatGPT 账户";
  }
  function body() { return document.querySelector(`#${ROOT_ID} [data-api-body]`); }

  function usageWindows(usage) {
    const limits = usage?.rate_limit || usage?.rateLimit || {};
    return [limits.primary_window || limits.primaryWindow, limits.secondary_window || limits.secondaryWindow].filter(Boolean);
  }

  function remainingPercent(windowValue) {
    const value = windowValue?.used_percent ?? windowValue?.usedPercent;
    if (value == null || value === "" || !Number.isFinite(Number(value))) return null;
    return 100 - Math.max(0, Math.min(100, Number(value)));
  }

  function windowKind(windowValue) {
    const seconds = Number(windowValue?.limit_window_seconds ?? windowValue?.limitWindowSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return seconds <= 86400 ? "short" : "long";
  }

  function windowLabel(windowValue) {
    const seconds = Number(windowValue?.limit_window_seconds ?? windowValue?.limitWindowSeconds);
    if (seconds && seconds <= 6 * 3600) return "5 小时额度";
    if (seconds && seconds >= 6 * 24 * 3600) return "周额度";
    return "额度窗口";
  }

  function currentRemaining(recordId, kind) {
    const entry = state.accountUsage.get(String(recordId));
    if (!entry?.usage) return null;
    for (const windowValue of usageWindows(entry.usage)) {
      if (windowKind(windowValue) === kind) return remainingPercent(windowValue);
    }
    return null;
  }

  function currentResetAt(recordId, kind) {
    const entry = state.accountUsage.get(String(recordId));
    if (!entry?.usage) return null;
    for (const windowValue of usageWindows(entry.usage)) {
      if (windowKind(windowValue) === kind) {
        const resetAt = Number(windowValue.reset_at ?? windowValue.resetAt);
        return Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null;
      }
    }
    return null;
  }

  function hasTemporaryCondition(temp) {
    return temp?.weeklyRemainingPercent != null
      || temp?.shortTermPercent != null
      || temp?.longTermPercent != null
      || temp?.durationMinutes != null
      || temp?.untilReset === "short"
      || temp?.untilReset === "long"
      || (Array.isArray(temp?.timeRanges) && temp.timeRanges.length > 0);
  }

  function isTemporary(config, id) {
    return !!config?.accountOrder?.includes(id)
      && Object.prototype.hasOwnProperty.call(config?.accountTemporary || {}, id);
  }

  function normalizeSubscriptionConfig(config, accounts = []) {
    const validIds = new Set((accounts || []).map((account) => String(account.recordId)));
    const filterMap = (map) => Object.fromEntries(Object.entries(map || {}).filter(([id]) => validIds.has(id)));
    const uniqueValid = (values) => {
      const seen = new Set();
      return (Array.isArray(values) ? values : []).map(String).filter((id) => {
        if (!validIds.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    };
    const accountOrder = uniqueValid(config?.accountOrder);
    const orderSet = new Set(accountOrder);
    const accountPriority = uniqueValid(config?.accountPriority).filter((id) => orderSet.has(id));
    const poolSlots = [];
    const seenAccounts = new Set();
    const seenGroups = new Set();
    for (const raw of Array.isArray(config?.poolSlots) ? config.poolSlots : []) {
      if (raw?.kind === "account") {
        const id = String(raw.recordId || "");
        if (validIds.has(id) && !seenAccounts.has(id)) {
          seenAccounts.add(id);
          poolSlots.push({ kind: "account", recordId: id });
        }
      } else if (raw?.kind === "group") {
        const id = String(raw.id || "").trim();
        if (!id || seenGroups.has(id)) continue;
        seenGroups.add(id);
        const members = [];
        for (const member of Array.isArray(raw.members) ? raw.members : []) {
          const memberId = String(member);
          if (validIds.has(memberId) && !seenAccounts.has(memberId)) {
            seenAccounts.add(memberId);
            members.push(memberId);
          }
        }
        poolSlots.push({ kind: "group", id, name: String(raw.name || "自动分配组").trim() || "自动分配组", members });
      }
    }
    return {
      enabled: config?.enabled === true,
      autoActivate: config?.autoActivate === true,
      accountOrder,
      accountPriority,
      poolSlots,
      accountPriorityExit: filterMap(config?.accountPriorityExit),
      forcePriority: config?.forcePriority === true,
      models: (config?.models || []).map((model) => ({ ...model })),
      proxyUrl: String(config?.proxyUrl || ""),
      accountReserves: filterMap(config?.accountReserves),
      accountTemporary: filterMap(config?.accountTemporary),
    };
  }

  function anyUsageLoading() {
    for (const entry of state.accountUsage.values()) {
      if (entry?.status === "loading") return true;
    }
    return false;
  }

  function accountUsageMarkup(recordId) {
    const entry = state.accountUsage.get(String(recordId));
    const loading = entry?.status === "loading";
    const windows = entry?.usage ? usageWindows(entry.usage) : [];
    const bars = windows.map((windowValue) => {
      const remaining = remainingPercent(windowValue);
      if (remaining == null) return '<div class="cp-sub-usage-status"><span>额度剩余未知</span></div>';
      const resetAt = Number(windowValue.reset_at ?? windowValue.resetAt);
      const reset = core.formatUtc8Reset(resetAt);
      const fillAttrs = remaining <= 0 ? 'data-empty="true"' : remaining <= 20 ? 'data-low="true"' : "";
      return `<div class="cp-sub-usage-item"><span>${esc(windowLabel(windowValue))} · 剩余 ${remaining.toFixed(0)}%</span><span class="cp-sub-usage-track"><span class="cp-sub-usage-fill" ${fillAttrs} style="width:${remaining}%"></span></span><span class="cp-sub-usage-reset">${reset ? `重置 ${esc(reset)}` : ""}</span></div>`;
    }).join("");
    let footer = "";
    if (loading) {
      footer = `<div class="cp-sub-usage-status"><span>${windows.length ? "正在刷新额度…" : "额度读取中…"}</span></div>`;
    } else if (entry?.status === "error") {
      const updated = entry.updatedAt ? `上次更新 ${core.formatUtc8DateTime(entry.updatedAt)}` : "";
      const textValue = [entry.message || "额度暂不可用", updated].filter(Boolean).join(" · ");
      footer = `<div class="cp-sub-usage-status"><span>${esc(textValue)}</span><button type="button" class="cp-api-button" data-sub-usage-retry="${esc(recordId)}">重试</button></div>`;
    } else if (!windows.length) {
      footer = `<div class="cp-sub-usage-status"><span>${entry ? "额度信息暂不可用" : "额度待读取"}</span><button type="button" class="cp-api-button" data-sub-usage-retry="${esc(recordId)}">读取</button></div>`;
    }
    return `${bars}${footer}${accountExtrasMarkup(entry?.usage, recordId)}`;
  }

  function accountExtrasMarkup(usage, recordId) {
    if (!usage) return "";
    const parts = [];
    const credits = usage.credits;
    if (credits?.unlimited === true) parts.push("余额 不限");
    else if (credits && Number.isFinite(Number(credits.balance))) parts.push(`余额 ${Number(credits.balance).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} credits`);
    const resets = Number(usage.rate_limit_reset_credits?.available_count);
    if (Number.isFinite(resets)) parts.push(`重置卡 ${resets} 张`);
    if (!parts.length) return "";
    return `<div class="cp-sub-usage-status" data-sub-usage-extras><span>${esc(parts.join(" · "))}</span></div>`;
  }

  function priorityExitHintText(id, exit) {
    const parts = [];
    if (exit?.weeklyRemainingPercent != null) parts.push(`周剩余 ≤ ${exit.weeklyRemainingPercent}% 后恢复自动分配`);
    if (exit?.durationMinutes != null && Number.isFinite(Number(exit.durationMinutes))) {
      parts.push(`限时 ${Number(exit.durationMinutes)} min 后恢复自动`);
    }
    if (exit?.untilReset === "long") {
      const resetAt = currentResetAt(id, "long");
      parts.push(resetAt
        ? `周额度刷新（${core.formatUtc8Reset(resetAt)}）后恢复自动`
        : "周额度刷新后恢复自动");
    } else if (exit?.untilReset === "short") {
      const resetAt = currentResetAt(id, "short");
      parts.push(resetAt
        ? `5h 刷新（${core.formatUtc8Reset(resetAt)}）后恢复自动`
        : "5h 刷新后恢复自动");
    }
    return parts.join(" · ");
  }

  function temporaryHintText(id, temp) {
    const parts = [];
    const shortLimit = temp?.shortTermPercent;
    const longLimit = temp?.longTermPercent;
    if (shortLimit != null && Number.isFinite(Number(shortLimit))) {
      const rem = currentRemaining(id, "short");
      parts.push(rem != null
        ? `5h 剩余 ≤ ${Math.max(0, rem - Number(shortLimit)).toFixed(0)}% 移出池`
        : `5h 使用 ${shortLimit}% 后移出池`);
    }
    if (longLimit != null && Number.isFinite(Number(longLimit))) {
      const rem = currentRemaining(id, "long");
      parts.push(rem != null
        ? `周剩余 ≤ ${Math.max(0, rem - Number(longLimit)).toFixed(0)}% 移出池`
        : `周使用 ${longLimit}% 后移出池`);
    }
    if (temp?.durationMinutes != null && Number.isFinite(Number(temp.durationMinutes))) {
      parts.push(`限时 ${Number(temp.durationMinutes)} min 移出池`);
    }
    if (temp?.untilReset === "short") {
      const resetAt = currentResetAt(id, "short");
      parts.push(resetAt
        ? `直到下次 5h 刷新（${core.formatUtc8Reset(resetAt)}）移出池`
        : "直到下次 5h 刷新移出池");
    } else if (temp?.untilReset === "long") {
      const resetAt = currentResetAt(id, "long");
      parts.push(resetAt
        ? `直到下次周刷新（${core.formatUtc8Reset(resetAt)}）移出池`
        : "直到下次周刷新移出池");
    }
    if (Array.isArray(temp?.timeRanges) && temp.timeRanges.length) {
      const format = (value) => {
        const minutes = Number(value);
        if (!Number.isFinite(minutes)) return "--:--";
        return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      };
      parts.push(`时间段 ${temp.timeRanges.map((range) => `${format(range?.startMinutes)}-${format(range?.endMinutes)}`).join("、")}（UTC+8）移出池`);
    }
    if (temp?.autoJoin) parts.push("自动加入");
    return parts.join(" · ");
  }

  function accountHealthItems(id) {
    return state.subscriptionStates
      .filter((s) => s.recordId === id && s.activeSessions == null)
      .map((s) => {
        if (s.status === "temporary" || s.status === "priority_exit") return { kind: "temporary", text: s.reason };
        if (s.status === "temporary_completed" || s.status === "priority_exit_completed") return { kind: "temporary_completed", text: s.reason };
        if (s.blocked) return { kind: "error", text: s.reason };
        if (s.reserve) return { kind: s.status === "reserved" ? "temporary_completed" : "muted", text: s.reason };
        const retryAt = Number(s.retryAt);
        const retryText = Number.isFinite(retryAt) && retryAt > 0 ? core.formatUtc8DateTime(retryAt * 1000) : "稍后";
        return { kind: "error", text: `${s.model === "*" ? "账户" : s.model}：${s.reason}，${retryText} 后重试` };
      });
  }

  function renderSubOverviewMarkup() {
    const config = state.subscription;
    if (!state.subscriptionLoaded) {
      return '<div class="cp-api-sub-overview" data-api-sub-overview><div class="cp-api-sub-overview-head"><span class="cp-api-sub-overview-title">账户用量额度</span><span>正在读取账户额度…</span></div></div>';
    }
    const accounts = new Map(state.subscriptionAccounts.map((a) => [String(a.recordId), a]));
    const order = config?.accountOrder || [];
    const slots = Array.isArray(config?.poolSlots) ? config.poolSlots : [];
    const slotPlacement = new Map();
    const orderedIds = [];
    if (slots.length) {
      slots.forEach((slot, idx) => {
        if (slot?.kind === "account" && accounts.has(String(slot.recordId))) {
          const id = String(slot.recordId);
          if (!slotPlacement.has(id)) {
            slotPlacement.set(id, { kind: "slot", label: `顺位 #${idx + 1}` });
            orderedIds.push(id);
          }
        } else if (slot?.kind === "group") {
          for (const member of slot.members || []) {
            const id = String(member);
            if (accounts.has(id) && !slotPlacement.has(id)) {
              slotPlacement.set(id, { kind: "group", label: `${slot.name || "自动小组"} · #${idx + 1}` });
              orderedIds.push(id);
            }
          }
        }
      });
    } else {
      const participants = new Set(order.filter((id) => accounts.has(id)));
      const priority = [...new Set(config?.accountPriority || [])].filter((id) => participants.has(id));
      priority.forEach((id, idx) => {
        slotPlacement.set(id, { kind: "slot", label: `顺位 #${idx + 1}` });
        orderedIds.push(id);
      });
      for (const id of participants) {
        if (!slotPlacement.has(id)) {
          slotPlacement.set(id, { kind: "group", label: "自动分配" });
          orderedIds.push(id);
        }
      }
    }
    const ids = [...new Set([...orderedIds, ...accounts.keys()])];
    const loading = anyUsageLoading();
    const cards = ids.map((id) => {
      const account = accounts.get(id);
      const placement = slotPlacement.get(id);
      const temp = isTemporary(config, id);
      const health = accountHealthItems(id);
      const completed = health.some((item) => item.kind === "temporary_completed");
      const badge = placement
        ? [
          `<span class="cp-sub-badge" data-kind="${placement.kind === "slot" ? "temp" : "pool"}">${esc(placement.label)}</span>`,
          temp ? '<span class="cp-sub-badge" data-kind="temporary">临时</span>' : "",
        ].join("")
        : completed
          ? '<span class="cp-sub-badge" data-kind="done">已自动移出</span>'
          : '<span class="cp-sub-badge">未参与</span>';
      const healthHtml = health.map((item) => `<span class="cp-sub-health" data-kind="${esc(item.kind)}">${esc(item.text)}</span>`).join("");
      return `<div class="cp-api-sub-card"><div class="cp-api-sub-card-head"><span class="cp-api-sub-card-name">${esc(accountLabel(account))}${account?.plan ? ` · ${esc(account.plan)}` : ""}</span><span>${badge}</span></div><div class="cp-sub-usage" data-sub-usage-account="${esc(id)}">${accountUsageMarkup(id)}</div>${healthHtml}</div>`;
    }).join("");
    return `<div class="cp-api-sub-overview" data-api-sub-overview><div class="cp-api-sub-overview-head"><span class="cp-api-sub-overview-title">订阅账户用量额度</span><button type="button" class="cp-api-button" data-api-usage-refresh ${loading || !ids.length ? "disabled" : ""}>${loading ? "刷新中…" : "刷新额度"}</button></div>${cards ? `<div class="cp-api-sub-overview-list">${cards}</div>` : '<div class="cp-sub-note">暂无已导入账户。</div>'}</div>`;
  }

  function bindUsageActions(container) {
    if (!container) return;
    container.querySelectorAll("[data-sub-usage-retry]").forEach((button) => {
      button.addEventListener("click", () => void loadSingleUsage(button.dataset.subUsageRetry));
    });
    container.querySelector("[data-api-usage-refresh]")?.addEventListener("click", () => {
      void refreshUsageForAccounts(state.subscriptionAccounts, { force: true });
    });
    container.querySelector("[data-sub-refresh-usage]")?.addEventListener("click", () => {
      void refreshUsageForAccounts(state.subscriptionAccounts, { force: true });
    });
  }

  function syncUsageDom(recordId) {
    const root = body();
    if (!root) return;
    const id = String(recordId);
    root.querySelectorAll("[data-sub-usage-account]").forEach((slot) => {
      if (slot.dataset.subUsageAccount !== id) return;
      slot.innerHTML = accountUsageMarkup(id);
      bindUsageActions(slot);
    });
    const loading = anyUsageLoading();
    root.querySelectorAll("[data-api-usage-refresh]").forEach((button) => {
      button.disabled = loading || !state.subscriptionAccounts.length;
      button.textContent = loading ? "刷新中…" : "刷新额度";
    });
  }

  async function loadSingleUsage(recordId, generation = state.usageGeneration) {
    const id = String(recordId || "");
    if (!id) return;
    const previous = state.accountUsage.get(id);
    const request = {};
    state.accountUsage.set(id, { ...previous, status: "loading", request });
    syncUsageDom(id);
    const current = () => generation === state.usageGeneration
      && document.getElementById(ROOT_ID)
      && state.accountUsage.get(id)?.request === request;
    try {
      const result = await invoke("/accounts/usage", { recordId: id });
      if (!current()) return;
      if (!result?.usage || typeof result.usage !== "object") {
        state.accountUsage.set(id, { ...previous, status: "error", message: "额度暂不可用" });
      } else {
        state.accountUsage.set(id, { status: "ok", usage: result.usage, updatedAt: Date.now() });
      }
    } catch (error) {
      if (!current()) return;
      state.accountUsage.set(id, { ...previous, status: "error", message: error?.message || "额度暂不可用" });
    }
    syncUsageDom(id);
  }

  async function refreshUsageForAccounts(accounts, { force = false } = {}) {
    const list = Array.isArray(accounts) ? accounts : [];
    const now = Date.now();
    const queue = list.map((account) => String(account?.recordId || "")).filter((id) => {
      if (!id) return false;
      if (force) return true;
      const entry = state.accountUsage.get(id);
      return !entry || entry.status !== "ok" || !entry.updatedAt || now - entry.updatedAt >= 30000;
    });
    if (!queue.length) return;
    const generation = ++state.usageGeneration;
    for (const id of queue) {
      state.accountUsage.set(id, { ...state.accountUsage.get(id), status: "loading" });
      syncUsageDom(id);
    }
    async function worker() {
      while (queue.length && generation === state.usageGeneration && document.getElementById(ROOT_ID)) {
        await loadSingleUsage(queue.shift(), generation);
      }
    }
    const workers = Math.min(5, queue.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
  }

  function renderList() {
    const root = body(); if (!root) return;
    state.view = "list";
    setSaveState("idle");
    const rowActions = (p) => {
      if (p.kind === "subscription") {
        return `<button type="button" class="cp-api-button" data-api-edit="${esc(p.id)}">前往账户管理</button>`;
      }
      if (state.confirmDeleteId === p.id) {
        return `<button type="button" class="cp-api-button" data-danger-solid="true" data-api-delete-confirm="${esc(p.id)}">确认删除</button><button type="button" class="cp-api-button" data-api-delete-cancel>取消</button>`;
      }
      return `<button type="button" class="cp-api-button" data-api-edit="${esc(p.id)}">编辑</button><button type="button" class="cp-api-button" data-danger="true" data-api-delete="${esc(p.id)}">删除</button>`;
    };
    root.innerHTML = `${status()}<div class="cp-api-toolbar"><span>${state.loading ? "正在读取…" : `已配置 ${state.providers.length} 个 API`}</span><button type="button" class="cp-api-button" data-api-new data-primary="true">添加 API</button></div>${state.providers.length ? `<div class="cp-api-list">${state.providers.map((p) => `<div class="cp-api-row"><div><div class="cp-api-name">${esc(p.name)}${p.enabled ? "" : " · 已停用"}</div><div class="cp-api-meta">${p.kind === "subscription" ? "多账户 Codex 聚合池（在「账户管理」中统一配置）" : `${esc(p.baseUrl)} · ${esc(p.protocol)}`} · ${p.models.filter((m) => m.visible).length} 个模型</div></div><div class="cp-api-row-actions">${rowActions(p)}</div></div>${p.kind === "subscription" ? renderSubOverviewMarkup() : ""}`).join("")}</div>` : '<div class="cp-api-empty">尚未接入 API。</div>'}`;
    root.querySelector("[data-api-new]")?.addEventListener("click", () => edit(null));
    root.insertAdjacentHTML("beforeend", '<div class="cp-api-actions" style="margin-top:14px"><span></span><button type="button" class="cp-api-button" data-api-mobile>迁移旧任务</button></div>');
    root.querySelector("[data-api-mobile]").addEventListener("click", () => void mobileMigration());
    root.querySelectorAll("[data-api-edit]").forEach((button) => button.addEventListener("click", () => edit(state.providers.find((p) => p.id === button.dataset.apiEdit))));
    root.querySelectorAll("[data-api-delete]").forEach((button) => button.addEventListener("click", () => { state.confirmDeleteId = button.dataset.apiDelete; renderList(); }));
    root.querySelectorAll("[data-api-delete-cancel]").forEach((button) => button.addEventListener("click", () => { state.confirmDeleteId = ""; renderList(); }));
    root.querySelectorAll("[data-api-delete-confirm]").forEach((button) => button.addEventListener("click", () => void removeProvider(button.dataset.apiDeleteConfirm)));
    bindUsageActions(root);
  }

  async function mobileMigration() {
    const root = body(); if (!root) return;
    state.view = "mobile";
    root.innerHTML = '<div class="cp-api-status">正在读取旧任务…</div>';
    try {
      const routing = window.__codexPlusModelRouting;
      await routing.loadCatalog(true);
      const threads = await routing.legacyThreads();
      const pending = new Set(routing.pendingModels?.() || []);
      if (!body() || body() !== root) return;
      root.innerHTML = `<div class="cp-api-form"><p class="cp-sub-note">为选中的旧任务创建一个保留完整历史的新分支，供手机访问。原任务保留；运行中的任务须先结束。</p><label class="cp-api-field">旧任务<select class="cp-api-input" data-mobile-thread>${threads.map(t => `<option value="${esc(t.id)}">${esc(t.name || t.title || t.preview || t.id)}</option>`).join("")}</select></label><label class="cp-api-field">新分支使用的模型<select class="cp-api-input" data-mobile-model>${routing.state.catalog.filter(m => m.nativeProviderId === "openai" && !pending.has(m)).map(m => `<option value="${esc(m.routeId)}">${esc(m.displayName)}</option>`).join("")}</select></label><div class="cp-api-status" data-mobile-status>${threads.length ? "" : "没有需要迁移的旧任务"}</div><div class="cp-api-actions"><button type="button" class="cp-api-button" data-mobile-back>返回</button><button type="button" class="cp-api-button" data-primary="true" data-mobile-create ${threads.length ? "" : "disabled"}>创建手机可见分支</button></div></div>`;
      root.querySelector("[data-mobile-back]").onclick = () => { state.view = "list"; renderList(); };
      root.querySelector("[data-mobile-create]").onclick = async () => {
        const button = root.querySelector("[data-mobile-create]"); button.disabled = true;
        try {
          await routing.migrateLegacyThread(root.querySelector("[data-mobile-thread]").value, root.querySelector("[data-mobile-model]").value);
          close();
        } catch (error) { root.querySelector("[data-mobile-status]").textContent = error.message; }
        finally { button.disabled = false; }
      };
    } catch (error) { state.message = error.message; state.error = true; renderList(); }
  }

  function edit(provider) {
    if (provider?.kind === "subscription") {
      if (typeof window.__codexPlusAccounts?.open === "function") {
        close();
        window.__codexPlusAccounts.open();
        return;
      }
      state.message = "请从左下角菜单打开「账户管理」配置多账户聚合。";
      state.error = false;
      renderList();
      return;
    }
    state.confirmDeleteId = "";
    state.view = "form";
    viewGeneration++;
    state.editing = provider || { id: null, name: "", baseUrl: "", protocol: "chatCompletions", enabled: true, hasApiKey: false, models: [] };
    state.models = (provider?.models || []).map((m) => ({ ...m })); state.message = ""; setSaveState("idle", provider ? "" : "填写名称、API URL 和 API Key 后自动保存"); renderForm();
  }

  function modelEditor(external = false) { return `<div class="cp-api-models">${state.models.map((m, i) => `<div class="cp-api-model"><input type="checkbox" data-model-visible="${i}" ${m.visible ? "checked" : ""}><span class="cp-api-model-id" title="${esc(m.modelId)}">${esc(m.modelId)}</span><input class="cp-api-input" data-model-name="${i}" value="${esc(m.displayName || m.modelId)}" aria-label="模型显示名称">${!external ? "" : `<input class="cp-api-input" type="number" min="1024" max="10000000" step="1" data-model-window="${i}" value="${m.contextWindow ?? ""}" placeholder="${m.matched ? "自动（官方模型）" : "必填：窗口 token"}" aria-label="上下文窗口 token"><select class="cp-api-select" data-model-tool="${i}" aria-label="工具策略"><option value="" ${m.toolMode ? "" : "selected"}>工具策略（必选）</option><option value="deferred" ${m.toolMode === "deferred" ? "selected" : ""}>延迟加载</option><option value="direct" ${m.toolMode === "direct" ? "selected" : ""}>全部内联</option></select>`}</div>`).join("")}</div>`; }

  function renderForm(draft = null) {
    const root = body(), saved = state.editing; if (!root || !saved) return;
    state.view = "form";
    const p = draft ? { ...saved, ...draft } : saved;
    root.innerHTML = `${status()}<form class="cp-api-form" data-api-form><div class="cp-api-grid"><label class="cp-api-field">名称<input class="cp-api-input" name="name" value="${esc(p.name)}" required></label><label class="cp-api-field">协议<select class="cp-api-select" name="protocol"><option value="responses" ${p.protocol === "responses" ? "selected" : ""}>Responses</option><option value="chatCompletions" ${p.protocol === "chatCompletions" ? "selected" : ""}>Chat Completions</option></select></label></div><label class="cp-api-field">API URL<input class="cp-api-input" name="baseUrl" value="${esc(p.baseUrl)}" placeholder="https://example.com/v1" required></label><label class="cp-api-field">API Key<input class="cp-api-input" name="apiKey" type="password" autocomplete="off" value="${esc(draft?.apiKey || "")}" placeholder="${p.hasApiKey ? "已保存；留空则保持不变" : "sk-…"}"></label><label class="cp-api-switch-row"><span class="cp-api-toggle"><input name="enabled" type="checkbox" ${p.enabled ? "checked" : ""}><span class="cp-api-toggle-track" aria-hidden="true"></span></span><span>启用此 API</span></label><div class="cp-api-actions"><button type="button" class="cp-api-button" data-api-back>返回</button><button type="button" class="cp-api-button" data-api-discover>读取模型</button></div>${modelEditor(true)}<p class="cp-sub-note">改动会自动保存。</p></form>`;
    const form = root.querySelector("[data-api-form]");
    root.querySelector("[data-api-back]").addEventListener("click", () => void leaveForm());
    root.querySelector("[data-api-discover]").addEventListener("click", () => void discover(form));
    form.addEventListener("submit", (event) => { event.preventDefault(); if (!form.isConnected) return; providerAutosave.schedule(0); void providerAutosave.flush(); });
    const onEdit = (event) => {
      const target = event.target;
      if (!(target instanceof window.HTMLElement) || target.closest("[data-api-back],[data-api-discover]")) return;
      const typing = event.type === "input" && target.tagName === "INPUT" && target.type !== "checkbox";
      providerAutosave.schedule(typing ? TYPING_DELAY : 0);
    };
    form.addEventListener("input", onEdit);
    form.addEventListener("change", onEdit);
  }

  function subscriptionStates(result) {
    const load = (result.schedulingStates || []).map(({ recordId, activeSessions }) => ({ recordId, activeSessions: activeSessions ?? 0 }));
    return [...load, ...(result.accountStates || []), ...(result.blockedAccounts || []), ...(result.quotaStates || []).map(s => ({ ...s, reserve: true }))];
  }

  function syncModels(root) { state.models.forEach((model, i) => { model.visible = !!root.querySelector(`[data-model-visible="${i}"]`)?.checked; const windowInput = root.querySelector(`[data-model-window="${i}"]`); if (windowInput) model.contextWindow = windowInput.value ? Number(windowInput.value) : null; const toolInput = root.querySelector(`[data-model-tool="${i}"]`); if (toolInput) model.toolMode = toolInput.value || null; model.displayName = root.querySelector(`[data-model-name="${i}"]`)?.value || model.modelId; }); }
  function values(form) { const data = new FormData(form); return { id: state.editing?.id, name: String(data.get("name") || ""), baseUrl: String(data.get("baseUrl") || ""), apiKey: String(data.get("apiKey") || ""), protocol: String(data.get("protocol") || "chatCompletions"), enabled: data.get("enabled") === "on" }; }
  async function discover(form) {
    if (!form.isConnected || form.dataset.pending) return;
    form.dataset.pending = "true";
    const draft = values(form);
    try {
      const result = await invoke("/api-providers/discover", { providerId: draft.id, baseUrl: draft.baseUrl, apiKey: draft.apiKey });
      if (!form.isConnected) return;
      const current = values(form);
      if (draft.baseUrl !== current.baseUrl || draft.apiKey !== current.apiKey) return;
      syncModels(form);
      const prior = new Map(state.models.map(m => [m.modelId, m]));
      state.models = (result.models || []).map(m => {
        const p = prior.get(m.modelId);
        return p ? { ...m, displayName: p.displayName, visible: p.visible, contextWindow: p.contextWindow ?? m.contextWindow, toolMode: p.toolMode ?? m.toolMode } : m;
      });
      state.message = `读取到 ${state.models.length} 个模型。`;
      state.error = false;
      renderForm(current);
      providerAutosave.schedule(0);
    } catch (error) {
      if (!form.isConnected) return;
      syncModels(form);
      state.message = error.message;
      state.error = true;
      renderForm(values(form));
    } finally { delete form.dataset.pending; }
  }
  async function saveProviderNow() {
    const form = document.querySelector(`#${ROOT_ID} [data-api-form]`);
    if (!form || state.view !== "form" || !state.editing) return;
    syncModels(form);
    const draft = values(form);
    if (!draft.id && (!draft.name.trim() || !draft.baseUrl.trim() || !draft.apiKey.trim())) {
      setSaveState("idle", "填写名称、API URL 和 API Key 后自动保存");
      return;
    }
    if (!draft.name.trim() || !draft.baseUrl.trim()) { setSaveState("error", "未保存：名称和 API URL 不能为空"); return; }
    const editing = state.editing;
    const before = new Set(state.providers.map((p) => p.id));
    setSaveState("saving");
    const current = currentView();
    try {
      const result = await invoke("/api-providers/save", { ...draft, models: state.models.map((m) => ({ ...m })) });
      void window.__codexPlusModelRouting?.loadCatalog?.(true);
      if (!current()) return;
      state.providers = realApiProviders(result.providers);
      if (!editing.id) {
        const created = state.providers.filter(p => !before.has(p.id) && p.kind !== "subscription");
        editing.id = result.providerId || (created.length === 1 && created[0].id);
        if (!editing.id) throw Error("无法确认新增的 API，请返回列表检查");
      }
      const saved = state.providers.find((p) => p.id === editing.id);
      if (saved) Object.assign(editing, { name: saved.name, baseUrl: saved.baseUrl, protocol: saved.protocol, enabled: saved.enabled, hasApiKey: saved.hasApiKey });
      setSaveState("saved");
    } catch (e) { if (!current()) return; setSaveState("error", `未保存：${e.message}`); }
  }

  async function leaveForm() {
    const current = currentView();
    await providerAutosave.flush();
    if (!current()) return;
    if (state.view !== "form") return;
    if (state.saveState.kind === "error" && !confirm(`${state.saveState.text}\n\n仍要返回吗？未保存的改动会丢失。`)) return;
    viewGeneration++;
    state.editing = null; state.message = ""; renderList();
  }
  async function removeProvider(id) {
    state.confirmDeleteId = "";
    const current = currentView();
    try {
      const result = await invoke("/api-providers/delete", { providerId: id });
      void window.__codexPlusModelRouting?.loadCatalog?.(true);
      if (!current()) return;
      state.providers = realApiProviders(result.providers);
      state.message = "API 配置已删除。";
      state.error = false;
    } catch (error) {
      if (!current()) return;
      state.message = error.message;
      state.error = true;
    }
    renderList();
  }
  async function loadSubscriptionSnapshot() {
    const current = currentView();
    try {
      const result = await invoke("/api-providers/subscription/get", {});
      if (!current()) return;
      if (!document.getElementById(ROOT_ID) || state.view !== "list" || !result?.config) return;
      state.subscriptionAccounts = result.accounts || [];
      state.subscription = normalizeSubscriptionConfig(result.config, state.subscriptionAccounts);
      state.subscriptionStates = subscriptionStates(result);
      state.subscriptionLoaded = true;
      renderList();
      void refreshUsageForAccounts(state.subscriptionAccounts);
    } catch {}
  }
  async function load() {
    state.loading = true;
    state.subscriptionLoaded = false;
    renderList();
    const current = currentView();
    try {
      const result = await invoke("/api-providers/list", {});
      if (!current()) return;
      state.providers = realApiProviders(result.providers);
    } catch (e) { if (!current()) return; state.message = e.message; state.error = true; }
    state.loading = false;
    if (state.view === "list") renderList();
    // GPT subscription accounts are managed in the account UI. API 接入 only lists real API providers.
  }

  function close() {
    // 关闭前把排队中的改动立刻保存；保存函数在首个 await 之前就读完页面状态。
    void providerAutosave.flush();
    state.confirmDeleteId = "";
    viewGeneration++;
    state.usageGeneration += 1;
    document.getElementById(ROOT_ID)?.remove();
  }
  function openModal() {
    close(); installStyle(); state.view = "list"; state.editing = null; state.confirmDeleteId = ""; state.message = ""; state.error = false;
    const overlay = document.createElement("div"); overlay.id = ROOT_ID; overlay.className = "cp-api-overlay"; overlay.innerHTML = `<section class="cp-api-dialog" role="dialog" aria-modal="true" aria-labelledby="cp-api-title"><header class="cp-api-header"><div><h2 class="cp-api-title" id="cp-api-title">API 接入</h2><div class="cp-api-save-state" data-api-save-state role="status" aria-live="polite"></div><div class="cp-api-save-state" data-api-model-status role="status"></div></div><button type="button" class="cp-api-close" aria-label="关闭">${closeIcon()}</button></header><div class="cp-api-body" data-api-body></div></section>`;
    overlay.addEventListener("click", (event) => { if (event.target === overlay || event.target.closest(".cp-api-close")) close(); });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (state.confirmDeleteId) { state.confirmDeleteId = ""; renderList(); return; }
        close();
      }
    });
    document.body.appendChild(overlay); updateModelStatus(); void load();
  }
  function install() { installStyle(); scan(); if (!core.observing(OBSERVER_KEY)) state.unsubscribe = core.subscribe(OBSERVER_KEY, queueScan); }
  function destroy() { state.unsubscribe?.(); state.unsubscribe = null; state.scanQueued = false; document.querySelectorAll(`[${ITEM_ATTR}],[${TEST_ITEM_ATTR}]`).forEach((node) => node.remove()); close(); closeModelTest(); document.getElementById(STYLE_ID)?.remove(); }
  async function flushSaves() { await providerAutosave.flush(); }
  window.__codexPlusApi = { version: VERSION, install, destroy, open: openModal, state, flushSaves, updateModelStatus };
  install();
})();
