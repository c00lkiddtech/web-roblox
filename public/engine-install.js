// Installs Roblox's web engine into this browser (Cache Storage), straight
// from Roblox's CDN, so the site's server never hosts it.
//
// Kept small on purpose:
//   * WebClient.wasm (~104 MB) is downloaded as the CDN's Brotli copy
//     (WebClient.wasm.br, ~24 MB on the wire) and stored gzip-compressed
//     (~36 MB); sw.js inflates it when the engine loads it.
//   * The ~130 MB of game assets listed in WebClient.fsindex.txt are not
//     prefetched: the engine requests them on demand and sw.js caches each one
//     the first time it's used.
//
// Layout:
//   cache "webblox-engine-version-<upload>"  engine files, keyed by /play/engine/<path>
//   cache "webblox-engine-meta"              /play/engine/__installed.json
//
// Downloads go straight to Roblox's CDN (sw.js lets them through), never
// through this site's relay.

export const META_CACHE = "webblox-engine-meta";
export const ENGINE_CACHE_PREFIX = "webblox-engine-version-";
const SMALL_FILES = ["WasmPlayer.js", "WebClient.js", "audio-processor-fast.js", "WebClient.fsindex.txt"];
const VERSION_API = "https://clientsettings.roblox.com/v2/client-version/WebClientApp";
const FLAGS_API = "https://clientsettingscdn.roblox.com/v2/settings/application/WebClientApp";
const ATTEMPTS = 3;
// WebClient.wasm unpacked / Brotli-packed, measured on 0.749 (104.1 MB / 23.9 MB).
const BROTLI_RATIO = 4.35;

// Engine files live beside the page (the service worker's scope), not beside
// this module, which may be served from a CDN such as jsDelivr.
const scopeUrl = () => new URL("./", globalThis.location?.href ?? import.meta.url);
export const engineUrl = (path) => new URL(`engine/${String(path).replace(/^\/+/, "")}`, scopeUrl()).href;
const metaKey = () => engineUrl("__installed.json");
const cdnUrl = (upload, path) => `https://setup.rbxcdn.com/webclient/${upload}-RobloxWebClient/${String(path).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}`;
export const isUpload = (s) => typeof s === "string" && /^version-[0-9a-f]{16}$/.test(s);

const TYPES = { js: "text/javascript", wasm: "application/wasm", json: "application/json", txt: "text/plain" };
const typeOf = (path) => TYPES[String(path).split(".").pop().toLowerCase()] ?? "application/octet-stream";

/** What's installed in this browser, or null. */
export async function browserEngine() {
  try {
    const hit = await (await caches.open(META_CACHE)).match(metaKey());
    return hit ? await hit.json() : null;
  } catch {
    return null;
  }
}

/** Roblox's current production upload. The version API has no CORS, so it goes through the relay. */
export async function latestEngine(relay) {
  const res = await relay.fetch(VERSION_API, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`version lookup answered ${res.status}`);
  const body = await res.json();
  if (!isUpload(body?.clientVersionUpload)) throw new Error("version lookup gave no upload id");
  return { upload: body.clientVersionUpload, version: body.version ?? null };
}

async function getWithRetry(url, signal) {
  let err;
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      const res = await fetch(url, { mode: "cors", credentials: "omit", cache: "no-store", signal });
      if (res.status === 403 || res.status === 404) throw Object.assign(new Error(`HTTP ${res.status}`), { final: true, status: res.status });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      err = e;
      if (e.final || signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 500 * i));
    }
  }
  throw Object.assign(new Error(`${url.split("/").pop()}: ${err?.message ?? err}`), { status: err?.status });
}

/** A pass-through stream that reports how many bytes went by. */
const counter = (onBytes) => new TransformStream({
  transform(chunk, ctl) {
    onBytes(chunk.byteLength);
    ctl.enqueue(chunk);
  },
});

/**
 * Downloads the engine's WebClient.wasm (Brotli copy when the CDN has one)
 * and returns it gzip-compressed for storage, with its unpacked size.
 */
export async function fetchCompressedWasm(upload, { signal, onBytes = () => {}, onSize = () => {} } = {}) {
  let res;
  let ratio = BROTLI_RATIO;
  try {
    res = await getWithRetry(cdnUrl(upload, "WebClient.wasm.br"), signal);
  } catch (e) {
    if (e.status !== 403 && e.status !== 404) throw e;
    res = await getWithRetry(cdnUrl(upload, "WebClient.wasm"), signal);
    ratio = 1;
  }
  // Progress counts unpacked bytes, but only the packed size is known up
  // front; scale it by the usual Brotli ratio for this file (the bar holds at
  // 99% until the download really ends).
  const packedSize = Number(res.headers.get("content-length")) || 0;
  if (packedSize) onSize(Math.round(packedSize * ratio));
  // fetch() has already undone the Brotli encoding; these are raw WASM bytes.
  let raw = 0;
  const packed = res.body
    .pipeThrough(counter((n) => {
      raw += n;
      onBytes(n);
    }))
    .pipeThrough(new CompressionStream("gzip"));
  const blob = await new Response(packed).blob();
  return { blob, raw };
}

/**
 * Downloads and installs an engine upload (~24 MB download, ~36 MB stored).
 *
 * @param {{ relay: object, upload?: string, onProgress?: (p: {phase: string, done: number, total: number}) => void, signal?: AbortSignal }} opts
 */
export async function installEngine({ relay, upload, onProgress = () => {}, signal } = {}) {
  const target = upload ? { upload, version: null } : await latestEngine(relay);
  if (!isUpload(target.upload)) throw new Error(`bad upload id ${target.upload}`);
  try {
    await navigator.storage?.persist?.();
  } catch {}
  if (navigator.storage?.estimate) {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    if (quota && quota - usage < 60e6) throw new Error(`not enough browser storage: needs about 40 MB, ${((quota - usage) / 1e6).toFixed(0)} MB free`);
  }

  const cache = await caches.open(ENGINE_CACHE_PREFIX + target.upload);
  // Progress counts unpacked bytes of WebClient.wasm; the total is refined
  // once the download's size is known.
  const progress = { phase: "download", done: 0, total: 105e6 };
  let lastReport = 0;
  const report = (force) => {
    if (force || Date.now() - lastReport > 150) {
      lastReport = Date.now();
      const total = Math.max(progress.total, progress.done);
      const done = progress.phase === "download" ? Math.min(progress.done, total * 0.99) : progress.done;
      onProgress({ ...progress, done, total });
    }
  };
  report(true);

  let stored = 0;
  for (const name of SMALL_FILES) {
    const key = engineUrl(name);
    const have = await cache.match(key);
    if (have) {
      stored += (await have.clone().blob()).size;
      continue;
    }
    const blob = await (await getWithRetry(cdnUrl(target.upload, name), signal)).blob();
    await cache.put(key, new Response(blob, { headers: { "content-type": typeOf(name), "content-length": String(blob.size) } }));
    stored += blob.size;
  }

  const wasmKey = engineUrl("WebClient.wasm");
  const haveWasm = await cache.match(wasmKey);
  if (haveWasm) {
    stored += (await haveWasm.clone().blob()).size;
  } else {
    const { blob, raw } = await fetchCompressedWasm(target.upload, {
      signal,
      onBytes: (n) => {
        progress.done += n;
        report();
      },
      onSize: (n) => {
        progress.total = n;
      },
    });
    await cache.put(wasmKey, new Response(blob, {
      headers: { "content-type": "application/wasm", "x-webblox-encoding": "gzip", "x-webblox-size": String(raw) },
    }));
    stored += blob.size;
  }

  // Pin the flags that match this engine.
  progress.phase = "flags";
  report(true);
  const flags = await (await getWithRetry(FLAGS_API, signal)).json();
  if (!flags?.applicationSettings) throw new Error("flags response has no applicationSettings");
  const flagsBody = JSON.stringify({ upload: target.upload, pinnedAt: new Date().toISOString(), applicationSettings: flags.applicationSettings });
  await cache.put(engineUrl("flags.json"), new Response(flagsBody, { headers: { "content-type": "application/json" } }));
  stored += flagsBody.length;

  const meta = { upload: target.upload, version: target.version, installedAt: new Date().toISOString(), bytes: stored };
  await (await caches.open(META_CACHE)).put(metaKey(), new Response(JSON.stringify(meta), { headers: { "content-type": "application/json" } }));
  for (const name of await caches.keys()) {
    if (name.startsWith(ENGINE_CACHE_PREFIX) && name !== ENGINE_CACHE_PREFIX + target.upload) await caches.delete(name);
  }
  progress.phase = "done";
  progress.done = progress.total;
  report(true);
  return meta;
}

/** Deletes the engine (and any cached game assets) from this browser. */
export async function removeEngine() {
  for (const name of await caches.keys()) {
    if (name.startsWith(ENGINE_CACHE_PREFIX) || name === META_CACHE) await caches.delete(name);
  }
}

export const formatMB = (n) => `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
