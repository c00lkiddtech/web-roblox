// Recognising the ways roblox.com tries to start the desktop app, and turning
// each into a /play/ URL. Pure functions: tested in Node.
//
// Shapes handled:
//   roblox-player:1+launchmode:play+…+placelauncherurl:<encoded PlaceLauncher.ashx URL>+…
//     PlaceLauncher request=RequestGame&placeId=…           -> join place
//     PlaceLauncher request=RequestGameJob&placeId=&gameId= -> join that server
//     PlaceLauncher request=RequestFollowUser&userId=…      -> follow a friend
//   roblox://placeId=…&gameInstanceId=…  /  roblox://experiences/start?placeId=…
//   https://www.roblox.com/games/start?placeId=…&gameInstanceId=…
// A URL may also arrive already rewritten by the proxy, with one of the
// above percent-encoded inside it; that is unwrapped first.

const ID = /^\d{1,19}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @typedef {{ placeId?: string, gameInstanceId?: string, followUserId?: string }} Launch */

function clean(launch) {
  const out = {};
  if (ID.test(launch.placeId ?? "")) out.placeId = launch.placeId;
  if (out.placeId && GUID.test(launch.gameInstanceId ?? "")) out.gameInstanceId = launch.gameInstanceId;
  if (ID.test(launch.followUserId ?? "")) out.followUserId = launch.followUserId;
  return out.placeId || out.followUserId ? out : null;
}

function fromParams(p) {
  const request = (p.get("request") ?? "").toLowerCase();
  if (request === "requestfollowuser") return clean({ followUserId: p.get("userId") ?? undefined });
  return clean({
    placeId: p.get("placeId") ?? undefined,
    gameInstanceId: p.get("gameInstanceId") ?? p.get("gameId") ?? undefined,
    followUserId: p.get("userId") && !p.get("placeId") ? p.get("userId") : undefined,
  });
}

function parsePlayerUri(uri) {
  for (const part of uri.slice("roblox-player:".length).split("+")) {
    const colon = part.indexOf(":");
    if (colon < 0 || part.slice(0, colon).toLowerCase() !== "placelauncherurl") continue;
    let launcher;
    try {
      launcher = new URL(decodeURIComponent(part.slice(colon + 1)));
    } catch {
      return null;
    }
    return fromParams(launcher.searchParams);
  }
  return null;
}

function parseRobloxUri(uri) {
  // roblox://placeId=1&gameInstanceId=… or roblox://experiences/start?placeId=1
  const rest = uri.replace(/^roblox:\/\//i, "");
  const query = rest.includes("?") ? rest.slice(rest.indexOf("?") + 1) : rest;
  return fromParams(new URLSearchParams(query));
}

function parseStartPage(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/(^|\.)roblox\.com$/i.test(url.hostname)) return null;
  if (!/^(\/[a-z]{2}(-[a-z]{2})?)?\/games\/start\/?$/i.test(url.pathname)) return null;
  return fromParams(url.searchParams);
}

/**
 * @param {string | URL} value
 * @returns {Launch | null}
 */
export function parseLaunch(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const tryAll = (s) => {
    if (/^roblox-player:/i.test(s)) return parsePlayerUri(s);
    if (/^roblox:\/\//i.test(s)) return parseRobloxUri(s);
    if (/^https?:/i.test(s)) return parseStartPage(s);
    return null;
  };
  const direct = tryAll(text);
  if (direct) return direct;
  // Proxied form: look for an encoded launch URL inside.
  let decoded = text;
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(decoded); i++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      break;
    }
    const at = decoded.search(/roblox-player:|roblox:\/\/|https?:\/\/(www\.)?roblox\.com\/([a-z]{2}(-[a-z]{2})?\/)?games\/start/i);
    if (at >= 0) {
      const found = tryAll(decoded.slice(at));
      if (found) return found;
    }
  }
  return null;
}

/**
 * Builds the player URL for a launch.
 * @param {string} base  absolute or path URL of the player, e.g. "/play/"
 * @param {Launch} launch
 * @param {string} [wisp] wss:// Wisp server for the player to use
 */
export function playerUrl(base, launch, wisp) {
  const url = new URL(base, globalThis.location?.href ?? "http://localhost/");
  url.search = "";
  if (launch.placeId) url.searchParams.set("placeId", launch.placeId);
  if (launch.gameInstanceId) url.searchParams.set("gameInstanceId", launch.gameInstanceId);
  if (launch.followUserId && !launch.placeId) url.searchParams.set("followUserId", launch.followUserId);
  if (wisp) url.searchParams.set("wisp", wisp);
  return url.href;
}
