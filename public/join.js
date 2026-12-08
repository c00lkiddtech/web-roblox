// Request and response adjustments that make Roblox's servers treat the web
// client like a native one. These come from observing a working deployment;
// none of it is documented by Roblox, so expect it to need updating.
//
// Pure functions only (no DOM, no network), so they're unit-tested in Node.

export const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
export const GAMEJOIN_HOST = "gamejoin.roblox.com";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const isRobloxHost = (host) => ROBLOX_HOST.test(host);

/**
 * The engine identifies itself as "Roblox/Web <platform> Desktop … Browser/…".
 * Most endpoints accept it; a few behave better for a native client, so the
 * Web/Desktop part becomes WinInet and the Browser token goes.
 */
export function toNativeUserAgent(ua) {
  let out = String(ua);
  const m = out.match(/Roblox\/Web\s+\S+\s+Desktop/);
  if (m) out = out.slice(0, m.index) + "Roblox/WinInet" + out.slice(m.index + m[0].length);
  return out.replace(/\s*Browser\/\S+/g, "").replace(/\s{2,}/g, " ").trim();
}

function ipv4(text) {
  const parts = String(text ?? "").split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

const hexBytes = (bytes) => bytes.map((b) => b.toString(16).padStart(2, "0")).join("");

/** NetStackTokenValue arrives as 32 hex chars or as base64 of 16 bytes. */
export function tokenHex(value) {
  const s = String(value ?? "").trim();
  if (/^[0-9a-fA-F]{32}$/.test(s)) return s.toLowerCase();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
  let bin;
  try {
    bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  if (bin.length !== 16) return null;
  return hexBytes([...bin].map((c) => c.charCodeAt(0)));
}

/**
 * Builds the *.qdmux.roblox.com name the engine connects to over
 * WebTransport, when gamejoin answered with native-client fields instead:
 *   <token>-<machine ip hex>-<port hex>.<udmux ip, last octet + 1, hex>.qdmux.roblox.com
 */
export function deriveGameFqdn(joinScript) {
  if (!joinScript) return null;
  const token = tokenHex(joinScript.NetStackTokenValue);
  const machine = ipv4(joinScript.MachineAddress);
  const relay = ipv4(joinScript.UdmuxEndpoints?.[0]?.Address);
  const port = Number(joinScript.NetStackPort);
  if (!token || !machine || !relay || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (relay[3] === 255) return null;
  const next = [relay[0], relay[1], relay[2], relay[3] + 1];
  return `${token}-${hexBytes(machine)}-${port.toString(16)}.${hexBytes(next)}.qdmux.roblox.com`;
}

function readJson(body) {
  if (!body || body.byteLength === 0) return null;
  try {
    return JSON.parse(dec.decode(body));
  } catch {
    return null;
  }
}

/**
 * Adjusts an outgoing request. `target` names one server to join (from
 * ?gameInstanceId=), used for the first join of that place only.
 *
 * @param {{ url: string, method: string, headers: Map<string,string>, body: ArrayBuffer|Uint8Array|null }} req
 * @param {{ placeId: string, gameId: string } | null} target
 * @returns {{ url: string, headers: Map<string,string>, body: ArrayBuffer|Uint8Array|null, isJoin: boolean }}
 */
export function adjustRequest(req, target = null) {
  const url = new URL(req.url);
  const headers = new Map(req.headers);
  let body = req.body;
  if (!isRobloxHost(url.hostname)) return { url: url.href, headers, body, isJoin: false };

  // Requests look like they come from www.roblox.com, not from this page.
  headers.set("origin", "https://www.roblox.com");
  headers.set("referer", "https://www.roblox.com/");

  const isJoin = url.hostname === GAMEJOIN_HOST && req.method === "POST";
  if (isJoin) {
    headers.set("rbx-user-agent", "Roblox/Darwin");
    if (target && url.pathname === "/v1/join-game") {
      const json = readJson(body);
      if (json && String(json.placeId) === String(target.placeId) && !json.isTeleport) {
        url.pathname = "/v1/join-game-instance";
        body = enc.encode(JSON.stringify({ ...json, gameId: target.gameId }));
      }
    }
  } else if (headers.has("rbx-user-agent")) {
    headers.set("rbx-user-agent", toNativeUserAgent(headers.get("rbx-user-agent")));
  }
  return { url: url.href, headers, body, isJoin };
}

/**
 * Fills joinScript.gameFqdn in a gamejoin response when Roblox left it out.
 * Returns the new body, or null to keep the original.
 */
export function adjustJoinResponse(body) {
  const json = readJson(body);
  const script = json?.joinScript;
  if (!script || script.gameFqdn) return null;
  const fqdn = deriveGameFqdn(script);
  if (!fqdn) return null;
  script.gameFqdn = fqdn;
  return enc.encode(JSON.stringify(json));
}

/** Pulls a place id (and optional server) out of a pasted link or number. */
export function parseGameLink(text) {
  const s = String(text).trim();
  if (/^\d{1,19}$/.test(s)) return { placeId: s, gameInstanceId: null };
  let url;
  try {
    url = new URL(/^[a-z]+:/i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!isRobloxHost(url.hostname)) return null;
  const fromPath = url.pathname.match(/\/games\/(\d{1,19})(?:\/|$)/);
  const placeId = fromPath?.[1] ?? url.searchParams.get("placeId");
  if (!placeId || !/^\d{1,19}$/.test(placeId)) return null;
  const server = url.searchParams.get("gameInstanceId") ?? url.searchParams.get("gameId");
  return { placeId, gameInstanceId: server && /^[0-9a-f-]{36}$/i.test(server) ? server : null };
}
