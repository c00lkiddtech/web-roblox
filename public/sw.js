// webblox service worker, scope /play/.
//
// The engine (page and its pthread workers) calls *.roblox.com and
// *.rbxcdn.com directly with fetch/XHR. Those requests land here; each one is
// handed to a player page, which sends it through epoxy + Wisp and posts the
// answer back. Same-origin requests (the engine files) are left alone.
//
// Feature flags are answered from the copy pinned next to the engine, so a
// later Roblox flag push can't break this engine build.

const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
const FLAGS_URL = /^https:\/\/clientsettingscdn\.roblox\.com\/v2\/settings\/application\/[^/?#]+(\/bucket\/[^?#]*)?(\?|#|$)/;
const ENGINE_BASE = new URL("engine/", self.registration.scope).href;
const PINNED_FLAGS = new URL("flags.json", ENGINE_BASE).href;
// Written by engine-install.js when the engine is installed in this browser.
const META_CACHE = "webblox-engine-meta";
const ENGINE_CACHE_PREFIX = "webblox-engine-version-";
const ANSWER_TIMEOUT_MS = 90_000;

// Flag overrides a player page asked for just before booting the engine
// (e.g. WebGL when the browser has no WebGPU adapter).
let flagOverrides = {};

// Player pages that said they're ready to relay. Lost if the worker restarts;
// then any open player window is tried.
const ready = new Set();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  if (event.data?.type === "webblox:ready" && event.source?.id) ready.add(event.source.id);
  if (event.data?.type === "webblox:bye" && event.source?.id) ready.delete(event.source.id);
  if (event.data?.type === "webblox:flags" && event.data.flags && typeof event.data.flags === "object") {
    flagOverrides = Object.fromEntries(Object.entries(event.data.flags).filter(([k, v]) => /^[A-Za-z]\w*$/.test(k) && typeof v === "string"));
  }
});

// Pages from hosts that can't send COOP/COEP (GitHub Pages, any static
// host) get them from here, which makes the page cross-origin isolated.
const ISOLATION_HEADERS = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};
async function isolatedPage(req) {
  const res = await fetch(req);
  if (res.type === "opaqueredirect" || res.status === 0) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(ISOLATION_HEADERS)) headers.set(k, v);
  const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(nullBody ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.mode === "navigate" && url.origin === self.location.origin && url.href.startsWith(self.registration.scope)) {
    event.respondWith(isolatedPage(event.request));
    return;
  }
  if (url.href.startsWith(ENGINE_BASE) && (event.request.method === "GET" || event.request.method === "HEAD")) {
    event.respondWith(engineFile(event.request));
    return;
  }
  if (url.origin === self.location.origin) return;
  if (url.protocol !== "https:" || !ROBLOX_HOST.test(url.hostname)) return;
  // Roblox's engine CDN sends CORS + CORP itself: let the in-page installer
  // download straight from it instead of through the relay.
  if (url.hostname === "setup.rbxcdn.com") return;
  // The installer fetches live flags to pin (no-store, no credentials); the
  // engine's own flag requests still get the pinned copy below.
  if (FLAGS_URL.test(event.request.url) && event.request.cache === "no-store" && event.request.credentials === "omit") return;
  event.respondWith(answer(event));
});

// Headers the engine needs to read cross-origin responses (x-csrf-token
// among them) inside a COEP require-corp page.
function corsHeaders(names) {
  return {
    "access-control-allow-origin": self.location.origin,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": [...new Set(names)].join(", "),
    "cross-origin-resource-policy": "cross-origin",
    vary: "origin",
  };
}

function build(status, statusText, headerList, body) {
  const headers = new Headers();
  for (const [k, v] of headerList) {
    try {
      headers.append(k, v);
    } catch {}
  }
  for (const [k, v] of Object.entries(corsHeaders(headerList.map(([k]) => k)))) headers.set(k, v);
  const nullBody = status === 101 || status === 204 || status === 205 || status === 304;
  const safeStatus = status >= 200 && status <= 599 ? status : 502;
  return new Response(nullBody ? null : body, { status: safeStatus, statusText, headers });
}

const failure = (message) => build(502, "Bad Gateway", [["content-type", "text/plain; charset=utf-8"]], `webblox relay: ${message}`);

// ---- engine files ------------------------------------------------------------
// Served from the copy installed in this browser (engine-install.js). Game
// assets aren't installed up front: each is fetched from Roblox's CDN the
// first time the engine asks for it, then kept. The server never hosts any.
// Every answer carries the isolation headers: a worker script without COEP
// would run without SharedArrayBuffer and the engine's threads would fail.

const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};
const engineTypes = { js: "text/javascript", wasm: "application/wasm", json: "application/json", txt: "text/plain" };

function isolated(res, extra = {}) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...ISOLATION, ...extra })) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
const missing = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain", ...ISOLATION } });

// WebClient.wasm is stored gzip-compressed (x-webblox-encoding: gzip) to keep
// the install small; inflate it on the way out.
function unpackedHeaders(stored) {
  const headers = new Headers(stored.headers);
  if (headers.get("x-webblox-encoding") === "gzip") {
    const size = headers.get("x-webblox-size");
    headers.delete("x-webblox-encoding");
    headers.delete("x-webblox-size");
    if (size) headers.set("content-length", size);
    else headers.delete("content-length");
  }
  return headers;
}
function unpack(stored) {
  if (stored.headers.get("x-webblox-encoding") !== "gzip" || !stored.body) return stored;
  return new Response(stored.body.pipeThrough(new DecompressionStream("gzip")), { status: 200, headers: unpackedHeaders(stored) });
}
async function packWasm(upload) {
  const base = `https://setup.rbxcdn.com/webclient/${upload}-RobloxWebClient/`;
  let res = await fetch(base + "WebClient.wasm.br", { mode: "cors", credentials: "omit" });
  if (!res.ok) res = await fetch(base + "WebClient.wasm", { mode: "cors", credentials: "omit" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  let raw = 0;
  const packed = res.body
    .pipeThrough(new TransformStream({ transform(c, ctl) { raw += c.byteLength; ctl.enqueue(c); } }))
    .pipeThrough(new CompressionStream("gzip"));
  const blob = await new Response(packed).blob();
  return new Response(blob, { headers: { "content-type": "application/wasm", "x-webblox-encoding": "gzip", "x-webblox-size": String(raw) } });
}

async function browserEngine() {
  try {
    const hit = await (await caches.open(META_CACHE)).match(new URL("__installed.json", ENGINE_BASE).href);
    return hit ? await hit.json() : null;
  } catch {
    return null;
  }
}

async function engineFile(req) {
  const meta = await browserEngine();
  if (!meta || !/^version-[0-9a-f]{16}$/.test(meta.upload)) return missing();

  const url = new URL(req.url);
  url.search = "";
  url.hash = "";
  let rel = decodeURIComponent(url.href.slice(ENGINE_BASE.length));
  if (!rel || rel.split("/").some((s) => s === "" || s === "." || s === "..")) return missing();
  // The loader asks for WebClient.wasm.br first and keeps any answer whose
  // bytes are WASM, so answer that first request with the unpacked engine
  // (no 404s, no extra round trips).
  if (/^WebClient\.wasm\.(br|gz)$/.test(rel)) {
    rel = "WebClient.wasm";
    url.href = ENGINE_BASE + rel;
  }

  const cache = await caches.open(ENGINE_CACHE_PREFIX + meta.upload);
  const hit = await cache.match(url.href);
  if (hit) return req.method === "HEAD" ? isolated(new Response(null, { headers: unpackedHeaders(hit) })) : isolated(unpack(hit));
  // The main engine file is stored by the installer; if it's missing, fetch
  // the CDN's compressed copy and store it compressed, as the installer does.
  if (rel === "WebClient.wasm") {
    try {
      const packed = await packWasm(meta.upload);
      await cache.put(url.href, packed.clone());
      return isolated(unpack(packed));
    } catch {
      return missing();
    }
  }

  // Not installed (yet): fetch it from the CDN folder for this upload and keep it.
  try {
    const cdn = `https://setup.rbxcdn.com/webclient/${meta.upload}-RobloxWebClient/${rel.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetch(cdn, { mode: "cors", credentials: "omit" });
    if (!res.ok) return missing();
    const blob = await res.blob();
    const type = engineTypes[rel.split(".").pop().toLowerCase()] ?? res.headers.get("content-type") ?? "application/octet-stream";
    const stored = new Response(blob, { headers: { "content-type": type, "content-length": String(blob.size) } });
    await cache.put(url.href, stored.clone());
    return isolated(stored);
  } catch {
    return missing();
  }
}

async function pinnedFlags() {
  try {
    const res = await engineFile(new Request(PINNED_FLAGS, { cache: "no-cache" }));
    if (!res.ok) return null;
    const pinned = await res.json();
    if (!pinned?.applicationSettings) return null;
    const body = JSON.stringify({ applicationSettings: { ...pinned.applicationSettings, ...flagOverrides } });
    return build(200, "OK", [["content-type", "application/json; charset=utf-8"]], body);
  } catch {
    return null;
  }
}

async function pickPage(clientId) {
  const windows = await self.clients.matchAll({ type: "window" });
  const byId = (id) => windows.find((w) => w.id === id);
  if (clientId && byId(clientId)) return byId(clientId);
  for (const id of ready) {
    if (byId(id)) return byId(id);
    ready.delete(id);
  }
  return windows.find((w) => new URL(w.url).pathname.startsWith(new URL(self.registration.scope).pathname)) ?? null;
}

function ask(page, message, transfer) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error("the player page didn't answer")), ANSWER_TIMEOUT_MS);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    page.postMessage(message, [channel.port2, ...transfer]);
  });
}

async function answer(event) {
  const req = event.request;
  if (FLAGS_URL.test(req.url)) {
    const pinned = await pinnedFlags();
    if (pinned) return pinned;
  }
  if (req.method === "OPTIONS") return build(204, "No Content", [["access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS"], ["access-control-allow-headers", req.headers.get("access-control-request-headers") || "*"]], null);

  const page = await pickPage(event.clientId || event.resultingClientId);
  if (!page) return failure("no player page is open to relay this request");

  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
  const message = {
    type: "webblox:request",
    url: req.url,
    method: req.method,
    headers: [...req.headers],
    body,
    redirect: req.redirect,
  };
  try {
    const reply = await ask(page, message, body ? [body] : []);
    if (reply.error) return failure(reply.error);
    return build(reply.status, reply.statusText, reply.headers, req.method === "HEAD" ? null : reply.body);
  } catch (err) {
    return failure(err.message);
  }
}
