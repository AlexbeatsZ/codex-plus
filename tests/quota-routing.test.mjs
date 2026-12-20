import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { atom, createStore } from "jotai/vanilla";
import { JSDOM } from "jsdom";

const coreScript = await readFile(new URL("../assets/core.js", import.meta.url), "utf8");
const script = await readFile(new URL("../assets/quota-routing.js", import.meta.url), "utf8");

export function nativeFixture(dom, factories = {}) {
  const store = createStore();
  const root = { store, familyBindings: new Map() };
  const composer = { __scopeBrand: "ComposerScope", id: Symbol("composer") };
  const globalScope = { id: Symbol("root") };
  function signal(value) {
    const state = atom(value);
    return { scope: globalScope, resolve: () => state, state };
  }
  function family(initial, mode = "readable-family") {
    const values = new Map();
    const result = { scope: globalScope, kind: mode,
      resolve(_root, _chain, key) {
        const id = JSON.stringify(key);
        if (!values.has(id)) values.set(id, signal(typeof initial === "function" ? initial(key) : initial));
        return values.get(id);
      },
      read(root, chain, key, read) { return read(this.resolve(root, chain, key).resolve(root, chain)); },
      set(key, value) { store.set(this.resolve(root, null, key).state, value); },
    };
    return result;
  }
  const quota = signal(true);
  const draftIdentities = new WeakMap();
  const draftIdentity = { scope: composer, resolve(_root, chain) {
    const node = chain.get(composer.id);
    if (!draftIdentities.has(node)) draftIdentities.set(node, atom(node.value.resolvedDraftIdentity ?? node.value.clientThreadId));
    return draftIdentities.get(node);
  } };
  const pending = family(null), conversation = family(null);
  const location = family({ hostId: "local", cwd: "/project" });
  const config = family({ data: { model: "official" } });
  const reserve = { TF: family({ active: true, eligible: true, hardBlocked: true }), qM: family(true), F9: family(true) };
  const modules = {
    Sd8U: { PR: composer, fC: draftIdentity }, tl5a: { aG: conversation }, an0a: { XH: location },
    Eklu: { EX: pending }, YWOa: { J8: config }, a6kU: { U: quota }, eLmE: reserve,
    ouEa: { eU: atom }, GNwQ: { GB(_token, chain, node, read) {
      return { value: node.value, get(descriptor, key) {
        return descriptor.kind ? descriptor.read(root, chain, key, read) : read(descriptor.resolve(root, chain));
      } };
    } },
  };
  const require = id => modules[id];
  require.m = {
    a6kU: factories.a6kU || function () { return "authenticatedAccountId accountStructure rate_limit windowMinutes"; },
    eLmE: factories.eLmE || function () { return "hardBlocked eligible rate_limit_upsell"; },
  };
  const catalog = new Map([["cp-api", {}], ["cp-pool", {}]]);
  dom.window.__codexPlusModelRouting = { state: { byRoute: catalog }, refreshNativeModelQueries() {} };
  const controller = dom.window.__codexPlusQuotaRouting;
  const installed = controller.installRuntimeForTest(require);
  function context(id, model, extra = {}) {
    const node = { token: composer, value: { kind: "local", conversationId: id, clientThreadId: id, ...extra } };
    const chain = new Map([[composer.id, node]]);
    if (id) conversation.set(id, { settings: { model } });
    return { node, chain, read: descriptor => store.get(descriptor.resolve(root, chain)),
      readFamily: (descriptor, key = "local") => descriptor.read(root, chain, key, item => store.get(item)),
      setModel: model => conversation.set(id, { settings: { model } }),
    };
  }
  return { store, root, composer, quota, pending, conversation, location, config, reserve, controller, catalog, context, installed, require };
}

async function fixture() {
  const dom = new JSDOM("<!doctype html><body></body>", { runScripts: "dangerously" });
  dom.window.eval(coreScript);
  dom.window.eval(script);
  const native = nativeFixture(dom);
  return { ...native, dom, close() { native.controller.destroy(); dom.window.close(); } };
}

for (const model of ["cp-api", "cp-pool"]) test("exhausted login does not disable the selected managed channel " + model, async () => {
  const f = await fixture();
  try {
    assert.equal(f.installed, true);
    const api = f.context("api-thread", model), official = f.context("official-thread", "official");
    assert.equal(api.read(f.quota), false);
    assert.equal(official.read(f.quota), true);
    assert.equal(f.store.get(f.quota.resolve(f.root, new Map())), true);
    assert.equal(f.store.get(f.quota.state), true);
  } finally { f.close(); }
});

test("native subscriptions react immediately when one conversation changes models", async () => {
  const f = await fixture();
  try {
    const a = f.context("a", "cp-api"), b = f.context("b", "cp-pool");
    const projected = f.quota.resolve(f.root, a.chain);
    const values = [];
    const unsubscribe = f.store.sub(projected, () => values.push(f.store.get(projected)));
    assert.equal(f.store.get(projected), false);
    a.setModel("official");
    assert.equal(f.store.get(projected), true);
    assert.equal(b.read(f.quota), false);
    a.setModel("cp-pool");
    assert.equal(f.store.get(projected), false);
    assert.deepEqual(values, [true, false]);
    unsubscribe();
  } finally { f.close(); }
});

test("pending native selection takes precedence over the previous turn and never reads a global picker", async () => {
  const f = await fixture();
  try {
    const a = f.context("a", "official"), b = f.context("b", "official");
    f.pending.set(["conversation", "a"], { model: "cp-api" });
    assert.equal(a.read(f.quota), false);
    assert.equal(b.read(f.quota), true);
    f.pending.set(["conversation", "a"], { model: "official" });
    assert.equal(a.read(f.quota), true);
  } finally { f.close(); }
});

test("each new draft uses its own private native model state and tracks later edits", async () => {
  const f = await fixture();
  try {
    const a = f.context(null, null, { kind: "new", homeDraftKey: "unrelated-home-key", resolvedDraftIdentity: "draft-a" });
    const b = f.context(null, null, { clientThreadId: "draft-b" });
    const draftA = atom({ isManuallyChanged: true, modelSettings: { model: "cp-api" }, serviceTier: null });
    const draftB = atom({ isManuallyChanged: true, modelSettings: { model: "official" }, serviceTier: null });
    f.root.familyBindings.set({ kind: "signal-family" }, new Map([
      ["draft-a", { value: { atom: draftA, store: f.store, get: () => f.store.get(draftA) } }],
      ["draft-b", { value: { atom: draftB, store: f.store, get: () => f.store.get(draftB) } }],
    ]));
    const projected = f.quota.resolve(f.root, a.chain);
    const unsub = f.store.sub(projected, () => {});
    assert.equal(f.store.get(projected), false);
    assert.equal(b.read(f.quota), true);
    f.store.set(draftA, value => ({ ...value, modelSettings: { model: "official" } }));
    assert.equal(f.store.get(projected), true);
    unsub();
  } finally { f.close(); }
});

test("unselected drafts inherit the native config model and explicit official selection stops fallback", async () => {
  const f = await fixture();
  try {
    const a = f.context(null, null);
    f.config.set({ hostId: "local", cwd: "/project" }, { data: { model: "cp-api" } });
    assert.equal(a.read(f.quota), false);
    f.pending.set(["default", "local", "/project"], { model: "official" });
    assert.equal(a.read(f.quota), true);
  } finally { f.close(); }
});

test("Reserve state is projected only in the managed composer's context", async () => {
  const f = await fixture();
  try {
    const api = f.context("api", "cp-api"), official = f.context("official", "official");
    assert.deepEqual({ ...api.readFamily(f.reserve.TF) }, { active: false, eligible: false, hardBlocked: false });
    for (const family of [f.reserve.qM, f.reserve.F9]) {
      assert.equal(api.readFamily(family), false);
      assert.equal(official.readFamily(family), true);
      assert.equal(f.store.get(family.resolve(f.root, new Map(), "local").resolve(f.root, new Map())), true);
    }
  } finally { f.close(); }
});

test("catalog changes revoke exemptions and unrelated policy state remains intact", async () => {
  const f = await fixture();
  try {
    const api = f.context("api", "cp-api"), projected = f.quota.resolve(f.root, api.chain);
    const unsub = f.store.sub(projected, () => {});
    assert.equal(f.store.get(projected), false);
    const policy = atom(true);
    f.catalog.delete("cp-api");
    f.controller.refreshCatalog();
    assert.equal(f.store.get(projected), true);
    assert.equal(f.store.get(policy), true);
    f.catalog.set("cp-api", {});
    f.controller.refreshCatalog();
    assert.equal(f.store.get(projected), false);
    f.controller.destroy();
    assert.equal(f.store.get(projected), true);
    unsub();
  } finally { f.close(); }
});

test("unknown, remote and nonlocal composer contexts retain native limits", async () => {
  const f = await fixture();
  try {
    assert.equal(f.context("a", "cp-deleted").read(f.quota), true);
    const remote = f.context("remote", "cp-api");
    f.location.set("remote", { hostId: "remote", cwd: "/project" });
    assert.equal(remote.read(f.quota), true);
    assert.equal(f.context(null, null, { kind: "chatgpt" }).read(f.quota), true);
  } finally { f.close(); }
});

test("unsupported native module contracts remain untouched", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { runScripts: "dangerously" });
  try {
    dom.window.eval(coreScript);
    dom.window.eval(script);
    const f = nativeFixture(dom, { a6kU() {} });
    assert.equal(f.installed, false);
    assert.equal(f.context("a", "cp-api").read(f.quota), true);
    f.controller.destroy();
  } finally { dom.window.close(); }
});

test("catalog discovery works before legacy request-client or manager discovery", async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { runScripts: "dangerously" });
  try {
    dom.window.document.getElementById("root").__reactContainer$fixture = {};
    let loads = 0;
    dom.window.__codexPlusModelRouting = { loadCatalog: async () => { loads++; } };
    dom.window.eval(coreScript);
    dom.window.eval(script);
    await dom.window.__codexPlusQuotaRouting.install();
    assert.equal(loads, 1);
    dom.window.__codexPlusQuotaRouting.destroy();
  } finally { dom.window.close(); }
});

for (const modern of [false, true]) test("signal-graph composer tracks pending and saved models on " + (modern ? "0.179" : "older clients"), async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { runScripts: "dangerously" });
  try {
    dom.window.eval(coreScript);
    dom.window.eval(script);
    const resolveSym = Symbol("maitai.resolveFamilyMemberInternal");
    function makeSignal(initial) {
      let current = initial;
      const listeners = new Set();
      return {
        get: () => current,
        latest: () => current,
        set(next) { current = typeof next === "function" ? next(current) : next; for (const fn of listeners) fn(); },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      };
    }
    const graph = {
      signal$(_label, initial) { return makeSignal(initial); },
      derived$(_label, compute) { return { get: () => compute(), latest: () => compute(), subscribe: () => () => {} }; },
    };
    const rootScope = { id: Symbol("root") };
    const composer = { __scopeBrand: "ComposerScope", id: Symbol("composer") };
    const root = { token: rootScope, graph, familyBindings: new Map() };
    function makeFamily(initial, kind = "readable-family") {
      const members = new Map();
      return {
        scope: rootScope,
        kind,
        [resolveSym](_r, _c, key) {
          const k = JSON.stringify(key);
          if (!members.has(k)) members.set(k, { cacheKey: k, value: makeSignal(typeof initial === "function" ? initial(key) : initial) });
          return members.get(k);
        },
        resolve(r, c, key) { return this[resolveSym](r, c, key).value; },
        read(r, c, key, readSignal) { const sig = this[resolveSym](r, c, key).value; return readSignal ? readSignal(sig) : sig.get(); },
        set(key, value) { this[resolveSym](root, new Map(), key).value.set(value); },
      };
    }
    const quotaSignal = makeSignal(true);
    const quota = { scope: rootScope, resolve: () => quotaSignal };
    const reserve = {
      statusFam: makeFamily({ active: true, eligible: true, hardBlocked: true }),
      activeFam: makeFamily(true),
      blockedFam: makeFamily(true),
    };
    const draftIdentity = { scope: composer, resolve: (_r, chain) => makeSignal(chain.get(composer.id).value.clientThreadId) };
    const conversation = makeFamily(null);
    const location = makeFamily({ hostId: "local", cwd: "/repo" });
    const config = makeFamily({ data: { model: "official" } });
    const pending = makeFamily(null);
    const reasons = makeFamily("reserve-limit,usage-limit");
    const draftSettings = makeFamily({ isManuallyChanged: false, modelSettings: null, serviceTier: null }, "signal-family");
    const modules = {
      qMod: modern ? { U: quota, o: reasons } : { U: quota },
      rMod: reserve,
      cMod: { PR: composer, fC: draftIdentity },
      Biv6: modern ? { O: makeFamily(null), dX: conversation } : { aG: conversation },
      lMod: { XH: location },
      cfgMod: { J: config },
      pMod: modern ? { E: makeFamily(null), m: pending } : { mE: pending },
      dMod: { mF: draftSettings },
      ctxMod: {
        G(_token, chain, node, { readSignal } = {}) {
          const read = readSignal || ((sig) => sig.get());
          return {
            value: node.value,
            get(descriptor, key) {
              return descriptor.kind ? descriptor.read(root, chain, key, read) : read(descriptor.resolve(root, chain));
            },
          };
        },
      },
    };
    const req = (id) => modules[id];
    req.m = {
      qMod: modern ? () => "authenticatedAccountId accountStructure rate_limit windowMinutes reserve-limit usage-limit"
        : () => "authenticatedAccountId accountStructure rate_limit windowMinutes",
      rMod: () => "hardBlocked eligible rate_limit_upsell",
      cMod: () => '"ComposerScope"',
      lMod: () => "activeLocalProjectCwd conversationCwd conversationHostId",
      cfgMod: () => '"user-saved-config"',
      pMod: () => "selection target write",
      dMod: () => "isManuallyChanged modelSettings serviceTier modelSettingsPersistAsDefault",
      ctxMod: () => "liveContext readSignal getOwnValue",
    };
    const catalog = new Map([["cp-pool-a", {}]]);
    dom.window.__codexPlusModelRouting = { state: { byRoute: catalog }, refreshNativeModelQueries() {} };
    const ctrl = dom.window.__codexPlusQuotaRouting;
    assert.equal(ctrl.installRuntimeForTest(req), true);
    assert.equal(ctrl.health().engine, "signal-graph");
    const child = { token: composer, value: { kind: "local", conversationId: "t1", clientThreadId: "t1" } };
    const chain = new Map([[rootScope.id, root], [composer.id, child]]);
    const projected = quota.resolve(root, chain);
    const block = reasons.resolve(root, chain, "local");
    conversation.set("t1", { settings: { model: "official" } });
    assert.equal(projected.get(), true);
    pending.set(["conversation", "t1"], { model: "cp-pool-a" });
    assert.equal(projected.get(), false, "read pending model for this conversation");
    conversation.set("t1", { settings: { model: "cp-pool-a" } });
    pending.set(["conversation", "t1"], null);
    assert.equal(projected.get(), false, "saved model remains selected after pending clears");
    if (modern) {
      assert.equal(block.get(), "", "composer reads the combined host reasons");
      const raw = reasons.resolve(root, new Map([[rootScope.id, root]]), "local");
      assert.equal(raw.get(), "reserve-limit,usage-limit");
      const sibling = { token: composer, value: { kind: "local", conversationId: "t2", clientThreadId: "t2" } };
      const siblingChain = new Map([[rootScope.id, root], [composer.id, sibling]]);
      conversation.set("t2", { settings: { model: "official" } });
      assert.equal(reasons.resolve(root, siblingChain, "local").get(), raw.get());
      assert.equal(reasons.resolve(root, chain, "remote").get(), raw.get());
      reasons.set("local", "usage-limit,policy,environment-busy,reserve-limit");
      assert.equal(block.get(), "policy,environment-busy");
      pending.set(["conversation", "t1"], { model: "official" });
      assert.equal(block.get(), raw.get());
      pending.set(["conversation", "t1"], null);
      catalog.delete("cp-pool-a");
      ctrl.refreshCatalog();
      assert.equal(block.get(), raw.get());
      catalog.set("cp-pool-a", {});
      ctrl.refreshCatalog();
      assert.equal(block.get(), "policy,environment-busy");
    }
    assert.equal(quota.resolve(root, chain).get(), false);
    assert.equal(quota.resolve(root, new Map([[rootScope.id, root]])).get(), true);
    assert.equal(ctrl.isLoginQuotaBlocked(), true);
    assert.equal(reserve.blockedFam[resolveSym](root, chain, "local").value.get(), false);
    assert.equal(reserve.statusFam[resolveSym](root, chain, "local").value.get().hardBlocked, false);
    assert.equal(reserve.blockedFam[resolveSym](root, new Map([[rootScope.id, root]]), "local").value.get(), true);
    conversation.set("t1", { settings: { model: "official" } });
    assert.equal(quota.resolve(root, chain).get(), true);
    if (modern) assert.equal(block.get(), "usage-limit,policy,environment-busy,reserve-limit");
    ctrl.destroy();
  } finally { dom.window.close(); }
});

test("never invokes unloaded async module ids or poisons Rspack require.c error cache", () => {
  const dom = new JSDOM("<!doctype html><body></body>", { runScripts: "dangerously" });
  try {
    dom.window.eval(coreScript);
    dom.window.eval(script);
    const cache = {};
    const factories = {
      // Throwing module that mimics an early probe failure on an unrelated factory.
      badMod(_m, _e, _r) { throw new Error("selection target write boom"); },
    };
    // Exact Rspack runtime behavior observed in ChatGPT Desktop 0.179.0:
    // calling u(id) before its async chunk populates factories[id] permanently caches c.error.
    function rspackRequire(id) {
      const cached = cache[id];
      if (cached !== undefined) {
        if (cached.error !== undefined) throw cached.error;
        return cached.exports;
      }
      const mod = (cache[id] = { id, exports: {} });
      try {
        factories[id].call(mod.exports, mod, mod.exports, rspackRequire);
      } catch (err) {
        mod.error = err;
        throw err;
      }
      return mod.exports;
    }
    rspackRequire.m = factories;
    rspackRequire.c = cache;

    const ctrl = dom.window.__codexPlusQuotaRouting;
    // Eklu, a6kU, eLmE, Sd8U, etc. are not in factories yet.
    assert.equal(ctrl.installRuntimeForTest(rspackRequire), false);
    // Neither unloaded preferred ids nor throwing probed factories may remain poisoned in require.c.
    assert.equal(Object.hasOwn(cache, "Eklu"), false);
    assert.equal(Object.hasOwn(cache, "a6kU"), false);
    assert.equal(Object.hasOwn(cache, "badMod"), false);

    // Once the async chunk loads Eklu later, importing it succeeds cleanly without TypeError.
    factories.Eklu = (_m, exports) => { exports.loaded = true; };
    assert.deepEqual(rspackRequire("Eklu"), { loaded: true });
    ctrl.destroy();
  } finally { dom.window.close(); }
});
