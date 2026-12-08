// A small RFC 6265-ish cookie jar for the relay. The browser's own cookie
// store can't be used: requests leave through epoxy, not the network stack,
// so Set-Cookie from Roblox would otherwise go nowhere.
//
// Works in browsers and in Node (tests): no DOM use here.

export const SESSION_COOKIE = ".ROBLOSECURITY";
export const SESSION_MARKER = "_|WARNING:-DO-NOT-SHARE-THIS.";

const lower = (s) => String(s).toLowerCase();

/** True when host equals domain or is a subdomain of it. */
export function domainMatch(host, domain) {
  host = lower(host);
  domain = lower(domain).replace(/^\./, "");
  return host === domain || host.endsWith(`.${domain}`);
}

/** RFC 6265 5.1.4 path-match. */
export function pathMatch(reqPath, cookiePath) {
  if (reqPath === cookiePath) return true;
  if (!reqPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || reqPath[cookiePath.length] === "/";
}

function defaultPath(pathname) {
  if (!pathname.startsWith("/")) return "/";
  const cut = pathname.lastIndexOf("/");
  return cut <= 0 ? "/" : pathname.slice(0, cut);
}

/**
 * Parses one Set-Cookie header value as received from `url`.
 * Returns null for cookies a browser would reject.
 */
export function parseSetCookie(header, url, now = Date.now()) {
  const [pair, ...attrs] = String(header).split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;

  const cookie = { name, value, domain: lower(url.hostname), hostOnly: true, path: defaultPath(url.pathname), expires: null, secure: false };
  let maxAgeSeen = false;
  for (const attr of attrs) {
    const i = attr.indexOf("=");
    const key = lower((i < 0 ? attr : attr.slice(0, i)).trim());
    const val = i < 0 ? "" : attr.slice(i + 1).trim();
    if (key === "domain" && val) {
      const d = lower(val).replace(/^\./, "");
      if (!domainMatch(url.hostname, d)) return null; // can't set for another site
      cookie.domain = d;
      cookie.hostOnly = false;
    } else if (key === "path") {
      cookie.path = val.startsWith("/") ? val : defaultPath(url.pathname);
    } else if (key === "max-age" && /^-?\d+$/.test(val)) {
      maxAgeSeen = true;
      cookie.expires = now + Number(val) * 1000;
    } else if (key === "expires" && !maxAgeSeen) {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) cookie.expires = t;
    } else if (key === "secure") {
      cookie.secure = true;
    }
  }
  return cookie;
}

export class CookieJar {
  /** @param {object[]} cookies */
  constructor(cookies = []) {
    this.cookies = cookies.filter((c) => c && typeof c.name === "string" && typeof c.domain === "string");
    this.onchange = null;
  }

  static fromJSON(text) {
    try {
      const list = JSON.parse(text);
      return new CookieJar(Array.isArray(list) ? list : []);
    } catch {
      return new CookieJar();
    }
  }

  toJSON() {
    return this.cookies;
  }

  #changed() {
    this.onchange?.(this);
  }

  #drop(now) {
    const before = this.cookies.length;
    this.cookies = this.cookies.filter((c) => c.expires === null || c.expires === undefined || c.expires > now);
    return before !== this.cookies.length;
  }

  /** Stores (or deletes, if already expired) a parsed cookie. */
  put(cookie, now = Date.now()) {
    this.cookies = this.cookies.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
    if (cookie.expires === null || cookie.expires === undefined || cookie.expires > now) this.cookies.push(cookie);
    this.#changed();
  }

  /** Takes every Set-Cookie value from a response to `url`. */
  storeFrom(url, setCookieValues, now = Date.now()) {
    for (const header of setCookieValues) {
      const cookie = parseSetCookie(header, url, now);
      if (cookie) this.put(cookie, now);
    }
  }

  /** The Cookie header to send to `url`, or "" if none apply. */
  headerFor(url, now = Date.now()) {
    if (this.#drop(now)) this.#changed();
    const https = url.protocol === "https:";
    return this.cookies
      .filter((c) => (c.hostOnly ? lower(url.hostname) === c.domain : domainMatch(url.hostname, c.domain)))
      .filter((c) => pathMatch(url.pathname || "/", c.path || "/"))
      .filter((c) => https || !c.secure)
      .sort((a, b) => (b.path || "").length - (a.path || "").length)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  get session() {
    return this.cookies.find((c) => c.name === SESSION_COOKIE && domainMatch("www.roblox.com", c.domain))?.value ?? null;
  }

  /** Puts a .ROBLOSECURITY value in the jar for all of roblox.com. */
  setSession(value) {
    this.put({ name: SESSION_COOKIE, value, domain: "roblox.com", hostOnly: false, path: "/", expires: null, secure: true });
  }

  clearSession() {
    this.cookies = this.cookies.filter((c) => c.name !== SESSION_COOKIE);
    this.#changed();
  }
}

/** Accepts a pasted cookie as either the bare value or "name=value". */
export function cleanPastedSession(text) {
  const v = String(text).trim().replace(/^\.ROBLOSECURITY\s*=\s*/i, "").replace(/;.*$/, "");
  return v.startsWith(SESSION_MARKER) ? v : null;
}
