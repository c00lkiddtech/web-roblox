// Runs a port of RoValra (GPL-3.0, https://github.com/NotValra/RoValra) inside
// Scramjet 2 frames, in place of the Chrome extension it normally is.
// Unofficial; not affiliated with or endorsed by RoValra or Roblox.
//
//   import { ManagedPlugin } from "@mercuryworkshop/scramjet-controller";
//   import { createRovalraPlugin } from "./integrations/rovalra/plugin.js";
//
//   const rovalra = createRovalraPlugin(ManagedPlugin, { ext: "/ext/rovalra/" });
//   controller.createFrame(iframe, { plugins: [rovalra, webbloxLaunch] });
//
// How it maps the extension onto the proxy:
//   * Files: the extension is reachable at <page origin>/.webblox-ext/rovalra/…
//     inside proxied pages. A fetch hook answers those paths from `ext` on this
//     server, *before* Scramjet's rewriting, so its scripts get rewritten like
//     any page script (location, cookies and fetch all see roblox.com).
//   * Content scripts: the HTML hook adds the manifest's content-script tags at
//     the top of <head>; Scramjet then puts its own client in front of them, so
//     they run after the proxy is up and before the page's scripts, like
//     run_at: document_start. They only act in a frame's top-level page.
//     The isolated-world script gets `chrome` as a function parameter instead
//     of a global, so roblox.com's own scripts never see it.
//   * Background: runs in a hidden same-origin iframe. Its requests to Roblox
//     and RoValra's API go out through an open proxied page's fetch, so they
//     carry that page's proxy cookies.

import { createExtensionRuntime, indexedDbBackend } from "./runtime.js";

export const PLUGIN_NAME = "webblox-rovalra";
export const VIRTUAL_PREFIX = "/.webblox-ext/rovalra/";
export const GLOBAL_KEY = "__webbloxRovalra";
const PAGE_HOSTS = /(^|\.)roblox\.com$/i;
const PROXIED_HOSTS = /(^|\.)(roblox\.com|rbxcdn\.com|rovalra\.com)$/i;

// Content scripts as in RoValra 2.7.4's manifest; replaced by the manifest's
// own list once it has loaded.
const DEFAULT_CONTENT_SCRIPTS = [
  { js: ["intercept.js"], world: "MAIN" },
  { js: ["public/Assets/data/serverid_extractor.js"], world: "MAIN" },
  { js: ["content.js"], css: ["css/sitewide.css", "css/rovalra.css"] },
];

/** True for an extension path inside a proxied page. */
export function isVirtualUrl(url) {
  return PAGE_HOSTS.test(url.hostname) && url.pathname.startsWith(VIRTUAL_PREFIX);
}

/** Extension-relative path from a virtual URL, or null if it's unsafe. */
export function virtualPath(url) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname.slice(VIRTUAL_PREFIX.length));
  } catch {
    return null;
  }
  if (!rel || rel.includes("\\") || rel.includes("\0") || rel.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
  return rel;
}

/**
 * Wraps one of the manifest's content scripts for the page. Every script is
 * gated on the per-page global, which only top-level roblox.com pages get.
 */
export function wrapContentScript(code, world) {
  const gate = `typeof ${GLOBAL_KEY} !== "undefined" && ${GLOBAL_KEY}`;
  if (world === "MAIN") return `if (${gate}) {\n(function () {\n${code}\n})();\n}\n`;
  return `if (${gate}) {\n(function (chrome, browser) {\n${code}\n}).call(globalThis, ${GLOBAL_KEY}.chrome, ${GLOBAL_KEY}.chrome);\n}\n`;
}

/** The ordered list of tags a page gets: CSS first, then scripts. */
export function contentTags(scripts) {
  const tags = [];
  for (const cs of scripts) for (const href of cs.css ?? []) tags.push({ name: "link", attribs: { rel: "stylesheet", href } });
  for (const cs of scripts) for (const src of cs.js ?? []) tags.push({ name: "script", attribs: { src } });
  return tags;
}

/**
 * Inserts tags at the top of <head> in a domhandler tree (Scramjet's parsed
 * page). Element nodes are built with the tree's own Element class.
 * @returns {boolean} whether anything was inserted
 */
export function prependToHead(root, tags, base) {
  const isTag = (n) => n && (n.type === "tag" || n.type === "script" || n.type === "style");
  const html = root.children?.find((n) => isTag(n) && n.name === "html");
  if (!html) return false;
  const Element = html.constructor;
  let head = html.children.find((n) => isTag(n) && n.name === "head");
  if (!head) {
    head = new Element("head", {}, []);
    head.parent = html;
    html.children.unshift(head);
  }
  const nodes = tags.map(({ name, attribs }) => {
    const a = { ...attribs };
    if (a.src) a.src = base + a.src;
    if (a.href) a.href = base + a.href;
    a["data-webblox-ext"] = "rovalra";
    const el = new Element(name, a, [], name === "script" ? "script" : "tag");
    el.parent = head;
    return el;
  });
  head.children.unshift(...nodes);
  head.children.forEach((n, i, all) => {
    n.prev = all[i - 1] ?? null;
    n.next = all[i + 1] ?? null;
  });
  return nodes.length > 0;
}

const TYPES = { js: "text/javascript", css: "text/css", json: "application/json", png: "image/png", svg: "image/svg+xml", webp: "image/webp", gif: "image/gif", jpg: "image/jpeg", woff2: "font/woff2", ttf: "font/ttf", rbxm: "application/octet-stream", html: "text/html", wasm: "application/wasm" };

/**
 * @param {typeof import("@mercuryworkshop/scramjet-controller").ManagedPlugin} ManagedPlugin
 * @param {{
 *   ext?: string,                   // where this server serves extensions/rovalra/ (default "/ext/rovalra/")
 *   openUrl?: (url: string) => void, // chrome.tabs.create (default: new browser tab)
 *   fetchImpl?: typeof fetch,       // custom fetch (optional)
 * }} [options]
 */
export function createRovalraPlugin(ManagedPlugin, options = {}) {
  const extBase = new URL(options.ext ?? "/ext/rovalra/", globalThis.location?.href ?? "http://localhost/").href;
  const doFetch = options.fetchImpl ?? ((...a) => globalThis.fetch(...a));
  const manifest = {};
  let scripts = DEFAULT_CONTENT_SCRIPTS;
  const worldOf = new Map(DEFAULT_CONTENT_SCRIPTS.flatMap((cs) => (cs.js ?? []).map((f) => [f, cs.world])));

  const manifestReady = doFetch(new URL("manifest.json", extBase))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`manifest.json: HTTP ${r.status}`))))
    .then((m) => {
      Object.assign(manifest, m);
      const list = (m.content_scripts ?? []).filter((cs) => (cs.matches ?? []).some((p) => /roblox\.com/.test(p)));
      if (list.length) {
        scripts = list.map((cs) => ({ js: cs.js ?? [], css: cs.css ?? [], world: cs.world }));
        worldOf.clear();
        for (const cs of scripts) for (const f of cs.js) worldOf.set(f, cs.world);
      }
    })
    .catch((err) => console.warn(`[rovalra] couldn't load the extension manifest (${err.message}); run npm run fetch-rovalra`));

  const runtime = createExtensionRuntime({
    manifest,
    backend: indexedDbBackend("webblox-ext-rovalra"),
    channel: "webblox-ext-rovalra",
    openUrl: options.openUrl ?? ((url) => globalThis.open(url, "_blank")),
    extensionId: "rovalra-webblox-port",
  });

  // ---- background -----------------------------------------------------------

  let background = null;
  function startBackground() {
    if (background || !globalThis.document) return background;
    background = (async () => {
      await manifestReady;
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.setAttribute("aria-hidden", "true");
      frame.title = "RoValra background";
      document.body.append(frame);
      const win = frame.contentWindow;
      const chrome = runtime.background(win, { baseUrl: extBase });
      const nativeFetch = win.fetch.bind(win);
      win.fetch = (input, init) => proxiedFetch(win, nativeFetch, input, init);
      const res = await doFetch(new URL(manifest.background?.service_worker ?? "background.js", extBase));
      if (!res.ok) throw new Error(`background script: HTTP ${res.status}`);
      const code = await res.text();
      new win.Function("chrome", "browser", `${code}\n//# sourceURL=${new URL("background.js", extBase).href}`)(chrome, chrome);
      await runtime.lifecycle();
      return win;
    })().catch((err) => console.error("[rovalra] background failed to start:", err));
    return background;
  }

  // The background lives on this server's origin, so Roblox requests made
  // there would skip the proxy. Send them through a proxied page instead.
  async function proxiedFetch(bgWin, nativeFetch, input, init = {}) {
    const isReq = input && typeof input === "object" && "url" in input && typeof input.clone === "function";
    const url = new URL(isReq ? input.url : String(input), bgWin.location.href);
    if (!PROXIED_HOSTS.test(url.hostname)) return nativeFetch(input, init);
    const plain = {
      method: init.method ?? (isReq ? input.method : "GET"),
      headers: [...new Headers(init.headers ?? (isReq ? input.headers : undefined))],
      credentials: init.credentials ?? (isReq ? input.credentials : "include"),
      redirect: init.redirect ?? "follow",
      body: init.body ?? (isReq && !/^(GET|HEAD)$/i.test(input.method) ? await input.clone().arrayBuffer() : undefined),
      signal: init.signal,
    };
    const page = await waitForPage(10_000);
    if (!page) throw new TypeError("RoValra: no proxied roblox.com page is open to send this request through");
    return page.fetch(url.href, plain);
  }

  async function waitForPage(ms) {
    const until = Date.now() + ms;
    for (;;) {
      const win = runtime.contentWindows().find((w) => !w.closed);
      if (win) return win;
      if (Date.now() > until) return null;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  // ---- extension files inside proxied pages -----------------------------------

  async function serveVirtual(url) {
    const rel = virtualPath(url);
    if (!rel) return new Response("bad path", { status: 400 });
    await manifestReady;
    const res = await doFetch(new URL(rel.split("/").map(encodeURIComponent).join("/"), extBase));
    const ext = rel.split(".").pop().toLowerCase();
    const headers = {
      "content-type": TYPES[ext] ?? res.headers.get("content-type") ?? "application/octet-stream",
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
    };
    if (!res.ok) return new Response("not found", { status: 404, headers });
    if (ext === "js" && worldOf.has(rel)) {
      return new Response(wrapContentScript(await res.text(), worldOf.get(rel)), { status: 200, headers });
    }
    return new Response(await res.arrayBuffer(), { status: 200, headers });
  }

  // ---- per-page content context ---------------------------------------------

  function attachPage(frame, win, client) {
    const pageUrl = () => {
      try {
        return String(client?.url?.href ?? client?.url ?? "");
      } catch {
        return "";
      }
    };
    let origin;
    try {
      origin = new URL(pageUrl()).origin;
    } catch {
      return;
    }
    if (!PAGE_HOSTS.test(new URL(origin).hostname)) return;
    const base = origin + VIRTUAL_PREFIX;
    const doc = () => win.document;
    const addScript = (props) => {
      const s = doc().createElement("script");
      Object.assign(s, props);
      (doc().head ?? doc().documentElement).append(s);
    };
    const page = runtime.content(win, {
      baseUrl: base,
      getUrl: pageUrl,
      getTitle: () => doc()?.title ?? "",
      navigate: (u) => frame.go(u),
      inject: {
        func: (src, args) => addScript({ textContent: `(${src}).apply(null, ${JSON.stringify(args ?? [])});` }),
        file: (f) => addScript({ src: base + String(f).replace(/^\/+/, "") }),
        css: (css) => {
          const st = doc().createElement("style");
          st.textContent = css;
          (doc().head ?? doc().documentElement).append(st);
        },
        cssFile: (f) => {
          const l = doc().createElement("link");
          l.rel = "stylesheet";
          l.href = base + String(f).replace(/^\/+/, "");
          (doc().head ?? doc().documentElement).append(l);
        },
      },
    });
    Object.defineProperty(win, GLOBAL_KEY, { value: Object.freeze({ chrome: page.chrome }), configurable: true });
    win.addEventListener("pagehide", () => page.dispose(), { once: true });
    startBackground();
  }

  // ---- the plugin -------------------------------------------------------------

  class RovalraPlugin extends ManagedPlugin {
    constructor() {
      super(PLUGIN_NAME, []);
    }
    install(frame) {
      super.install?.(frame);
      const fetchHooks = frame.hooks?.fetch ?? frame.fetchHandler?.hooks?.fetch;
      const htmlHooks = frame.context?.hooks?.rewriter?.html ?? frame.fetchHandler?.hooks?.rewriter?.html;

      // Answer extension paths before the network, so Scramjet still rewrites them.
      this.tap(fetchHooks.request, async (_ctx, props) => {
        const url = props.url instanceof URL ? props.url : new URL(String(props.url));
        if (isVirtualUrl(url)) props.earlyResponse = await serveVirtual(url);
      });

      // Put the content-script tags at the top of roblox.com pages.
      this.tap(htmlHooks.pre, ({ handler, meta, htmlcontext }) => {
        if (!htmlcontext?.loadScripts || htmlcontext.inline) return;
        const origin = meta?.origin;
        if (!origin || !PAGE_HOSTS.test(origin.hostname)) return;
        prependToHead(handler.root, contentTags(scripts), `${origin.origin}${VIRTUAL_PREFIX}`);
      });

      // Give the frame's top-level page its chrome object before scripts run.
      this.tap(frame.hooks.init.pre, ({ window: win, client, isTopLevel }) => {
        if (isTopLevel) attachPage(frame, win, client);
      });
    }
  }
  return new RovalraPlugin();
}
