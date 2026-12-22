(() => {
  "use strict";

  const String = window.String;
  const functionToString = (() => {}).toString;
  const core = window.__codexPlusCore;
  const VERSION = 33;
  const PROVIDER = "codex-plus-api";
  const POOL_PROVIDER = "codex-plus-account-pool";
  const SELECTED_KEY = "codex-plus:selected-model";
  const state = {
    catalog: [],
    byRoute: new Map(),
    officialModels: new Set(),
    officialNames: new Map(),
    loaded: false,
    selected: "",
    selectedProvider: "",
    pendingOfficialModel: "",
    diagnostics: [],
    requestClients: 0,
    nativeModelQueries: 0,
    modelProbe: false,
    forkReady: false,
    clickListenerInstalled: false,
  };
  const clientOriginals = new WeakMap();
  const installedManagers = new WeakSet();
  const pendingModelChanges = new Map();
  const pendingProviderTurns = new Set();
  const threadProviders = new Map();
  const threadModels = new Map();
  let originalSendMessageFromView = null;
  let activeRequestClient = null;
  let activeConversationManager = null;
  let nativeFork = null;
  let appServerHost = null;
  let queryClient = null;
  let installTimer = null;
  let installing = null;
  const managersByHost = new Map();
  const clientsByHost = new Map();
  const installedHosts = new WeakSet();

  if (window.__codexPlusModelRouting?.version === VERSION) {
    window.__codexPlusModelRouting.install();
    return;
  }

  function diagnostic(event, detail = {}) {
    core.pushDiagnostic(state.diagnostics, 100, event, detail);
  }

  const invoke = core.invoke;

  function cloneModelContainer(value) {
    if (Array.isArray(value)) return [...value];
    if (!value || typeof value !== "object") return value;
    const clone = { ...value };
    for (const key of ["data", "models", "result"]) {
      if (Array.isArray(clone[key])) clone[key] = [...clone[key]];
      else if (clone[key] && typeof clone[key] === "object") clone[key] = cloneModelContainer(clone[key]);
    }
    return clone;
  }

  // Only unmodified app-server results may establish native readiness. React
  // queries and the editor catalog can both contain stale or synthetic rows.
  const nativeLists = new WeakMap();
  const probes = new WeakMap();
  let retryTimer = null;
  let retryDelay = 1000;
  let failedLocalProbes = 0;
  let nextRediscovery = 0;
  let loadSequence = 0;
  const localClient = () => clientsByHost.get("local");
  const managed = model => model?.nativeProviderId === "openai";
  function available(model, client = localClient()) {
    return !managed(model) || nativeLists.get(client)?.has(model.routeId) === true;
  }
  function pendingModels() {
    return state.catalog.filter(model => !available(model));
  }
  function scheduleRetry() {
    if (retryTimer) window.clearTimeout(retryTimer);
    retryTimer = null;
    const client = localClient();
    if (!client || !pendingModels().length) { retryDelay = 1000; return; }
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (client === localClient()) void probeNative(client);
    }, retryDelay);
    retryDelay = Math.min(15000, retryDelay * 2);
  }

  function probeNative(client) {
    if (probes.has(client)) return probes.get(client);
    const task = (async () => {
      const rows = new Map(), seen = new Set();
      let cursor = null;
      try {
        do {
          if (seen.has(cursor) || seen.size >= 50) throw Error("模型目录分页无效");
          seen.add(cursor);
          const params = { includeHidden: true, cursor, limit: 100 };
          const original = clientOriginals.get(client);
          const page = await original.call(client, "model/list", params, { priority: "background", timeoutMs: 8000 });
          if (!Array.isArray(page?.data)) throw Error("模型目录格式无效");
          rememberOfficialModels(page.data);
          for (const row of page.data) {
            const id = row?.model || row?.id;
            if (typeof id === "string" && id.startsWith("cp-")) rows.set(id, { ...row });
          }
          cursor = page.nextCursor;
        } while (cursor != null);
        nativeLists.set(client, rows);
      } catch {
        nativeLists.delete(client);
        diagnostic("native-model-probe-failed");
      }
      if (client === localClient()) {
        state.modelProbe = nativeLists.has(client);
        failedLocalProbes = state.modelProbe ? 0 : failedLocalProbes + 1;
        refreshNativeModelQueries();
        scheduleRetry();
        window.__codexPlusApi?.updateModelStatus?.();
      }
      return nativeLists.has(client);
    })().finally(() => probes.delete(client));
    probes.set(client, task);
    return task;
  }

  async function requireNative(client, id) {
    if (typeof id !== "string" || !id.startsWith("cp-")) return;
    await loadCatalog();
    const model = state.byRoute.get(id);
    if (!model) throw Error("该 API 模型已删除、隐藏或停用，请重新选择模型");
    if (!managed(model)) return;
    await probeNative(client);
    if (!state.byRoute.has(id) || !available(model, client)) {
      throw Error("Codex 尚未加载该模型的能力信息，消息未发送。目录同步完成后可在原任务重试。");
    }
  }

  function refreshNativeModelQueries() {
    if (!queryClient?.getQueryCache || !queryClient?.setQueryData) return 0;
    let count = 0;
    for (const query of queryClient.getQueryCache().getAll()) {
      const key = query?.queryKey;
      if (!Array.isArray(key) || key[0] !== "models" || key[1] !== "list") continue;
      if (typeof key[2] === "string" && key[2] !== "local") continue;
      if (key.some(part => part?.modelProvider && part.modelProvider !== "openai")) continue;
      queryClient.setQueryData(key, (current) => patchModelResult(cloneModelContainer(current)));
      count += 1;
    }
    state.nativeModelQueries = count;
    if (count) diagnostic("native-model-cache-refreshed", { count });
    return count;
  }

  let pendingCatalog;
  function loadCatalog(force = false) {
    if (!force && pendingCatalog) return pendingCatalog;
    if (!force && state.loaded) return Promise.resolve(state.catalog);
    const task = fetchCatalog().finally(() => {
      if (pendingCatalog === task) pendingCatalog = null;
    });
    pendingCatalog = task;
    return task;
  }

  async function fetchCatalog() {
    const sequence = ++loadSequence;
    let result;
    try {
      result = await invoke("/api-providers/catalog", {});
    } catch (error) {
      if (sequence !== loadSequence) return state.catalog;
      state.loaded = false;
      state.catalog = [];
      state.byRoute.clear();
      refreshNativeModelQueries();
      scheduleRetry();
      throw error;
    }
    if (sequence !== loadSequence) return state.catalog;
    state.catalog = Array.isArray(result?.models) ? result.models : [];
    state.byRoute = new Map(state.catalog.map((model) => [String(model.routeId || ""), model]));
    state.loaded = true;
    window.__codexPlusQuotaRouting?.refreshCatalog?.();
    diagnostic("catalog-loaded", { count: state.catalog.length });
    if (localClient() && state.catalog.some(managed)) {
      retryDelay = 1000;
      await probeNative(localClient());
    } else {
      refreshNativeModelQueries();
      scheduleRetry();
      window.__codexPlusApi?.updateModelStatus?.();
    }
    return state.catalog;
  }

  function selectedModel() {
    if (state.pendingOfficialModel) return state.pendingOfficialModel;
    try { return localStorage.getItem(SELECTED_KEY) || state.selected; } catch { return state.selected; }
  }

  function discardPrewarmedThreads(reason) {
    const manager = activeConversationManager;
    if (!manager) return false;
    try {
      if (typeof manager.clearPrewarmedThreads === "function") manager.clearPrewarmedThreads();
      else if (typeof manager.prewarmedThreadManager?.discardAllPrewarmedThreads === "function") manager.prewarmedThreadManager.discardAllPrewarmedThreads();
      else return false;
      diagnostic("prewarmed-threads-cleared", { reason });
      return true;
    } catch (error) {
      diagnostic("prewarmed-threads-clear-failed", { reason, message: String(error?.message || error) });
      return false;
    }
  }

  function setSelectedModel(model) {
    const previous = selectedModel();
    state.pendingOfficialModel = "";
    state.selected = String(model || "");
    // Stored selections can outlive their catalog entry; validate only when routing.
    state.selectedProvider = state.selected ? state.byRoute.get(state.selected)?.nativeProviderId || PROVIDER : "openai";
    try {
      if (model) localStorage.setItem(SELECTED_KEY, model);
      else localStorage.removeItem(SELECTED_KEY);
    } catch {}
    if (previous !== state.selected) discardPrewarmedThreads("model-selection-changed");
  }

  function setSelectedOfficialModel(model) {
    const next = String(model || "");
    const previous = selectedModel();
    state.pendingOfficialModel = next;
    state.selected = "";
    state.selectedProvider = next ? "openai" : "";
    try { localStorage.removeItem(SELECTED_KEY); } catch {}
    if (previous !== next) discardPrewarmedThreads("model-selection-changed");
  }

  function descriptor(model) {
    const routeId = String(model.routeId || "");
    return {
      id: routeId,
      model: routeId,
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: model.displayName || routeId,
      description: `${model.providerName || "API"} · ${model.modelId || routeId}`,
      hidden: false,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} effort` })),
      defaultReasoningEffort: "medium",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      additionalSpeedTiers: [],
      serviceTiers: [],
      defaultServiceTier: null,
      isDefault: false,
    };
  }

  // Older app-server caches can still expose hyphenated release names.
  function officialLabel(name) {
    if (typeof name !== "string" || !/^gpt[- ]\d+(?:\.\d+)*(?:[- ][a-z]+)*$/i.test(name)) return name;
    const [, version, ...words] = name.split(/[- ]/);
    return [`GPT-${version}`, ...words.map(word => word[0].toUpperCase() + word.slice(1).toLowerCase())].join(" ");
  }

  function rememberOfficialModels(array) {
    if (!Array.isArray(array)) return;
    for (const item of array) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.model || item.id || "");
      if (!id || /^cp-/.test(id) || state.byRoute.has(id)) continue;
      state.officialModels.add(id);
      const name = String(item.displayName || "").trim();
      if (name) {
        state.officialNames.set(name, id);
        state.officialNames.set(officialLabel(name), id);
      }
    }
  }

  function patchDescriptorArray(array, allowEmpty = false) {
    if (!Array.isArray(array) || !array.every((item) => item && typeof item === "object")) return false;
    const looksLikeModels = (allowEmpty && array.length === 0) || array.some((item) => typeof item.model === "string" || (typeof item.id === "string" && Array.isArray(item.supportedReasoningEfforts)));
    if (!looksLikeModels) return false;
    rememberOfficialModels(array);
    // Replace our descriptors so aliases, visibility and deletions reach cached lists.
    const official = array.filter((item) => !/^cp-/.test(String(item.model || item.id || ""))).map(item => {
      const displayName = officialLabel(item.displayName);
      return displayName === item.displayName ? item : { ...item, displayName };
    });
    const native = nativeLists.get(localClient());
    const api = state.catalog.filter(model => available(model)).map(model => {
      if (!managed(model)) return descriptor(model);
      return { ...native.get(model.routeId), hidden: false, displayName: model.displayName, description: `${model.providerName || "API"} · ${model.modelId}` };
    });
    array.splice(0, array.length, ...official, ...api);
    return true;
  }

  function patchStringArray(array) {
    if (!Array.isArray(array) || !array.every((item) => typeof item === "string")) return false;
    const filtered = array.filter(id => !id.startsWith("cp-"));
    let changed = filtered.length !== array.length;
    if (changed) array.splice(0, array.length, ...filtered);
    for (const model of state.catalog) {
      if (!available(model)) continue;
      if (!array.includes(model.routeId)) { array.push(model.routeId); changed = true; }
    }
    return changed;
  }

  function patchModelResult(value) {
    if (!value || typeof value !== "object") return value;
    const candidates = [
      { value: value.models, allowEmpty: true },
      { value: value.data, allowEmpty: true },
      { value: value.result },
      { value: value.result?.data, allowEmpty: true },
      { value: value.result?.models, allowEmpty: true },
      { value: value.message?.result?.data, allowEmpty: true },
      { value: value.message?.result?.models, allowEmpty: true },
    ];
    for (const candidate of candidates) {
      if (!patchDescriptorArray(candidate.value, candidate.allowEmpty)) patchStringArray(candidate.value);
    }
    return value;
  }

  function providerForModel(model) {
    const id = String(model || "");
    if (!id) return "";
    if (state.byRoute.has(id)) return state.byRoute.get(id).nativeProviderId || PROVIDER;
    if (/^cp-/.test(id)) throw new Error("该 API 模型已删除、隐藏或停用，请重新选择模型");
    if (state.officialModels.has(id) || /^(gpt-|codex-|o[1-9](?:-|$))/i.test(id)) return "openai";
    return "";
  }

  function turnModel(params) {
    // Native collaboration settings take precedence over the legacy model field.
    // A missing model inherits thread settings, never another composer's selection.
    return String(params.collaborationMode?.settings?.model || params.model || "");
  }

  function routeParams(method, params = {}) {
    if (method === "thread/list") return { ...params, modelProviders: [] };
    if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
      const targetProvider = providerForModel(params.model);
      return targetProvider ? { ...params, modelProvider: targetProvider } : params;
    }
    if (method === "turn/start") {
      const desiredModel = turnModel(params);
      if (!desiredModel) return params;
      const targetProvider = providerForModel(desiredModel);
      const currentProvider = String(params.modelProvider || params.model_provider || "");
      if (currentProvider && targetProvider && currentProvider !== targetProvider) {
        diagnostic("cross-provider-turn-blocked", { currentProvider, targetProvider });
        throw new Error("当前任务需要先完成 provider 切换，消息已阻止发送");
      }
      return targetProvider ? { ...params, model: desiredModel } : params;
    }
    return params;
  }

  function methodOf(message) {
    if (!message || typeof message !== "object") return "";
    if (message.type === "fetch" && typeof message.url === "string") return message.url.match(/vscode:\/\/codex\/([^?#]+)/)?.[1] || "";
    if (message.type === "send-cli-request-for-host") return String(message.method || message.params?.method || "");
    if ((message.type === "mcp-request" || message.type === "worker-request") && message.request) return String(message.request.method || "");
    return String(message.type || "");
  }

  function paramsOf(message) {
    if (message.type === "fetch") {
      if (typeof message.body === "string") { try { return { params: JSON.parse(message.body), wrap: (params) => ({ ...message, body: JSON.stringify(params) }) }; } catch { return null; } }
      if (message.body && typeof message.body === "object") return { params: message.body, wrap: (params) => ({ ...message, body: params }) };
    }
    if (message.type === "send-cli-request-for-host") return { params: message.params || {}, wrap: (params) => ({ ...message, params }) };
    if ((message.type === "mcp-request" || message.type === "worker-request") && message.request) return { params: message.request.params || {}, wrap: (params) => ({ ...message, request: { ...message.request, params } }) };
    return { params: message, wrap: (params) => params };
  }

  function patchRoutingMessage(message) {
    const target = paramsOf(message);
    if (!target) return message;
    return target.wrap(routeParams(methodOf(message), target.params));
  }

  function rememberThread(value, fallbackModel = "", fallbackProvider = "") {
    const thread = value?.thread || value;
    const threadId = String(thread?.id || thread?.threadId || "");
    if (!threadId) return;
    const provider = String(thread?.modelProvider || thread?.model_provider || fallbackProvider || "");
    if (provider) threadProviders.set(threadId, provider);
    const model = String(fallbackModel || thread?.model || "");
    if (model && providerForModel(model) === provider && (fallbackModel || !threadModels.has(threadId))) threadModels.set(threadId, model);
  }

  function rememberThreadResult(method, params, result) {
    if (method === "thread/list" && Array.isArray(result?.data)) {
      for (const thread of result.data) rememberThread(thread);
      return;
    }
    if (["thread/start", "thread/read", "thread/resume", "thread/fork"].includes(method)) {
      rememberThread(result, String(params?.model || ""), String(params?.modelProvider || ""));
    }
  }

  function isIdleThread(thread) {
    const type = String(thread?.status?.type || thread?.status || "idle").toLowerCase();
    return ["idle", "notloaded", "not_loaded", "systemerror", "system_error", "failed"].includes(type);
  }

  function restoreSelection(model, provider) {
    if ([PROVIDER, POOL_PROVIDER].includes(provider) && model) setSelectedModel(model);
    else if (provider === "openai" && model) setSelectedOfficialModel(model);
    else setSelectedModel("");
  }

  function threadElement(threadId, hostId = "") {
    for (const element of document.querySelectorAll("[data-app-action-sidebar-thread-id]")) {
      const value = String(element.getAttribute("data-app-action-sidebar-thread-id") || "");
      if ((hostId && value === `${hostId}:${threadId}`) || (!hostId && value.endsWith(`:${threadId}`))) return element;
    }
    return null;
  }

  function threadUiInfo(threadId) {
    const element = threadElement(threadId);
    return {
      hostId: String(element?.getAttribute("data-app-action-sidebar-thread-host-id") || "local"),
      title: String(element?.getAttribute("data-app-action-sidebar-thread-title") || element?.textContent || "").trim(),
    };
  }

  function navigateToThread(threadId, hostId) {
    let attempts = 0;
    const navigate = () => {
      attempts += 1;
      const element = threadElement(threadId, hostId);
      if (element) {
        element.click();
        diagnostic("provider-fork-navigated", { threadId, hostId, attempts });
        return;
      }
      if (attempts < 40) window.setTimeout(navigate, 100);
      else diagnostic("provider-fork-navigation-failed", { threadId, hostId });
    };
    window.setTimeout(navigate, 0);
  }

  function providerLabel(provider) {
    return provider === POOL_PROVIDER ? "订阅 API 模型" : provider === PROVIDER ? "API 模型" : "GPT";
  }

  function confirmProviderFork(currentProvider, targetProvider) {
    return window.confirm(`当前 Codex 不能在同一个任务 ID 内从 ${providerLabel(currentProvider)} 切换到 ${providerLabel(targetProvider)}。\n\n继续会创建一个继承完整对话历史的新任务分支，把本条消息发送到新分支，并自动切换过去；原任务会保留。\n\n是否继续？`);
  }

  async function forkThreadWithClient(client, original, { threadId, currentModel, currentProvider, targetModel, targetProvider, idle = true, ask = true }) {
    if (!idle) throw new Error("任务仍在运行，不能切换 provider");
    if (!threadId) throw new Error("缺少任务 ID");
    if (currentProvider === targetProvider) return { status: "ok", inPlace: true };
    await requireNative(client, targetModel);
    if (ask && !confirmProviderFork(currentProvider, targetProvider)) {
      restoreSelection(currentModel, currentProvider);
      diagnostic("provider-fork-cancelled", { currentProvider, targetProvider });
      throw new Error("已取消跨 provider 历史分支，消息未发送");
    }
    const ui = threadUiInfo(threadId);
    try {
      let childId = "";
      if (nativeFork && appServerHost) {
        const forked = await nativeFork(appServerHost, String(client.hostId || ui.hostId), {
          sourceConversationId: threadId,
          model: targetModel,
        });
        if (forked?.status !== "created" || forked?.synchronization?.status !== "complete") {
          throw new Error(forked?.synchronization?.message || forked?.reason || "原生任务分支未完成同步");
        }
        childId = String(forked.conversationId || "");
      } else {
        throw new Error("当前版本的原生历史分支接口尚未就绪");
      }
      if (!childId) throw new Error("fork 未返回新任务 ID");
      const read = await original.call(client, "thread/read", { threadId: childId, includeTurns: false });
      const verified = String(read?.thread?.modelProvider || read?.modelProvider || read?.model_provider || "");
      if (verified !== targetProvider) throw new Error(`provider 验证失败：${verified || "未返回 provider"}`);
      threadProviders.set(childId, targetProvider);
      threadModels.set(childId, targetModel);
      if (ui.title) {
        try { await managersByHost.get(String(client.hostId || ui.hostId))?.setThreadTitle?.(childId, ui.title); } catch {}
      }
      diagnostic("provider-fork-complete", { sourceThreadId: threadId, targetThreadId: childId, currentProvider, targetProvider });
      return { status: "ok", provider: targetProvider, threadId: childId };
    } catch (error) {
      restoreSelection(currentModel, currentProvider);
      diagnostic("provider-fork-failed", { currentProvider, targetProvider, message: String(error?.message || error) });
      throw new Error(`跨 provider 历史分支失败，原任务未改变，消息已阻止发送：${error?.message || error}`);
    }
  }

  async function prepareRequest(client, original, method, params = {}) {
    if (method !== "turn/start") return routeParams(method, params);
    const desiredModel = turnModel(params);
    const targetProvider = providerForModel(desiredModel);
    const threadId = String(params.threadId || params.thread_id || "");
    if (!desiredModel || !targetProvider || !threadId) return routeParams(method, params);
    // A turn request may already describe the newly selected provider. The
    // source thread is authoritative: its provider is fixed at creation time.
    let currentProvider = String(threadProviders.get(threadId) || "");
    if (!currentProvider) {
      const read = await original.call(client, "thread/read", { threadId, includeTurns: false });
      rememberThread(read);
      currentProvider = String(read?.thread?.modelProvider || read?.thread?.model_provider || "");
    }
    if (!currentProvider) throw new Error("无法确认当前任务的 provider，消息未发送");
    if (currentProvider && currentProvider !== targetProvider) {
      throw new Error("跨 provider 切换必须在原生发送事务开始前完成，消息已阻止发送");
    }
    return { ...params, model: desiredModel };
  }

  function isRequestClient(value) {
    // RPC stubs synthesize functions for arbitrary property reads. Never install
    // hooks on such proxies or mistake their generated methods for a client.
    return !!value && typeof value === "object" && "requestPromises" in value
      && (value.hostId == null || typeof value.hostId === "string")
      && typeof value.sendRequest === "function" && typeof value.enqueueRequest === "function" && typeof value.requestPromises?.get === "function" && typeof value.requestPromises?.set === "function";
  }

  function threadKey(client, threadId) {
    return `${String(client.hostId || "local")}:${threadId}`;
  }

  async function stageModelChange(client, original, params) {
    const model = turnModel(params);
    const threadId = String(params.threadId || "");
    if (!model || !threadId) return false;
    await loadCatalog(false);
    const targetProvider = providerForModel(model);
    if (!targetProvider) return false;
    const key = threadKey(client, threadId);
    const read = await original.call(client, "thread/read", { threadId, includeTurns: false });
    rememberThread(read);
    const currentProvider = String(read?.thread?.modelProvider || "");
    if (!currentProvider) throw new Error("无法确认当前任务的 provider，模型未切换");
    if (currentProvider === targetProvider) {
      pendingModelChanges.delete(key);
      return false;
    }
    if (pendingProviderTurns.has(key)) throw new Error("该任务正在切换 provider，请等待切换完成");
    const manager = managersByHost.get(String(client.hostId || "local"));
    if (typeof manager?.executeTurnStart !== "function") throw new Error("原生发送事务接口尚未就绪，模型未切换");
    const previous = pendingModelChanges.get(key);
    const conversation = manager.getConversation?.(threadId);
    const previousModel = previous?.previousModel || threadModels.get(threadId) || [conversation?.previousTurnModel, conversation?.latestModel].find(value => value && providerForModel(value) === currentProvider) || "";
    pendingModelChanges.set(key, { model, effort: params.effort, previousModel, previousEffort: previous?.previousEffort ?? conversation?.latestReasoningEffort });
    diagnostic("provider-model-change-staged", { threadId, currentProvider, targetProvider });
    return true;
  }

  async function executeManagedTurn(manager, original, threadId, operation, args) {
    await loadCatalog(false);
    const client = manager.requestClient;
    const key = threadKey(client, threadId);
    const staged = pendingModelChanges.get(key);
    const desiredModel = turnModel(operation?.request || {}) || staged?.model || "";
    const targetProvider = providerForModel(desiredModel);
    if (!desiredModel || !targetProvider) return original.call(manager, threadId, operation, ...args);
    await requireNative(client, desiredModel);
    const rawRequest = clientOriginals.get(client);
    const read = await rawRequest.call(client, "thread/read", { threadId, includeTurns: false });
    rememberThread(read);
    const currentProvider = String(read?.thread?.modelProvider || "");
    if (!currentProvider) throw new Error("无法确认当前任务的 provider，消息未发送");
    if (currentProvider === targetProvider) return original.call(manager, threadId, operation, ...args);
    if (pendingProviderTurns.has(key)) throw new Error("该任务正在切换 provider，请等待切换完成");
    if (!isIdleThread(read.thread)) throw new Error("任务仍在运行，不能切换 provider");
    pendingProviderTurns.add(key);
    const currentModel = staged?.previousModel || threadModels.get(threadId) || "";
    const restoreSource = async () => {
      if (staged && currentModel && typeof manager.updateThreadSettingsForNextTurn === "function") {
        await manager.updateThreadSettingsForNextTurn(threadId, { model: currentModel, ...(staged.previousEffort == null ? {} : { effort: staged.previousEffort }) });
      }
    };
    try {
      const forked = await forkThreadWithClient(client, rawRequest, {
        threadId, currentModel, currentProvider, targetModel: desiredModel, targetProvider, idle: true,
      });
      pendingModelChanges.delete(key);
      await restoreSource();
      const request = { ...operation.request, threadId: forked.threadId, model: desiredModel };
      if (request.effort === undefined && staged?.effort !== undefined) request.effort = staged.effort;
      const result = await original.call(manager, forked.threadId, { ...operation, request }, ...args);
      navigateToThread(forked.threadId, String(client.hostId || "local"));
      diagnostic("provider-turn-started", { sourceThreadId: threadId, targetThreadId: forked.threadId, targetProvider });
      return result;
    } catch (error) {
      pendingModelChanges.delete(key);
      restoreSelection(currentModel, currentProvider);
      try { await restoreSource(); } catch (restoreError) {
        diagnostic("provider-source-restore-failed", { threadId, message: String(restoreError?.message || restoreError) });
      }
      throw error;
    } finally {
      pendingProviderTurns.delete(key);
    }
  }

  function installRequestClient(client) {
    if (!isRequestClient(client) || clientOriginals.has(client)) return false;
    const originalEnqueue = client.enqueueRequest;
    const rawRequest = function (method, params, options = {}) {
      return originalEnqueue.call(this, method, params, options);
    };
    clientOriginals.set(client, rawRequest);
    const selections = new Map();
    client.enqueueRequest = async function (method, params, options, ...rest) {
      const normalizedMethod = String(method || "");
      const explicit = turnModel(params || {});
      const thread = params?.threadId || params?.thread_id;
      if (["thread/start", "thread/fork", "thread/settings/update", "turn/start"].includes(normalizedMethod)) {
        // Only check inherited settings from this client and this thread.
        // Do not fill in missing request fields or reuse a global selection.
        const id = explicit || (normalizedMethod === "turn/start" && selections.get(thread));
        if (typeof id === "string" && id.startsWith("cp-")) {
          await requireNative(this, id);
          if (normalizedMethod === "thread/start") params = { ...params, allowProviderModelFallback: false };
        }
      }
      if (normalizedMethod === "thread/settings/update" && await stageModelChange(this, rawRequest, params || {})) return {};
      const nextParams = await prepareRequest(this, rawRequest, normalizedMethod, params || {});
      if (["thread/start", "thread/resume", "thread/fork", "turn/start"].includes(normalizedMethod)) {
        diagnostic("app-server-request-routed", {
          method: normalizedMethod,
          threadId: String(nextParams?.threadId || nextParams?.thread_id || ""),
          model: String(nextParams?.model || ""),
          modelProvider: String(nextParams?.modelProvider || nextParams?.model_provider || ""),
          transport: "enqueueRequest",
        });
      }
      const result = await originalEnqueue.call(this, method, nextParams, options, ...rest);
      if (normalizedMethod === "turn/start" && state.pendingOfficialModel && turnModel(nextParams) === state.pendingOfficialModel) {
        state.pendingOfficialModel = "";
        state.selectedProvider = "";
      }
      rememberThreadResult(normalizedMethod, nextParams, result);
      if (["thread/start", "thread/fork", "thread/resume", "thread/settings/update", "turn/start"].includes(normalizedMethod)) {
        const key = result?.thread?.id || thread;
        const model = explicit || result?.model || result?.thread?.model;
        if (key && model) {
          if (managed(state.byRoute.get(model))) selections.set(key, model);
          else selections.delete(key);
        }
      }
      if (normalizedMethod === "thread/unsubscribe") selections.delete(thread);
      if ((normalizedMethod === "list-models" || normalizedMethod === "model/list") && this === localClient()
          && (!params?.modelProvider || params.modelProvider === "openai")) {
        if (!state.catalog.some(managed)) return patchModelResult(result);
        await probeNative(this);
        return patchModelResult(cloneModelContainer(result));
      }
      return result;
    };
    if (String(client.hostId || "local") === "local") {
      state.modelProbe = false;
      failedLocalProbes = 0;
      if (retryTimer) window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    activeRequestClient = client;
    clientsByHost.set(String(client.hostId || "local"), client);
    if (client === localClient() && state.catalog.some(managed)) {
      refreshNativeModelQueries();
      scheduleRetry();
    }
    state.requestClients += 1;
    diagnostic("app-server-client-installed", { count: state.requestClients });
    return true;
  }

  function installConversationManager(manager) {
    if (!manager || !isRequestClient(manager.requestClient) || typeof manager.clearPrewarmedThreads !== "function" || typeof manager.forkConversationFromLatest !== "function") return false;
    installRequestClient(manager.requestClient);
    if (installedManagers.has(manager)) return false;
    installedManagers.add(manager);
    activeConversationManager = manager;
    managersByHost.set(String(manager.hostId || manager.requestClient.hostId || "local"), manager);
    if (typeof manager.executeTurnStart === "function") {
      const original = manager.executeTurnStart;
      manager.executeTurnStart = function (threadId, operation, ...args) {
        return executeManagedTurn(this, original, threadId, operation, args);
      };
    }
    discardPrewarmedThreads("routing-installed");
    diagnostic("conversation-manager-installed");
    return true;
  }

  function reactRootFiber() {
    const roots = [document.getElementById("root"), document.body?.firstElementChild].filter(Boolean);
    for (const element of roots) {
      const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith("__reactContainer$"));
      if (key) return element[key]?.stateNode?.current || element[key];
    }
    return null;
  }

  // A scope can occur in thousands of hook values. Deduplicate only within
  // this pass so a later retry can see bindings added during startup.
  function* runtimeValues(root) {
    const scopes = new WeakSet();
    const bindingsSeen = new WeakSet();
    function* visit(value, depth = 0) {
      if (!value || typeof value !== "object" || scopes.has(value)) return;
      scopes.add(value);
      if (depth > 8) return;
      inspectRuntimeValue(value);
      if (value.node) yield* visit(value.node, depth + 1);
      if (value.familyBindings instanceof Map) yield* visit(value.parent, depth + 1);
      if (value.chain instanceof Map) {
        for (const scope of value.chain.values()) yield* visit(scope, depth + 1);
      }
      for (const bindings of [value.node?.familyBindings, value.familyBindings]) {
        if (!(bindings instanceof Map) || bindingsSeen.has(bindings)) continue;
        bindingsSeen.add(bindings);
        for (const map of bindings.values()) {
          yield;
          if (!(map instanceof Map) || bindingsSeen.has(map)) continue;
          bindingsSeen.add(map);
          for (const entry of map.values()) {
            const raw = entry?.value;
            let obj = raw;
            if (typeof raw?.latest === "function") {
              try { obj = raw.latest(); } catch { /* unresolved signal */ }
            }
            installRequestClient(obj);
            if (obj && typeof obj === "object") installRequestClient(obj.requestClient);
            installConversationManager(obj);
            yield;
          }
        }
      }
    }

    const queue = [root];
    const seen = new Set();
    while (queue.length && seen.size < 100000) {
      const fiber = queue.pop();
      if (!fiber || seen.has(fiber)) continue;
      seen.add(fiber);
      yield;
      yield* visit(fiber.memoizedProps?.value);
      let context = fiber.dependencies?.firstContext;
      for (let i = 0; context && i < 40; i++, context = context.next) {
        yield;
        yield* visit(context.memoizedValue);
      }
      const hooks = new Set();
      for (let hook = fiber.memoizedState; hook && !hooks.has(hook) && hooks.size < 80; hook = hook.next) {
        hooks.add(hook);
        yield;
        yield* visit(hook.memoizedState);
        yield* visit(hook.memoizedState?.current);
        if (Array.isArray(hook.memoizedState)) yield* visit(hook.memoizedState[0]);
      }
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
    }
  }

  async function discoverRuntime() {
    const root = reactRootFiber();
    if (!root) return false;
    let deadline = performance.now() + 4;
    let steps = 0;
    for (const _ of runtimeValues(root)) {
      if (++steps % 32 || performance.now() < deadline) continue;
      if (window.scheduler?.yield) await window.scheduler.yield();
      else await new Promise(resolve => window.setTimeout(resolve, 0));
      deadline = performance.now() + 4;
    }
    activeRequestClient = localClient() || activeRequestClient;
    activeConversationManager = managersByHost.get("local") || activeConversationManager;
    return !!localClient();
  }

  function inspectRuntimeValue(value) {
    if (!value || typeof value !== "object") return;
    installRequestClient(value);
    installConversationManager(value);
    // Codex 0.177.3+ Signal Graph scope nodes expose `node.familyBindings` and
    // `node.queryClient` without a `.get()` method; inspect them before the
    // legacy host `.get()` guard so the `local` requestClient is always bound.
    const cache = value.node?.queryClient || value.queryClient;
    if (!cache || typeof cache !== "object" || !("getQueryCache" in cache)) return;
    if (!queryClient && cache?.getQueryCache && cache?.setQueryData) {
      queryClient = cache;
    }
    if (!("get" in value) || typeof value.get !== "function" || !cache?.getQueryCache || !cache?.setQueryData) return;
    if (!appServerHost) { appServerHost = value; queryClient = cache; }
    if (installedHosts.has(value)) return;
    installedHosts.add(value);
    const originalGet = value.get;
    value.get = function (...args) {
      const resolved = originalGet.apply(this, args);
      installRequestClient(resolved);
      installConversationManager(resolved);
      return resolved;
    };
  }

  async function resolveNativeFork() {
    if (nativeFork) return true;
    const urls = [...new Set([
      ...[...document.scripts].map((node) => node.src),
      ...[...document.querySelectorAll("link[href]")].map((node) => node.href),
      ...performance.getEntriesByType("resource").map((entry) => entry.name),
    ])];
    const url = urls.find((candidate) => candidate.includes("/assets/app-initial-"));
    if (!url) return false;
    const module = await import(url);
    // Match the native helper's contract, never its version-specific export alias.
    const candidates = Object.values(module).filter((value) => {
      if (typeof value !== "function") return false;
      try {
        const source = functionToString.call(value);
        return source.includes(".forkConversationFromLatest(") && source.includes(".forkConversationFromTurn(") && source.includes("readResumeInputs") && source.includes("sourceConversationId");
      } catch {
        return false;
      }
    });
    if (candidates.length !== 1) { diagnostic("native-fork-helper-not-found", { candidates: candidates.length }); return false; }
    nativeFork = candidates[0];
    state.forkReady = true;
    return true;
  }

  // Only legacy cross-provider turns need the manager transaction hook.
  function needsManager() {
    return !managersByHost.has("local") && state.catalog.some(model => !managed(model));
  }

  function health() {
    const ready = state.loaded && state.modelProbe && !!localClient() && !needsManager();
    return { ready, managerReady: managersByHost.has("local"), requestClients: state.requestClients, nativeModelQueries: state.nativeModelQueries, modelProbe: state.modelProbe, forkReady: state.forkReady };
  }

  function installAppServer() {
    if (installing) return installing;
    installing = (async () => {
      try {
        // Account changes can replace the local request client without a page
        // reload. Retrying a detached client's model/list never recovers.
        const previous = localClient();
        const rediscover = failedLocalProbes >= 2 && Date.now() >= nextRediscovery;
        if (rediscover) nextRediscovery = Date.now() + 60_000;
        if ((!previous || needsManager() || rediscover) && !await discoverRuntime()) return false;
        if (rediscover && previous !== localClient()) {
          diagnostic("local-client-replaced");
          if (retryTimer) window.clearTimeout(retryTimer);
          retryTimer = null;
          retryDelay = 1000;
        }
        await loadCatalog();
        if (!state.modelProbe) {
          if (state.catalog.some(managed)) {
            if (!localClient() || retryTimer || !await probeNative(localClient())) return false;
          } else {
            const models = await localClient().sendRequest("model/list", { includeHidden: true, cursor: null, limit: 100 }, { priority: "background", timeoutMs: 8000 });
            if (!Array.isArray(models?.data)) return false;
            rememberOfficialModels(models.data);
            state.modelProbe = true;
          }
          diagnostic("model-probe-succeeded");
        }
        await resolveNativeFork();
        refreshNativeModelQueries();
      } catch (error) { diagnostic("app-server-prime-failed", { message: String(error?.message || error) }); }
      return health().ready;
    })().finally(() => { installing = null; });
    return installing;
  }

  async function experimentalSwitchThread({ threadId, currentModel, currentProvider, targetModel, targetProvider, idle }) {
    if (!idle) throw new Error("任务仍在运行，不能切换 provider");
    if (originalSendMessageFromView) {
      const forked = await originalSendMessageFromView({ type: "send-cli-request-for-host", method: "thread/fork", params: { threadId, model: targetModel, modelProvider: targetProvider } });
      const verified = String(forked?.thread?.modelProvider || forked?.modelProvider || forked?.model_provider || "");
      if (verified !== targetProvider) throw new Error(`provider 验证失败：${verified || "未返回 provider"}`);
      return { status: "ok", provider: targetProvider, threadId: String(forked?.thread?.id || forked?.threadId || forked?.id || "") };
    }
    if (!activeRequestClient) throw new Error("Codex app-server client 不可用");
    return forkThreadWithClient(activeRequestClient, clientOriginals.get(activeRequestClient), { threadId, currentModel, currentProvider, targetModel, targetProvider, idle, ask: false });
  }

  async function legacyThreads() {
    if (!activeRequestClient || String(activeRequestClient.hostId || "local") !== "local") throw new Error("请先打开本机任务，等待模型接口就绪");
    const raw = clientOriginals.get(activeRequestClient);
    const threads = [];
    let cursor = null;
    const seen = new Set();
    do {
      const page = await raw.call(activeRequestClient, "thread/list", { cursor, limit: 100, archived: false, modelProviders: [PROVIDER, POOL_PROVIDER], sourceKinds: ["vscode", "cli"], useStateDbOnly: true });
      threads.push(...(page.data || []));
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("原生任务列表重复分页，请稍后再试");
      if (cursor) seen.add(cursor);
    } while (cursor && threads.length < 1000);
    return threads;
  }

  async function migrateLegacyThread(threadId, targetModel) {
    await loadCatalog(true);
    if (providerForModel(targetModel) !== "openai") throw new Error("原生手机路由尚未启用，请先启动新版 codex-plus");
    const client = activeRequestClient;
    if (!client || String(client.hostId || "local") !== "local") throw new Error("本机任务接口不可用");
    const raw = clientOriginals.get(client);
    const read = await raw.call(client, "thread/read", { threadId, includeTurns: false });
    const currentProvider = String(read?.thread?.modelProvider || "");
    if (![PROVIDER, POOL_PROVIDER].includes(currentProvider)) throw new Error("该任务已使用手机兼容的原生路由");
    const result = await forkThreadWithClient(client, raw, { threadId, currentModel: read.thread.model || "", currentProvider, targetModel, targetProvider: "openai", idle: isIdleThread(read.thread) });
    navigateToThread(result.threadId, "local");
    return result;
  }

  function install() {
    if (health().ready) return Promise.resolve(true);
    if (!state.clickListenerInstalled) {
      document.addEventListener("click", (event) => {
        const option = event.target?.closest?.('[role="option"],[role="menuitemradio"],[data-value]');
        if (!option) return;
        const value = String(option.getAttribute("data-value") || "").trim();
        const label = String(option.textContent || "").replace(/\s+/g, " ").trim();
        // IDs are authoritative. A label may also include a reasoning level,
        // so match the longest release name (GPT-6 Sol before GPT-6).
        if (state.byRoute.has(value)) return setSelectedModel(value);
        if (state.officialModels.has(value) || /^(gpt-|codex-|o[1-9](?:-|$))/i.test(value)) return setSelectedOfficialModel(value);
        const names = [...state.officialNames, ...state.catalog.filter(model => available(model))
          .map(model => [String(model.displayName || "").trim(), model.routeId])];
        const match = names.filter(([name]) => name && (label === name || label.startsWith(`${name} `)))
          .sort(([a], [b]) => b.length - a.length)[0];
        if (!match) return;
        if (state.byRoute.has(match[1])) setSelectedModel(match[1]);
        else setSelectedOfficialModel(match[1]);
      }, true);
      state.clickListenerInstalled = true;
    }
    const needsDiscovery = () => !localClient();
    return installAppServer().then((installed) => {
      if (!installed && needsDiscovery() && document.getElementById("root") && !installTimer) {
        let attempts = 0;
        installTimer = setInterval(() => {
          attempts += 1;
          void installAppServer().then((ok) => { if (ok || !needsDiscovery() || attempts >= 40) { clearInterval(installTimer); installTimer = null; } });
        }, 250);
      }
      return installed;
    });
  }

  window.__codexPlusModelRouting = {
    version: VERSION,
    install,
    health,
    loadCatalog,
    patchModelResult,
    patchRoutingMessage,
    routeParams,
    selectedModel,
    setSelectedModel,
    experimentalSwitchThread,
    pendingModels,
    legacyThreads,
    migrateLegacyThread,
    installRequestClientForTest: installRequestClient,
    installConversationManagerForTest: installConversationManager,
    refreshNativeModelQueries,
    setTransportForTest: (send) => { originalSendMessageFromView = send; },
    setNativeForkForTest: (fork, host = {}) => { nativeFork = fork; appServerHost = host; },
    state,
    conversationManager: (hostId = "local") => managersByHost.get(hostId) || null,
    requestClient: (hostId = "local") => clientsByHost.get(hostId) || null,
    threadModel: (threadId) => threadModels.get(threadId) || "",
    tokenUsage: (threadId, hostId = "local") => managersByHost.get(hostId)?.getConversation?.(threadId)?.latestTokenUsageInfo || null,
  };
  install();
})();
