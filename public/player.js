// Entry point for /play/. Sets up the relay, then either shows the launcher
// (no ?placeId=) or signs in and boots Roblox's engine.
//
// URL parameters:
//   placeId          place to join (required by the engine)
//   gameInstanceId   join this server of the place
//   followUserId     join whatever server this user is in (looked up here)
//   wisp             wss://… Wisp server to use (remembered)

import { CookieJar } from "./cookies.js";
import { browserEngine, formatMB, installEngine } from "./engine-install.js";
import { describeProgress, startEnginePanel } from "./engine-panel.js";
import { startExtensionsPanel } from "./extensions.js";
import { startLauncher } from "./launcher.js";
import { isWispUrl, Relay, wispCandidates } from "./relay.js";
import { askForSession, ensureSession, whoAmI } from "./session.js";

const JAR_KEY = "webblox:cookies";
const $ = (id) => document.getElementById(id);

function fatal(title, message, extra = null) {
  const panel = $("fatal");
  panel.querySelector("h1").textContent = title;
  panel.querySelector("p").textContent = message;
  panel.querySelector("form")?.remove();
  if (extra) panel.append(extra);
  panel.hidden = false;
  $("launcher").hidden = true;
  $("loading-overlay").hidden = true;
  throw new Error(`${title}: ${message}`);
}

function say(text) {
  $("status").textContent = text;
  console.info(`[webblox] ${text}`);
}

async function takeControl() {
  if (!("serviceWorker" in navigator)) fatal("Not supported", "This browser has no service workers, which the player needs.");
  // updateViaCache "none": update checks always fetch sw.js and what it
  // imports fresh, so new code reaches browsers even through CDN caching.
  await navigator.serviceWorker.register(new URL(globalThis.WEBBLOX?.sw ?? "sw.js", location.href), { scope: "./", updateViaCache: "none" });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    // First visit: the worker claims this page when it activates.
    await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
      setTimeout(resolve, 4000);
    });
  }
  const KEY = "webblox:control-reload";
  if (navigator.serviceWorker.controller) {
    sessionStorage.removeItem(KEY);
    return navigator.serviceWorker.controller;
  }
  // A hard reload (Shift-reload) bypasses the worker for this page load;
  // a normal reload puts it back in control. Do that once.
  if (!sessionStorage.getItem(KEY)) {
    sessionStorage.setItem(KEY, "1");
    location.reload();
    await new Promise(() => {});
  }
  sessionStorage.removeItem(KEY);
  throw new Error("the service worker isn't controlling this page; reload it normally");
}

function serveRelay(relay) {
  navigator.serviceWorker.addEventListener("message", async (event) => {
    const msg = event.data;
    if (msg?.type !== "webblox:request" || !event.ports[0]) return;
    const port = event.ports[0];
    try {
      const r = await relay.send(msg);
      port.postMessage(r, [r.body]);
    } catch (err) {
      console.warn(`[webblox] ${msg.method} ${msg.url}: ${err.message}`);
      port.postMessage({ error: err.message });
    }
  });
  navigator.serviceWorker.startMessages?.();
}

/** Turns ?followUserId= into ?placeId=&gameInstanceId= via presence. */
async function resolveFollow(relay, params) {
  const userId = params.get("followUserId");
  if (!userId || params.get("placeId")) return;
  if (!/^\d{1,19}$/.test(userId)) fatal("Can't join", "That user id isn't valid.");
  say("Finding your friend's server…");
  const res = await relay.fetch("https://presence.roblox.com/v1/presence/users", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ userIds: [Number(userId)] }),
  });
  if (!res.ok) fatal("Can't join", `Presence lookup failed (${res.status}).`);
  const p = (await res.json())?.userPresences?.[0];
  if (!p?.placeId) fatal("Can't join", "They aren't in a game you can see right now.");
  params.delete("followUserId");
  params.set("placeId", String(p.placeId));
  if (p.gameId) params.set("gameInstanceId", String(p.gameId));
  history.replaceState(history.state, "", `?${params}`);
}

/**
 * The engine prefers WebGPU and gives up if the browser offers no adapter
 * (Firefox, many Linux setups). Check first and switch it to WebGL through
 * the flags the service worker serves. ?renderer=webgl|webgpu forces one.
 */
async function chooseRenderer(params) {
  const asked = params.get("renderer");
  let webgpu = asked === "webgpu";
  if (!asked) {
    try {
      webgpu = Boolean(navigator.gpu && (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" })));
    } catch {
      webgpu = false;
    }
  }
  navigator.serviceWorker.controller?.postMessage({ type: "webblox:flags", flags: { FFlagWasmPreferWebGPU: webgpu ? "True" : "False" } });
  console.info(`[webblox] renderer: ${webgpu ? "WebGPU" : "WebGL"}${asked ? " (from ?renderer=)" : ""}`);
}

/**
 * Makes sure this browser has the engine. The first time, it installs it
 * (with progress on the loading screen); after that it's served locally.
 */
async function ensureEngine(relay) {
  if (await browserEngine()) return;
  $("loading-overlay").hidden = false;
  const bar = $("engine-progress");
  bar.hidden = false;
  try {
    const meta = await installEngine({
      relay,
      onProgress: (p) => {
        $("status").textContent = `Installing Roblox's engine (first time only). ${describeProgress(p)}`;
        bar.value = p.total ? p.done / p.total : 0;
      },
    });
    console.info(`[webblox] engine ${meta.upload} installed in this browser (${formatMB(meta.bytes)})`);
  } catch (err) {
    fatal("Couldn't install the engine", `${err.message} Reload to try again; finished files are kept.`);
  } finally {
    bar.hidden = true;
  }
}

async function bootEngine(params) {
  await chooseRenderer(params);
  say("Starting Roblox…");
  $("launcher").hidden = true;
  $("loading-overlay").hidden = false;
  // WasmPlayer.js reads this; with the engine on this same origin it runs its
  // workers from WebClient.js directly, so no worker stub is needed.
  window.__wasmLoaderContext = {
    engineBase: new URL("engine", location.href).href,
    channel: null,
    server: "prod",
  };
  const script = document.createElement("script");
  script.src = new URL("engine/WasmPlayer.js", location.href).href;
  script.onerror = () => fatal("Engine missing", "engine/WasmPlayer.js didn't load. Reload to reinstall it.");
  document.body.append(script);
  $("loading-cancel").addEventListener("click", () => {
    location.href = location.pathname;
  });
  $("loading-error-leave").addEventListener("click", () => {
    location.href = location.pathname;
  });
}

/** A small form to set the Wisp server, shown when it can't be reached. */
function wispForm(current) {
  const form = document.createElement("form");
  form.className = "wisp-form";
  const input = document.createElement("input");
  input.type = "url";
  input.placeholder = "wss://your-server/wisp/";
  input.value = current;
  input.setAttribute("aria-label", "Wisp server URL");
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Use this server";
  form.append(input, button);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!isWispUrl(input.value)) {
      input.setCustomValidity("Enter a ws:// or wss:// address");
      input.reportValidity();
      return;
    }
    localStorage.setItem("webblox:wisp", input.value.trim());
    location.reload();
  });
  return form;
}

/**
 * On a host that can't send COOP/COEP headers (GitHub Pages, any static
 * host), the service worker adds them. The first visit isn't isolated yet:
 * install the worker, then reload once so it serves the page.
 */
async function isolateViaServiceWorker() {
  const KEY = "webblox:isolation-reload";
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem(KEY);
    return;
  }
  if (window.top !== window) fatal("Open in its own tab", "The player can't run inside a frame. Open it in a new tab.");
  if (!("serviceWorker" in navigator)) fatal("Not supported", "This browser has no service workers, which the player needs.");
  if (sessionStorage.getItem(KEY)) {
    sessionStorage.removeItem(KEY);
    fatal("Couldn't isolate the page", "The browser didn't let the service worker turn on cross-origin isolation. Serve the page over HTTPS (or localhost), and don't open it in a private window.");
  }
  say("Setting up…");
  await takeControl().catch((e) => fatal("Couldn't start", e.message));
  sessionStorage.setItem(KEY, "1");
  location.reload();
  await new Promise(() => {}); // wait for the reload
}

async function main() {
  await isolateViaServiceWorker();
  if (!window.crossOriginIsolated) {
    fatal("Open in its own tab",
      window.top !== window
        ? "The player can't run inside a frame. Open it in a new tab."
        : "This page isn't cross-origin isolated. Serve it over HTTPS (or localhost) with the COOP/COEP headers from server/player.mjs.");
  }

  const params = new URLSearchParams(location.search);
  const jar = CookieJar.fromJSON(localStorage.getItem(JAR_KEY) ?? "[]");
  jar.onchange = () => localStorage.setItem(JAR_KEY, JSON.stringify(jar));

  const candidates = wispCandidates(location, localStorage);
  if (params.has("wisp")) {
    params.delete("wisp");
    history.replaceState(history.state, "", params.size ? `?${params}` : location.pathname);
  }

  say("Connecting…");
  const controller = await takeControl().catch((e) => fatal("Couldn't start", e.message));
  if (!candidates.length) {
    fatal("Connect a Wisp server", "webblox reaches Roblox through a Wisp server. Enter its address:", wispForm(""));
  }

  // Use the first Wisp server that actually reaches Roblox, and remember it.
  let relay = null;
  let wisp = "";
  let lastError = null;
  for (const candidate of candidates) {
    say(`Connecting to ${new URL(candidate.replace(/^ws/, "http")).host}…`);
    const attempt = new Relay({ wisp: candidate, jar, timeoutMs: 12_000 });
    try {
      await attempt.transport;
      await attempt.send({ url: "https://www.roblox.com/robots.txt", method: "GET" });
      relay = attempt;
      wisp = candidate;
      break;
    } catch (e) {
      lastError = e;
      console.warn(`[webblox] Wisp server ${candidate} didn't work: ${e?.message ?? e}`);
    }
  }
  if (!relay) {
    const tried = candidates.map((c) => new URL(c.replace(/^ws/, "http")).host).join(", ");
    console.error("[webblox] no Wisp server worked:", lastError);
    fatal("Can't reach Roblox", `None of the Wisp servers worked (${tried}). Check that yours is running, or enter another:`, wispForm(globalThis.WEBBLOX?.wisp ?? candidates[0] ?? ""));
  }
  if (localStorage.getItem("webblox:wisp") !== wisp && wisp !== globalThis.WEBBLOX?.wisp) localStorage.setItem("webblox:wisp", wisp);
  if (wisp === globalThis.WEBBLOX?.wisp) localStorage.removeItem("webblox:wisp");
  relay.timeoutMs = 30_000;
  serveRelay(relay);
  controller.postMessage({ type: "webblox:ready" });
  addEventListener("pagehide", () => navigator.serviceWorker.controller?.postMessage({ type: "webblox:bye" }));
  say("Ready.");

  const dialog = $("signin");
  await resolveFollow(relay, params);
  const placeId = params.get("placeId");

  if (!placeId) {
    $("loading-overlay").hidden = true;
    let user = null;
    if (jar.session) user = await whoAmI(relay).catch(() => null);
    startLauncher({
      root: $("launcher"),
      relay,
      user,
      onSignIn: () => askForSession({ jar, relay, dialog }),
      onSignOut: () => jar.clearSession(),
    });
    startEnginePanel($("engine"), relay);
    startExtensionsPanel($("extensions"));
    return;
  }
  if (!/^\d{1,19}$/.test(placeId)) fatal("Can't join", "That place id isn't valid.");

  const server = params.get("gameInstanceId");
  if (server && /^[0-9a-f-]{36}$/i.test(server)) relay.target = { placeId, gameId: server };

  say("Checking your Roblox sign-in…");
  try {
    const me = await ensureSession({ jar, relay, dialog });
    console.log(`[webblox] signed in as ${me.name} (${me.id})`);
  } catch (err) {
    fatal("Not signed in", "Joining a game needs a Roblox session. Reload to try again.");
  }
  await ensureEngine(relay);
  await bootEngine(params);
}

main().catch((err) => console.error("[webblox]", err));
