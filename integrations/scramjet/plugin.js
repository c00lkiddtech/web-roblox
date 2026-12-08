// Scramjet 2 (controller) plugin: when roblox.com, open inside the proxy,
// tries to launch the desktop app, open webblox's /play/ instead.
//
//   import { ManagedPlugin } from "@mercuryworkshop/scramjet-controller";
//   import { createWebbloxPlugin } from "./integrations/scramjet/plugin.js";
//
//   const webblox = createWebbloxPlugin(ManagedPlugin, { player: "/play/" });
//   controller.createFrame(iframe, { plugins: [webblox] });
//
// It catches roblox-player: and roblox:// URIs (hidden-iframe src set by
// property or setAttribute, window.open, link clicks, location changes) and
// /games/start?placeId= (link, window.open, navigation).

import { parseLaunch, playerUrl } from "./launch.js";

export const PLUGIN_NAME = "webblox-launch";
const PATCHED = Symbol.for("webblox.launch.patched");

/**
 * Patches one (proxied) window so launch attempts call onLaunch instead.
 * Installed after the proxy's own hooks, so these wrappers see the page's
 * original URLs. Returns true if it patched, false if already done.
 *
 * @param {Window} win
 * @param {(launch: import("./launch.js").Launch) => void} onLaunch
 */
export function installLaunchCatcher(win, onLaunch) {
  if (!win || win[PATCHED]) return false;
  Object.defineProperty(win, PATCHED, { value: true });

  const caught = (value) => {
    const launch = parseLaunch(value);
    if (launch) onLaunch(launch);
    return Boolean(launch);
  };

  // iframe.src = "roblox-player:…" and frame.setAttribute("src", …)
  for (const Ctor of [win.HTMLIFrameElement, win.HTMLFrameElement]) {
    const proto = Ctor?.prototype;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, "src");
    if (!desc?.set) continue;
    Object.defineProperty(proto, "src", {
      ...desc,
      set(value) {
        if (caught(value)) return;
        desc.set.call(this, value);
      },
    });
  }
  const setAttribute = win.Element.prototype.setAttribute;
  win.Element.prototype.setAttribute = function (name, value) {
    const n = String(name).toLowerCase();
    const isFrame = this instanceof win.HTMLIFrameElement || (win.HTMLFrameElement && this instanceof win.HTMLFrameElement);
    if (n === "src" && isFrame && caught(value)) return;
    return setAttribute.call(this, name, value);
  };

  // window.open("roblox-player:…") / window.open("/games/start?placeId=…")
  const open = win.open;
  win.open = function (url, ...rest) {
    if (url !== undefined && caught(new URL(String(url), win.location.href).href)) return null;
    return open.call(this, url, ...rest);
  };

  // <a href="roblox-player:…"> and <a href="/games/start?…"> clicks.
  win.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const a = event.composedPath?.().find((el) => el?.tagName === "A" && el.href) ?? event.target?.closest?.("a[href]");
    if (a && caught(a.href)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  // location.href = "roblox://…" and location.assign/replace(...)
  const loc = win.Location?.prototype;
  for (const method of ["assign", "replace"]) {
    const orig = loc?.[method];
    if (typeof orig !== "function") continue;
    loc[method] = function (url) {
      if (caught(String(url)) || caught(new URL(String(url), win.location.href).href)) return;
      return orig.call(this, url);
    };
  }
  const hrefDesc = loc && Object.getOwnPropertyDescriptor(loc, "href");
  if (hrefDesc?.set) {
    Object.defineProperty(loc, "href", {
      ...hrefDesc,
      set(url) {
        if (/^roblox(-player)?:/i.test(String(url)) && caught(String(url))) return;
        hrefDesc.set.call(this, url);
      },
    });
  }
  return true;
}

/**
 * @param {typeof import("@mercuryworkshop/scramjet-controller").ManagedPlugin} ManagedPlugin
 * @param {{
 *   player?: string,                       // URL of /play/ (default "/play/")
 *   wisp?: string,                         // wss:// Wisp server for the player
 *   url?: (launch) => string,              // build the URL yourself instead
 *   open?: (url: string) => Window | null, // default: window.open in a new tab
 *   notify?: (message: string) => void,    // shown when a popup is blocked
 * }} [options]
 */
export function createWebbloxPlugin(ManagedPlugin, options = {}) {
  const build = options.url ?? ((launch) => playerUrl(options.player ?? "/play/", launch, options.wisp));
  // The player must be a top-level tab: it needs cross-origin isolation.
  const open = options.open ?? ((url) => globalThis.open(url, "_blank"));
  const notify = options.notify ?? ((msg) => console.warn(`[webblox] ${msg}`));

  let last = { key: "", at: 0 };
  const launch = (l) => {
    // roblox.com often fires the same launch two ways at once; open one tab.
    const key = JSON.stringify(l);
    if (key === last.key && Date.now() - last.at < 2000) return;
    last = { key, at: Date.now() };
    const url = build(l);
    if (!open(url)) notify(`Your browser blocked the player popup. Open it here: ${url}`);
  };

  class WebbloxLaunchPlugin extends ManagedPlugin {
    constructor() {
      super(PLUGIN_NAME, []);
    }
    install(frame) {
      super.install?.(frame);
      this.tap(frame.hooks.init.post, ({ window: win, client }) => {
        installLaunchCatcher(win, launch);
        // Top-level navigations to /games/start (typed, redirected, scripted).
        if (client?.hooks?.lifecycle?.navigate) {
          this.tap(client.hooks.lifecycle.navigate, (_ctx, props) => {
            const l = parseLaunch(props?.url);
            if (l) launch(l);
          });
        }
      });
    }
  }
  return new WebbloxLaunchPlugin();
}
