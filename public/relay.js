// The page side of the request path:
//   engine fetch/XHR -> sw.js -> (postMessage) -> Relay.send -> epoxy -> Wisp -> Roblox
// epoxy runs TLS inside this page, so the Wisp server relays ciphertext only.

import { CookieJar } from "./cookies.js";
import { adjustJoinResponse, adjustRequest, isRobloxHost } from "./join.js";

// Not forwarded from the engine's request: the browser filled these in for
// this page, and epoxy sets framing headers itself.
const DROP_OUT = new Set(["cookie", "host", "content-length", "connection", "origin", "referer", "accept-encoding", "keep-alive", "upgrade", "te", "priority"]);
// Not passed back to the engine: epoxy already decoded the body, cookies went
// to the jar, and the service worker sets CORS and isolation headers itself.
const DROP_IN = new Set([
  "set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive",
  "strict-transport-security", "alt-svc", "report-to", "nel",
  "cross-origin-opener-policy", "cross-origin-embedder-policy", "cross-origin-resource-policy",
  "content-security-policy", "content-security-policy-report-only",
]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

export class RelayError extends Error {}

export class Relay {
  /**
   * @param {{ wisp: string, jar: CookieJar, target?: {placeId: string, gameId: string} | null,
   *           timeoutMs?: number, epoxyUrl?: string, transport?: object }} opts
   */
  constructor({ wisp, jar, target = null, timeoutMs = 30_000, epoxyUrl = globalThis.WEBBLOX?.epoxy ?? new URL("epoxy.mjs", import.meta.url).href, transport }) {
    this.wisp = wisp;
    this.jar = jar;
    this.target = target;
    this.timeoutMs = timeoutMs;
    this.transport = transport
      ? Promise.resolve(transport)
      : import(epoxyUrl).then(async ({ default: Epoxy }) => {
          const t = new Epoxy({ wisp });
          await t.init();
          return t;
        });
  }

  async #once(url, method, headers, body) {
    const t = await this.transport;
    const out = new Map(headers);
    const cookie = this.jar.headerFor(new URL(url));
    if (cookie) out.set("cookie", cookie);
    else out.delete("cookie");

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RelayError(`${new URL(url).hostname} didn't answer within ${this.timeoutMs / 1000}s (Wisp: ${this.wisp})`)), this.timeoutMs);
    });
    try {
      const res = await Promise.race([
        t.request(new URL(url), method, body && body.byteLength ? body : null, [...out], undefined),
        timeout,
      ]);
      const raw = Array.isArray(res.headers) ? res.headers : Object.entries(res.headers ?? {});
      const data = res.body ? await new Response(res.body).arrayBuffer() : new ArrayBuffer(0);
      return { status: res.status, statusText: res.statusText ?? "", headers: raw, body: data };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends one request for the engine (or the page).
   * @param {{ url: string, method?: string, headers?: [string,string][], body?: ArrayBuffer|null, redirect?: string }} req
   * @returns {Promise<{ status: number, statusText: string, headers: [string,string][], body: ArrayBuffer, url: string }>}
   */
  async send(req) {
    let url = req.url;
    let method = (req.method || "GET").toUpperCase();
    let body = req.body ?? null;
    if (!isRobloxHost(new URL(url).hostname)) throw new RelayError(`refusing to relay to ${new URL(url).hostname}`);

    const base = new Map();
    for (const [k, v] of req.headers ?? []) {
      const key = k.toLowerCase();
      if (!DROP_OUT.has(key) && !key.startsWith("sec-") && !key.startsWith("proxy-")) base.set(key, v);
    }

    for (let hop = 0; ; hop++) {
      const adj = adjustRequest({ url, method, headers: base, body }, hop === 0 ? this.target : null);
      const res = await this.#once(adj.url, method, adj.headers, adj.body);
      const finalUrl = new URL(adj.url);

      const cookies = [];
      const headers = [];
      for (const [k, v] of res.headers) {
        const key = String(k).toLowerCase();
        if (key === "set-cookie") cookies.push(...(Array.isArray(v) ? v : [v]));
        else if (!DROP_IN.has(key)) headers.push([key, String(v)]);
      }
      if (cookies.length) this.jar.storeFrom(finalUrl, cookies);

      const location = headers.find(([k]) => k === "location")?.[1];
      if (REDIRECTS.has(res.status) && location && (req.redirect ?? "follow") === "follow") {
        if (hop >= MAX_REDIRECTS) throw new RelayError(`too many redirects from ${req.url}`);
        const next = new URL(location, finalUrl);
        if (!isRobloxHost(next.hostname)) throw new RelayError(`redirect leaves Roblox: ${next.hostname}`);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = null;
          base.delete("content-type");
        }
        url = next.href;
        continue;
      }

      let data = res.body;
      if (adj.isJoin && res.status === 200) {
        const patched = adjustJoinResponse(data);
        if (patched) data = patched.buffer.slice(patched.byteOffset, patched.byteOffset + patched.byteLength);
      }
      return { status: res.status, statusText: res.statusText, headers, body: data, url: finalUrl.href };
    }
  }

  /**
   * fetch()-shaped helper for the page's own Roblox API calls. Handles
   * Roblox's CSRF check: a signed-in POST/PATCH/DELETE without a valid
   * x-csrf-token comes back 403 with a fresh token, and is sent once more.
   */
  async fetch(url, init = {}) {
    const method = (init.method || "GET").toUpperCase();
    const headers = [...new Headers(init.headers ?? {})];
    let body = null;
    if (init.body !== undefined && init.body !== null) {
      body = await new Response(init.body).arrayBuffer();
      if (typeof init.body === "string" && !headers.some(([k]) => k === "content-type")) headers.push(["content-type", "application/json"]);
    }
    const writes = method !== "GET" && method !== "HEAD";
    const withToken = () => (writes && this.csrf ? [...headers.filter(([k]) => k !== "x-csrf-token"), ["x-csrf-token", this.csrf]] : headers);
    let r = await this.send({ url: String(url), method, headers: withToken(), body });
    const fresh = r.headers.find(([k]) => k === "x-csrf-token")?.[1];
    if (writes && r.status === 403 && fresh && fresh !== this.csrf) {
      this.csrf = fresh;
      r = await this.send({ url: String(url), method, headers: withToken(), body });
    }
    const nullBody = r.status === 204 || r.status === 205 || r.status === 304;
    return new Response(nullBody ? null : r.body, { status: r.status, statusText: r.statusText, headers: r.headers });
  }
}

const WISP_URL = /^wss?:\/\/[^\s]+$/i;

/**
 * The Wisp servers to try, best first: ?wisp=wss://… (remembered for later
 * visits), the one remembered in this browser, the page's built-in default
 * (window.WEBBLOX.wisp), and, when served by the Node server, /wisp/ on this
 * host. A static host (GitHub Pages) can't run Wisp, so it's never guessed.
 */
export function wispCandidates(location, storage, key = "webblox:wisp", fallback = globalThis.WEBBLOX?.wisp) {
  const url = new URL(location.href);
  const list = [];
  const given = url.searchParams.get("wisp");
  if (given && WISP_URL.test(given)) {
    storage.setItem(key, given);
    list.push(given);
  }
  const saved = storage.getItem(key);
  if (saved && WISP_URL.test(saved)) list.push(saved);
  if (fallback && WISP_URL.test(fallback)) list.push(fallback);
  if (!globalThis.WEBBLOX) list.push(`${url.protocol === "https:" ? "wss" : "ws"}://${url.host}/wisp/`);
  return [...new Set(list)];
}

/** The first candidate (kept for callers that want a single answer). */
export function chooseWisp(location, storage, key = "webblox:wisp", fallback = globalThis.WEBBLOX?.wisp) {
  return wispCandidates(location, storage, key, fallback)[0] ?? "";
}

export const isWispUrl = (s) => WISP_URL.test(String(s ?? "").trim());
