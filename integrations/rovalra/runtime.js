// A small Chrome-extension runtime: enough of chrome.* for an MV3 extension's
// content scripts and background script to run as ordinary page code.
//
// One runtime per controller page. Each script context (the background, and
// one per proxied roblox.com frame) gets its own `chrome` object from it; they
// share storage and talk through runtime/tabs messaging just as in Chrome.
//
// Values crossing between contexts are structured-cloned into the receiving
// window's realm, so `instanceof Array` etc. behave as the extension expects.
//
// Not emulated (their events never fire, requests for them are refused):
// webRequest, webNavigation, contextMenus, cookies, and declarativeNetRequest
// rules (accepted and ignored). Features built on those stay off.

const NO_RECEIVER = "Could not establish connection. Receiving end does not exist.";
const NO_RESPONSE = "The message port closed before a response was received.";
// Permissions this runtime can honour. Everything else reports as not granted.
const GRANTED = new Set(["storage", "scripting", "declarativeNetRequest", "unlimitedStorage"]);

/** chrome.events.Event look-alike. */
export class ExtEvent {
  #listeners = [];
  addListener(fn) {
    if (typeof fn === "function" && !this.#listeners.includes(fn)) this.#listeners.push(fn);
  }
  removeListener(fn) {
    this.#listeners = this.#listeners.filter((l) => l !== fn);
  }
  hasListener(fn) {
    return this.#listeners.includes(fn);
  }
  hasListeners() {
    return this.#listeners.length > 0;
  }
  get listeners() {
    return [...this.#listeners];
  }
  dispatch(...args) {
    for (const l of this.#listeners) {
      try {
        l(...args);
      } catch (err) {
        console.error("[ext] listener failed:", err);
      }
    }
  }
}

function cloneInto(win, value) {
  if (value === undefined || value === null || typeof value !== "object") return value;
  const sc = win?.structuredClone ?? globalThis.structuredClone;
  try {
    return sc(value);
  } catch {
    try {
      return win?.JSON ? win.JSON.parse(JSON.stringify(value)) : JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }
}

function byteSize(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return 0;
  }
}

/** In-memory storage backend (tests, or when IndexedDB isn't available). */
export function memoryBackend(initial = {}) {
  const data = { local: { ...(initial.local ?? {}) } };
  return {
    async load() {
      return structuredClone(data);
    },
    async save(area, entries) {
      if (area === "local") data.local = structuredClone(entries);
    },
  };
}

/** IndexedDB backend: one object per area under a single key. */
export function indexedDbBackend(name, idb = globalThis.indexedDB) {
  const open = () =>
    new Promise((resolve, reject) => {
      const req = idb.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("areas");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  let dbp = null;
  const db = () => (dbp ??= open());
  const tx = async (mode, fn) => {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction("areas", mode);
      const out = fn(t.objectStore("areas"));
      t.oncomplete = () => resolve(out?.result);
      t.onerror = () => reject(t.error);
    });
  };
  return {
    async load() {
      const local = await tx("readonly", (s) => s.get("local"));
      return { local: local ?? {} };
    },
    async save(area, entries) {
      if (area !== "local") return;
      await tx("readwrite", (s) => s.put(entries, "local"));
    },
  };
}

/**
 * @param {{
 *   manifest: object,
 *   backend?: { load(): Promise<{local: object}>, save(area: string, entries: object): Promise<void> },
 *   channel?: string | null,               // BroadcastChannel name to sync storage across tabs
 *   openUrl?: (url: string) => void,       // tabs.create
 *   extensionId?: string,
 * }} opts
 */
export function createExtensionRuntime({ manifest, backend = memoryBackend(), channel = null, openUrl = () => {}, extensionId = "webblox-ext" }) {
  const areas = { local: {}, session: {} };
  const contexts = new Set();
  let nextTabId = 1;
  const ready = backend.load().then((saved) => {
    areas.local = saved?.local ?? {};
  });
  const bc = channel && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(channel) : null;

  function emitChange(area, changes, fromOtherTab = false) {
    if (!Object.keys(changes).length) return;
    for (const ctx of contexts) {
      const c = cloneInto(ctx.win, changes);
      ctx.events.storageChanged.dispatch(c, area);
      ctx.events.areaChanged[area]?.dispatch(cloneInto(ctx.win, changes));
    }
    if (!fromOtherTab && bc && area === "local") bc.postMessage({ area, changes });
  }
  bc?.addEventListener("message", (e) => {
    const { area, changes } = e.data ?? {};
    if (area !== "local" || !changes) return;
    for (const [k, { newValue }] of Object.entries(changes)) {
      if (newValue === undefined) delete areas.local[k];
      else areas.local[k] = newValue;
    }
    emitChange(area, changes, true);
  });

  const persist = (area) => (area === "local" ? backend.save("local", areas.local).catch((e) => console.error("[ext] storage save failed:", e)) : Promise.resolve());

  const storage = {
    async get(area, keys) {
      await ready;
      const all = areas[area];
      if (keys === null || keys === undefined) return structuredClone(all);
      if (typeof keys === "string") return keys in all ? { [keys]: structuredClone(all[keys]) } : {};
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in all).map((k) => [k, structuredClone(all[k])]));
      if (typeof keys === "object") return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in all ? structuredClone(all[k]) : d]));
      return {};
    },
    async set(area, items) {
      await ready;
      if (!items || typeof items !== "object") throw new TypeError("storage.set needs an object");
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) continue;
        const newValue = structuredClone(v);
        changes[k] = { oldValue: areas[area][k], newValue };
        if (changes[k].oldValue === undefined) delete changes[k].oldValue;
        areas[area][k] = newValue;
      }
      await persist(area);
      emitChange(area, changes);
    },
    async remove(area, keys) {
      await ready;
      const changes = {};
      for (const k of [].concat(keys ?? [])) {
        if (k in areas[area]) {
          changes[k] = { oldValue: areas[area][k] };
          delete areas[area][k];
        }
      }
      await persist(area);
      emitChange(area, changes);
    },
    async clear(area) {
      await ready;
      const changes = Object.fromEntries(Object.entries(areas[area]).map(([k, v]) => [k, { oldValue: v }]));
      areas[area] = {};
      await persist(area);
      emitChange(area, changes);
    },
    async bytes(area, keys) {
      await ready;
      const got = await storage.get(area, keys);
      return byteSize(got);
    },
  };

  /** Delivers a message to a context's onMessage listeners; resolves {response} or {error}. */
  function deliver(target, message, sender) {
    const listeners = target.events.message.listeners;
    if (!listeners.length) return Promise.resolve({ error: NO_RECEIVER });
    return new Promise((resolve) => {
      let settled = false;
      const reply = (response) => {
        if (settled) return;
        settled = true;
        resolve({ response });
      };
      let waiting = false;
      setTimeout(() => {
        for (const l of listeners) {
          let r;
          try {
            r = l(cloneInto(target.win, message), cloneInto(target.win, sender), (resp) => reply(cloneInto(globalThis, resp)));
          } catch (err) {
            console.error("[ext] onMessage listener failed:", err);
          }
          if (r === true) waiting = true;
          else if (r && typeof r.then === "function") {
            waiting = true;
            r.then((v) => reply(cloneInto(globalThis, v)), () => reply(undefined));
          }
        }
        if (!waiting && !settled) {
          settled = true;
          resolve({ error: NO_RESPONSE, empty: true });
        }
      }, 0);
    });
  }

  function makeContext(kind, win, info = {}) {
    const ctx = {
      kind,
      win,
      tabId: kind === "content" ? nextTabId++ : null,
      baseUrl: info.baseUrl,
      getUrl: info.getUrl ?? (() => win?.location?.href ?? ""),
      getTitle: info.getTitle ?? (() => win?.document?.title ?? ""),
      inject: info.inject ?? {},
      navigate: info.navigate ?? null,
      lastError: undefined,
      events: {
        message: new ExtEvent(),
        storageChanged: new ExtEvent(),
        areaChanged: { local: new ExtEvent(), session: new ExtEvent(), sync: new ExtEvent() },
        installed: new ExtEvent(),
        startup: new ExtEvent(),
      },
    };
    ctx.chrome = buildChrome(ctx);
    contexts.add(ctx);
    return ctx;
  }

  const tabOf = (ctx) => ({ id: ctx.tabId, index: 0, windowId: 1, active: true, highlighted: true, pinned: false, incognito: false, url: ctx.getUrl(), title: ctx.getTitle(), status: "complete" });
  const contentContexts = () => [...contexts].filter((c) => c.kind === "content");
  const backgroundContexts = () => [...contexts].filter((c) => c.kind === "background");

  function buildChrome(ctx) {
    // Chrome-style call: callback as last argument, otherwise a Promise.
    const call = (fn) => (...args) => {
      const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
      const p = Promise.resolve().then(() => fn(...args));
      if (!cb) return p.then((v) => cloneInto(ctx.win, v));
      p.then(
        (v) => {
          ctx.lastError = undefined;
          cb(cloneInto(ctx.win, v));
        },
        (err) => {
          ctx.lastError = { message: String(err?.message ?? err) };
          try {
            cb(undefined);
          } finally {
            ctx.lastError = undefined;
          }
        },
      );
      return undefined;
    };
    const stubEvent = () => new ExtEvent();
    const area = (name) => {
      const real = name === "sync" ? "local" : name;
      return {
        get: call((keys) => storage.get(real, keys)),
        set: call((items) => storage.set(real, items)),
        remove: call((keys) => storage.remove(real, keys)),
        clear: call(() => storage.clear(real)),
        getBytesInUse: call((keys) => storage.bytes(real, keys)),
        getKeys: call(async () => Object.keys(await storage.get(real, null))),
        setAccessLevel: call(() => undefined),
        onChanged: ctx.events.areaChanged[name],
        QUOTA_BYTES: name === "session" ? 10485760 : 10485760,
      };
    };

    // sendMessage keeps Chrome's quirk: with a callback, a missing receiver
    // shows up as lastError; with a promise, the promise rejects.
    const NOTHING = Symbol("no response");
    const sendTo = async (targets, message) => {
      const sender = ctx.kind === "content"
        ? { id: extensionId, url: ctx.getUrl(), origin: safeOrigin(ctx.getUrl()), tab: tabOf(ctx), frameId: 0, documentLifecycle: "active" }
        : { id: extensionId, url: `${ctx.baseUrl ?? ""}background.js` };
      if (!targets.length) throw new Error(NO_RECEIVER);
      const results = await Promise.all(targets.map((t) => deliver(t, message, sender)));
      const answered = results.find((r) => "response" in r);
      if (answered) return answered.response;
      if (results.every((r) => r.error === NO_RECEIVER)) throw new Error(NO_RECEIVER);
      return NOTHING; // listeners ran but none replied
    };
    // With a callback, a missing receiver or reply shows up as lastError; as a
    // promise, no receiver rejects and no reply resolves undefined (Chrome's behaviour).
    const sendMessageApi = (targetsOf) => (...args) => {
      const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
      // sendMessage([extensionId,] message [, options])
      const message = args.length >= 2 && typeof args[0] === "string" && args[0] === extensionId ? args[1] : args[0];
      const p = sendTo(targetsOf(), message);
      if (!cb) return p.then((v) => (v === NOTHING ? undefined : cloneInto(ctx.win, v)));
      const finish = (error, value) => {
        ctx.lastError = error ? { message: error } : undefined;
        try {
          cb(value);
        } finally {
          ctx.lastError = undefined;
        }
      };
      p.then(
        (v) => (v === NOTHING ? finish(NO_RESPONSE, undefined) : finish(null, cloneInto(ctx.win, v))),
        (err) => finish(err.message, undefined),
      );
      return undefined;
    };

    const findTab = (tabId) => contentContexts().find((c) => c.tabId === tabId);

    return {
      runtime: {
        id: extensionId,
        get lastError() {
          return ctx.lastError;
        },
        getURL: (path = "") => `${ctx.baseUrl ?? ""}${String(path).replace(/^\/+/, "")}`,
        getManifest: () => cloneInto(ctx.win, manifest),
        sendMessage: sendMessageApi(() => backgroundContexts().filter((b) => b !== ctx)),
        onMessage: ctx.events.message,
        onMessageExternal: stubEvent(),
        onInstalled: ctx.events.installed,
        onStartup: ctx.events.startup,
        onSuspend: stubEvent(),
        onConnect: stubEvent(),
        connect: () => ({ name: "", postMessage() {}, disconnect() {}, onMessage: stubEvent(), onDisconnect: stubEvent() }),
        getPlatformInfo: call(() => ({ os: "web", arch: "wasm", nacl_arch: "wasm" })),
        openOptionsPage: call(() => undefined),
        reload: () => {},
        setUninstallURL: call(() => undefined),
      },
      storage: {
        local: area("local"),
        session: area("session"),
        sync: area("sync"),
        managed: { get: call(() => ({})), onChanged: stubEvent() },
        onChanged: ctx.events.storageChanged,
      },
      tabs: {
        query: call((q = {}) => contentContexts().map(tabOf).filter((t) => !q.url || [].concat(q.url).some((p) => urlMatches(p, t.url)))),
        get: call((id) => {
          const t = findTab(id);
          if (!t) throw new Error(`No tab with id: ${id}.`);
          return tabOf(t);
        }),
        getCurrent: call(() => (ctx.kind === "content" ? tabOf(ctx) : undefined)),
        sendMessage: (tabId, ...rest) => sendMessageApi(() => [findTab(tabId)].filter(Boolean))(...rest),
        create: call(({ url } = {}) => {
          if (url) openUrl(url);
          return { id: -1, url };
        }),
        update: call((tabId, props) => {
          if (typeof tabId === "object") [tabId, props] = [ctx.tabId, tabId];
          const t = findTab(tabId);
          if (t && props?.url) (t.navigate ?? openUrl)(props.url);
          return t ? tabOf(t) : undefined;
        }),
        reload: call((tabId) => findTab(tabId ?? ctx.tabId)?.win?.location.reload()),
        remove: call(() => undefined),
        onUpdated: stubEvent(),
        onRemoved: stubEvent(),
        onActivated: stubEvent(),
      },
      windows: { remove: call(() => undefined), getCurrent: call(() => ({ id: 1, focused: true })), onRemoved: stubEvent(), WINDOW_ID_CURRENT: -2 },
      scripting: {
        executeScript: call(async ({ target, func, args = [], files, world } = {}) => {
          const t = findTab(target?.tabId);
          if (!t) throw new Error(`No tab with id: ${target?.tabId}.`);
          if (func) await t.inject.func?.(String(func), args, world);
          for (const f of files ?? []) await t.inject.file?.(f, world);
          return [{ frameId: 0, documentId: String(t.tabId), result: undefined }];
        }),
        insertCSS: call(async ({ target, css, files } = {}) => {
          const t = findTab(target?.tabId);
          if (!t) throw new Error(`No tab with id: ${target?.tabId}.`);
          if (css) await t.inject.css?.(css);
          for (const f of files ?? []) await t.inject.cssFile?.(f);
        }),
        removeCSS: call(() => undefined),
      },
      permissions: {
        contains: call(({ permissions = [], origins = [] } = {}) => permissions.every((p) => GRANTED.has(p)) && origins.every((o) => /roblox\.com/.test(o))),
        request: call(({ permissions = [] } = {}) => permissions.every((p) => GRANTED.has(p))),
        remove: call(() => true),
        getAll: call(() => ({ permissions: [...GRANTED], origins: ["*://*.roblox.com/*"] })),
        onAdded: stubEvent(),
        onRemoved: stubEvent(),
      },
      declarativeNetRequest: {
        updateEnabledRulesets: call(() => undefined),
        updateDynamicRules: call(() => undefined),
        updateSessionRules: call(() => undefined),
        getDynamicRules: call(() => []),
        getSessionRules: call(() => []),
        getEnabledRulesets: call(() => []),
      },
      webRequest: { onBeforeRedirect: stubEvent(), onBeforeRequest: stubEvent(), onCompleted: stubEvent(), onHeadersReceived: stubEvent(), onBeforeSendHeaders: stubEvent() },
      webNavigation: { onBeforeNavigate: stubEvent(), onCommitted: stubEvent(), onCompleted: stubEvent(), onHistoryStateUpdated: stubEvent() },
      contextMenus: { create: () => 0, update: call(() => undefined), remove: call(() => undefined), removeAll: call(() => undefined), onClicked: stubEvent() },
      notifications: {
        create: call((id, opts) => {
          const nid = typeof id === "string" ? id : `n${Date.now()}`;
          const o = typeof id === "string" ? opts : id;
          try {
            if (globalThis.Notification?.permission === "granted") new Notification(o?.title ?? "", { body: o?.message ?? "" });
          } catch {}
          return nid;
        }),
        clear: call(() => true),
        onClicked: stubEvent(),
        onClosed: stubEvent(),
      },
      cookies: {
        get: call(() => null),
        getAll: call(() => []),
        set: call(() => {
          throw new Error("chrome.cookies isn't available in this port");
        }),
        remove: call(() => {
          throw new Error("chrome.cookies isn't available in this port");
        }),
      },
      action: { setBadgeText: call(() => undefined), setBadgeBackgroundColor: call(() => undefined), setIcon: call(() => undefined), setTitle: call(() => undefined), onClicked: stubEvent() },
      i18n: { getMessage: () => "", getUILanguage: () => globalThis.navigator?.language ?? "en", getAcceptLanguages: call(() => [globalThis.navigator?.language ?? "en"]) },
    };
  }

  return {
    ready,
    /** Registers the background context; returns its chrome object. */
    background(win, { baseUrl } = {}) {
      return makeContext("background", win, { baseUrl }).chrome;
    },
    /**
     * Fires runtime.onInstalled (first run or new version) or onStartup in the
     * background, as Chrome does once the background script has loaded.
     */
    async lifecycle() {
      await ready;
      const KEY = "__webblox_installed_version";
      const version = String(manifest.version ?? "0");
      const previous = areas.local[KEY];
      const bgs = backgroundContexts();
      if (previous !== version) {
        areas.local[KEY] = version;
        await persist("local");
        const details = previous ? { reason: "update", previousVersion: previous } : { reason: "install" };
        for (const b of bgs) b.events.installed.dispatch(cloneInto(b.win, details));
      } else {
        for (const b of bgs) b.events.startup.dispatch();
      }
    },
    /** Registers a content context (one proxied page); returns { chrome, tabId, dispose }. */
    content(win, info) {
      const ctx = makeContext("content", win, info);
      return { chrome: ctx.chrome, tabId: ctx.tabId, dispose: () => contexts.delete(ctx) };
    },
    get contentCount() {
      return contentContexts().length;
    },
    /** Live content windows, newest first. */
    contentWindows() {
      return contentContexts().map((c) => c.win).reverse();
    },
  };
}

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

/** Minimal match-pattern check ("*://*.roblox.com/*" style). */
export function urlMatches(pattern, url) {
  if (pattern === "<all_urls>") return true;
  const m = /^(\*|https?):\/\/(\*|\*\.[^/]+|[^/*]+)(\/.*)$/.exec(pattern);
  if (!m) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const [, scheme, host, path] = m;
  if (scheme !== "*" && `${scheme}:` !== u.protocol) return false;
  if (host !== "*") {
    if (host.startsWith("*.")) {
      const base = host.slice(2);
      if (u.hostname !== base && !u.hostname.endsWith(`.${base}`)) return false;
    } else if (u.hostname !== host) return false;
  }
  const re = new RegExp(`^${path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return re.test(u.pathname + u.search);
}
