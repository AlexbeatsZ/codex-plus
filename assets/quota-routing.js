(() => {
  "use strict";
  const core = window.__codexPlusCore;
  const VERSION = 5;
  if (window.__codexPlusQuotaRouting?.version === VERSION) return;
  window.__codexPlusQuotaRouting?.destroy?.();

  const patches = [];
  const stores = new Map();
  const graphs = new Map();
  const runtimes = new WeakSet();
  const diagnostics = [];
  let stopped = false;
  let installing = null;
  let timer = null;
  let installed = false;
  let runtimeState = null;

  function diagnostic(event, detail = {}) {
    core.pushDiagnostic(diagnostics, 30, event, detail);
  }

  function managed(model) {
    return !stopped && typeof model === "string" && window.__codexPlusModelRouting?.state?.byRoute?.has(model) === true;
  }

  function hasLoadedFactory(require, id) {
    if (!id || typeof require !== "function") return false;
    if (require.c && typeof require.c === "object") {
      if (Object.hasOwn(require.c, id)) return require.c[id]?.error === undefined;
      return !!(require.m && Object.hasOwn(require.m, id) && typeof require.m[id] === "function");
    }
    return true;
  }

  function safeRequire(require, id) {
    if (!hasLoadedFactory(require, id)) return null;
    const cache = require.c && typeof require.c === "object" ? require.c : null;
    const beforeKeys = cache && !Object.hasOwn(cache, id) ? new Set(Object.keys(cache)) : null;
    try {
      return require(id);
    } catch {
      // Never leave a probe-triggered error entry cached in Rspack/Webpack require.c,
      // otherwise a subsequent lazy route import of the same module crashes AppRoutes.
      if (cache && beforeKeys) {
        for (const key of Object.keys(cache)) {
          if (!beforeKeys.has(key) && cache[key]?.error !== undefined) {
            try { delete cache[key]; } catch {}
          }
        }
      }
      return null;
    }
  }

  function matchesPredicates(source, predicates) {
    return predicates.every((part) => (typeof part === "string" ? source.includes(part) : part.test(source)));
  }

  function findModuleWithExport(require, preferredIds, predicates, pick) {
    const modules = require?.m;
    const cache = require?.c && typeof require.c === "object" ? require.c : null;
    const tried = new Set();
    const tryId = (id, checkPredicates) => {
      if (!id || tried.has(id) || !hasLoadedFactory(require, id)) return null;
      tried.add(id);
      if (checkPredicates && modules && Object.hasOwn(modules, id)) {
        if (!matchesPredicates(String(modules[id] || ""), predicates)) return null;
      }
      const mod = safeRequire(require, id);
      if (!mod) return null;
      const picked = pick(mod, id);
      return picked != null ? { id, mod, picked } : null;
    };
    for (const id of preferredIds) {
      const hit = tryId(id, predicates.length > 0 && modules && Object.hasOwn(modules, id));
      if (hit) return hit;
    }
    if (modules && typeof modules === "object" && predicates.length > 0) {
      const candidates = [];
      for (const [id, factory] of Object.entries(modules)) {
        if (tried.has(id) || typeof factory !== "function") continue;
        if (!matchesPredicates(String(factory || ""), predicates)) continue;
        candidates.push(id);
      }
      // Prefer modules already initialized in require.c to avoid eagerly executing
      // unrelated lazy factories before their async chunks are ready.
      if (cache) {
        candidates.sort((a, b) => Number(Object.hasOwn(cache, b)) - Number(Object.hasOwn(cache, a)));
      }
      for (const id of candidates) {
        const hit = tryId(id, false);
        if (hit) return hit;
      }
    }
    for (const id of preferredIds) {
      const hit = tryId(id, false);
      if (hit) return hit;
    }
    return null;
  }

  function findExport(mod, preferredKeys, predicate) {
    if (!mod || typeof mod !== "object") return null;
    for (const key of preferredKeys) {
      if (key in mod && predicate(mod[key], key)) return mod[key];
    }
    for (const [key, value] of Object.entries(mod)) {
      if (predicate(value, key)) return value;
    }
    return null;
  }

  function isDescriptor(value) {
    return !!value && typeof value === "object" && !!value.scope && typeof value.resolve === "function";
  }

  function isFamily(value) {
    return isDescriptor(value) && typeof value.read === "function";
  }

  // A conversation module exposes many unrelated families. A first-match
  // fallback can silently read the previous turn or the global default.
  function namedFamily(mod, keys) {
    for (const key of keys) if (isFamily(mod[key])) return mod[key];
    return null;
  }

  function resolveMemberSymbol(family) {
    if (!family || typeof family !== "object") return null;
    return Object.getOwnPropertySymbols(family).find(
      (sym) => sym.description === "maitai.resolveFamilyMemberInternal" && typeof family[sym] === "function",
    ) || null;
  }

  function draftModel(native, root, id, scope, read, isSignalGraph) {
    if (!id) return null;
    if (native.draftSettings) {
      try {
        const direct = scope.get(native.draftSettings, id);
        if (direct?.modelSettings?.model) return direct.modelSettings.model;
      } catch {}
    }
    if (!root.familyBindings) return null;
    // The native draft family may be private. Locate only its bound member for
    // THIS draft, by its complete state contract, never a global pick.
    for (const [family, members] of root.familyBindings) {
      if (family.kind !== "signal-family") continue;
      const signal = members.get(id)?.value;
      if (!signal || typeof signal.get !== "function") continue;
      let value = null;
      if (isSignalGraph) {
        value = signal.get();
      } else if (signal.atom && signal.store === root.store) {
        value = signal.get();
      } else {
        continue;
      }
      if (!value || typeof value !== "object" || !("isManuallyChanged" in value)
          || !("modelSettings" in value) || !("serviceTier" in value)) continue;
      if (isSignalGraph) return value.modelSettings?.model ?? null;
      return read(signal.atom)?.modelSettings?.model ?? null;
    }
    return null;
  }

  function selection(native, root, chain, node, read, isSignalGraph) {
    const scope = isSignalGraph
      ? native.context(node.token, chain, node, { readSignal: read })
      : native.context(node.token, chain, node, read);
    const value = scope.value;
    if (!value || !["local", "new"].includes(value.kind)) return null;
    if (value.kind === "new" && value.remoteExecutionHostId) return null;
    const id = value.kind === "local" ? value.conversationId : null;
    const location = scope.get(native.location, id);
    if (!location || location.hostId !== "local") return null;
    const pendingDescriptor = native.getPending();
    if (pendingDescriptor) {
      const key = id ? ["conversation", id] : ["default", location.hostId, location.cwd ?? null];
      const pending = scope.get(pendingDescriptor, key)?.model;
      if (pending) return pending;
    }
    if (!id) {
      const draft = draftModel(native, root, scope.get(native.draftIdentity), scope, read, isSignalGraph);
      if (draft) return draft;
    }
    const conversation = id ? scope.get(native.conversation, id)?.settings?.model : null;
    if (conversation) return conversation;
    return scope.get(native.config, { hostId: location.hostId, cwd: location.cwd ?? null })?.data?.model ?? null;
  }

  function ensureGraphRevision(graph) {
    let revision = graphs.get(graph);
    if (!revision) {
      revision = graph.signal$(null, 0);
      graphs.set(graph, revision);
    }
    return revision;
  }

  function projectSignal(root, chain, node, originalSignal, native, project, cache) {
    let byOriginal = cache.get(node);
    if (!byOriginal) { byOriginal = new WeakMap(); cache.set(node, byOriginal); }
    let derived = byOriginal.get(originalSignal);
    if (!derived) {
      const revision = ensureGraphRevision(root.graph);
      derived = root.graph.derived$(null, () => {
        revision.get();
        // Keep subscribing to the original signal so quota refreshes, policy
        // changes, and switching back to an official model retain native semantics.
        const current = originalSignal.get();
        try {
          const read = (sig) => sig.get();
          return managed(selection(native, root, chain, node, read, true)) ? project(current) : current;
        } catch { return current; }
      });
      if (typeof native.registerSignalNode === "function") {
        try { native.registerSignalNode(root, derived); } catch {}
      }
      byOriginal.set(originalSignal, derived);
    }
    return derived;
  }

  function projectAtom(root, chain, node, originalAtom, native, project, cache) {
    let byOriginal = cache.get(node);
    if (!byOriginal) { byOriginal = new WeakMap(); cache.set(node, byOriginal); }
    let atom = byOriginal.get(originalAtom);
    if (!atom) {
      let revision = stores.get(root.store);
      if (!revision) { revision = native.atom(0); stores.set(root.store, revision); }
      atom = native.atom((read) => {
        read(revision);
        const current = read(originalAtom);
        try {
          return managed(selection(native, root, chain, node, read, false)) ? project(current) : current;
        } catch { return current; }
      });
      byOriginal.set(originalAtom, atom);
    }
    return atom;
  }

  function rememberRoot(root, chain, originalQuota) {
    if (!root || !runtimeState) return;
    runtimeState.root = root;
    runtimeState.rootChain = chain && root.token ? new Map([[root.token.id, root]]) : null;
    if (originalQuota) runtimeState.originalQuotaResolve = originalQuota;
  }

  function patchDescriptor(descriptor, native, project, isQuotaRoot = false) {
    if (!descriptor || typeof descriptor.resolve !== "function" || descriptor.__codexPlusQuotaProjection) return;
    const original = descriptor.resolve;
    const cache = new WeakMap();
    const resolve = function (root, chain, ...args) {
      const originalValue = original.call(this, root, chain, ...args);
      if (isQuotaRoot && root) rememberRoot(root, chain, original);
      const node = chain?.get?.(native.composer.id);
      if (!node) return originalValue;
      if (typeof root?.graph?.derived$ === "function" && typeof root?.graph?.signal$ === "function"
          && typeof originalValue?.get === "function") {
        return projectSignal(root, chain, node, originalValue, native, project, cache);
      }
      if (typeof root?.store?.set === "function" && typeof native.atom === "function") {
        return projectAtom(root, chain, node, originalValue, native, project, cache);
      }
      return originalValue;
    };
    descriptor.resolve = resolve;
    descriptor.__codexPlusQuotaProjection = true;
    patches.push(() => {
      if (descriptor.resolve === resolve) descriptor.resolve = original;
      delete descriptor.__codexPlusQuotaProjection;
    });
  }

  function patchFamily(family, native, project, localOnly = false) {
    if (!family || typeof family.resolve !== "function" || typeof family.read !== "function") return;
    const memberSym = resolveMemberSymbol(family);
    if (memberSym) {
      const originalMember = family[memberSym];
      const cache = new WeakMap();
      const resolveMember = function (root, chain, key, ...rest) {
        const member = originalMember.call(this, root, chain, key, ...rest);
        if (localOnly && key !== "local") return member;
        const node = chain?.get?.(native.composer.id);
        if (!node || typeof root?.graph?.derived$ !== "function" || typeof root?.graph?.signal$ !== "function"
            || typeof member?.value?.get !== "function") {
          return member;
        }
        return { ...member, value: projectSignal(root, chain, node, member.value, native, project, cache) };
      };
      family[memberSym] = resolveMember;
      patches.push(() => {
        if (family[memberSym] === resolveMember) family[memberSym] = originalMember;
      });
      return;
    }
    // Legacy Jotai family: resolve() returns a per-key descriptor whose resolve() returns an atom.
    if (localOnly) return;
    const originalResolve = family.resolve;
    const originalRead = family.read;
    const prepare = (root, chain, key) => {
      const descriptor = originalResolve.call(family, root, chain, key);
      patchDescriptor(descriptor, native, project);
      return descriptor;
    };
    const resolve = function (root, chain, key) { return prepare(root, chain, key); };
    const read = function (root, chain, key, ...args) {
      prepare(root, chain, key);
      return originalRead.call(this, root, chain, key, ...args);
    };
    family.resolve = resolve;
    family.read = read;
    patches.push(() => {
      if (family.resolve === resolve) family.resolve = originalResolve;
      if (family.read === read) family.read = originalRead;
    });
  }

  function projectReserveValue(current) {
    if (current && typeof current === "object" && "hardBlocked" in current) {
      return { ...current, active: false, eligible: false, hardBlocked: false };
    }
    return false;
  }

  function projectLocalReasons(current) {
    if (typeof current !== "string") return current;
    return current.split(",").filter(reason => reason !== "usage-limit" && reason !== "reserve-limit").join(",");
  }

  function discoverNative(require) {
    const quotaHit = findModuleWithExport(
      require,
      ["a6kU"],
      ["authenticatedAccountId", "accountStructure", "rate_limit", "windowMinutes"],
      (mod) => findExport(mod, ["U"], (value) => isDescriptor(value) && !isFamily(value)),
    );
    if (!quotaHit) return null;
    // The 0.179 composer consumes a root-cached per-host reason string,
    // computed outside ComposerScope. The underlying quota alone is insufficient.
    const quotaSource = String(require.m?.[quotaHit.id] || "");
    const localReasons = quotaSource.includes("reserve-limit") && quotaSource.includes("usage-limit")
      ? namedFamily(quotaHit.mod, ["o"]) : null;
    const reserveHit = findModuleWithExport(
      require,
      ["eLmE"],
      ["hardBlocked", "eligible", "rate_limit_upsell"],
      (mod) => {
        const list = [];
        for (const value of Object.values(mod)) {
          if (isFamily(value) && !list.includes(value)) list.push(value);
        }
        return list.length ? list : null;
      },
    );
    if (!reserveHit) return null;

    const composerHit = findModuleWithExport(
      require,
      ["Sd8U"],
      ['"ComposerScope"'],
      (mod) => {
        const composer = findExport(mod, ["PR"], (value) => value?.__scopeBrand === "ComposerScope");
        const draftIdentity = composer && findExport(mod, ["fC"], (value) => isDescriptor(value) && value.scope === composer);
        return composer && draftIdentity ? { composer, draftIdentity } : null;
      },
    );
    if (!composerHit) return null;

    const convHit = findModuleWithExport(
      require,
      ["Biv6", "tl5a"],
      [],
      (mod) => namedFamily(mod, ["aG", "dX"]),
    );
    if (!convHit) return null;

    const locationHit = findModuleWithExport(
      require,
      ["an0a"],
      ["activeLocalProjectCwd", "conversationCwd", "conversationHostId"],
      (mod) => findExport(mod, ["XH", "X"], isDescriptor),
    );
    if (!locationHit) return null;

    const configHit = findModuleWithExport(
      require,
      ["YWOa"],
      ['"user-saved-config"'],
      (mod) => findExport(mod, ["J", "J8"], isDescriptor),
    );
    if (!configHit) return null;

    // Pending model selection may live in an async chunk loaded when Composer mounts.
    let cachedPending = null;
    const getPending = () => {
      if (cachedPending) return cachedPending;
      const hit = findModuleWithExport(
        require,
        ["Eklu"],
        ["selection", "target", "write"],
        (mod) => namedFamily(mod, ["mE", "EX", "m"]),
      );
      cachedPending = hit?.picked || null;
      return cachedPending;
    };
    getPending();

    const draftSettingsHit = findModuleWithExport(
      require,
      ["e85W"],
      ["isManuallyChanged", "modelSettings", "serviceTier", "modelSettingsPersistAsDefault"],
      (mod) => findExport(mod, ["mF"], (value) => isFamily(value) && value.kind === "signal-family"),
    );

    // Detect engine: Signal Graph (oRPZ / X2O5) vs legacy Jotai (GNwQ + ouEa).
    const sgInternalsHit = findModuleWithExport(
      require,
      ["oRPZ"],
      ['"X2O5"', '"gUcv"'],
      (mod) => {
        const ctx = findExport(mod, ["GB"], (value) => typeof value === "function");
        const reg = findExport(mod, ["$X"], (value) => typeof value === "function");
        return ctx ? { ctx, reg } : null;
      },
    );
    const sgCtxHit = sgInternalsHit || findModuleWithExport(
      require,
      ["X2O5"],
      ["liveContext", "readSignal", "getOwnValue"],
      (mod) => {
        const ctx = findExport(mod, ["G", "GB"], (value) => typeof value === "function");
        return ctx ? { ctx, reg: null } : null;
      },
    );

    const jotaiAtom = safeRequire(require, "ouEa")?.eU;
    const legacyContext = safeRequire(require, "GNwQ")?.GB;
    const context = sgCtxHit?.picked.ctx || legacyContext;
    if (typeof context !== "function") return null;
    if (!sgCtxHit && typeof jotaiAtom !== "function") return null;

    return {
      engine: sgCtxHit ? "signal-graph" : "jotai",
      atom: typeof jotaiAtom === "function" ? jotaiAtom : null,
      context,
      registerSignalNode: sgCtxHit?.picked.reg || null,
      composer: composerHit.picked.composer,
      draftIdentity: composerHit.picked.draftIdentity,
      draftSettings: draftSettingsHit?.picked || null,
      conversation: convHit.picked,
      location: locationHit.picked,
      getPending,
      config: configHit.picked,
      quota: quotaHit.picked,
      localReasons,
      reserveFamilies: reserveHit.picked,
    };
  }

  function installRuntime(require) {
    if (typeof require !== "function" || !require.m || runtimes.has(require)) return false;
    // Validate native scoped-state contracts dynamically before touching descriptors;
    // unknown builds stay untouched.
    const native = discoverNative(require);
    if (!native) return false;
    runtimeState = { native, root: null, rootChain: null, originalQuotaResolve: null };
    patchDescriptor(native.quota, native, () => false, true);
    if (native.localReasons) patchFamily(native.localReasons, native, projectLocalReasons, true);
    for (const family of native.reserveFamilies) {
      patchFamily(family, native, projectReserveValue);
    }
    runtimes.add(require);
    installed = true;
    diagnostic("native-quota-projection-installed", {
      engine: native.engine,
      reserveFamilies: native.reserveFamilies.length,
      hasDraftFamily: !!native.draftSettings,
      hasPending: !!native.getPending(),
      hasLocalReasons: !!native.localReasons,
    });
    // Existing hooks need to resolve the new per-composer signals/atoms once.
    window.__codexPlusModelRouting?.refreshNativeModelQueries?.();
    return true;
  }

  function isLoginQuotaBlocked() {
    if (!runtimeState?.root || !runtimeState.originalQuotaResolve) return null;
    try {
      const { root, rootChain, originalQuotaResolve, native } = runtimeState;
      const chain = rootChain || new Map();
      const target = originalQuotaResolve.call(native.quota, root, chain);
      if (typeof target?.get === "function") return Boolean(target.get());
      if (typeof root?.store?.get === "function") return Boolean(root.store.get(target));
    } catch {}
    return null;
  }

  async function install() {
    if (stopped || installed) return installed;
    if (installing) return installing;
    installing = (async () => {
      const root = document.getElementById("root");
      if (!root || !Object.getOwnPropertyNames(root).some(key => key.startsWith("__reactContainer$"))) return false;
      // Native-gateway clients can work even when legacy manager discovery is unavailable.
      await window.__codexPlusModelRouting?.loadCatalog?.();
      const urls = [...new Set([
        ...[...document.scripts].map(node => node.src),
        ...(performance.getEntriesByType?.("resource") || []).map(entry => entry.name),
      ])].filter(url => /\/assets\/[^/]+\.js(?:\?|$)/.test(url) && !url.includes("/async/"));
      for (const url of urls) {
        try {
          const module = await import(url);
          if (installRuntime(module.__webpack_require__)) return true;
        } catch {}
      }
      return false;
    })().catch(error => {
      diagnostic("native-quota-projection-waiting", { message: String(error?.message || error) });
      return false;
    }).finally(() => { installing = null; });
    return installing;
  }

  function refreshCatalog() {
    for (const [store, revision] of stores) store.set(revision, value => value + 1);
    for (const [, revision] of graphs) revision.set(revision.latest() + 1);
  }

  window.__codexPlusQuotaRouting = {
    version: VERSION,
    install,
    refreshCatalog,
    isLoginQuotaBlocked,
    health: () => ({
      installed,
      engine: runtimeState?.native?.engine || null,
      projections: patches.length,
      diagnostics: [...diagnostics],
    }),
    installRuntimeForTest: installRuntime,
    destroy() {
      stopped = true;
      if (timer) clearInterval(timer);
      for (const undo of patches.reverse()) undo();
      refreshCatalog();
      stores.clear();
      graphs.clear();
      runtimeState = null;
      installed = false;
    },
  };
  void install();
  let attempts = 0;
  timer = setInterval(() => {
    if (installed || stopped || ++attempts >= 60) { clearInterval(timer); timer = null; }
    else void install();
  }, 1000);
})();
