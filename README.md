# webblox

Runs Roblox's official browser client (binary type `WebClientApp`, an
Emscripten/WASM build) from your own server: a cross-origin-isolated player
page, a relay that carries the engine's Roblox API calls over Wisp with
end-to-end TLS (epoxy), a game launcher, and an optional Scramjet 2 plugin
that turns "Play" on roblox.com into the player.

Plain Node 22+, two dependencies, no build step.

```sh
npm install
npm run fetch-rovalra    # optional: RoValra port for the Scramjet browser
npm start                # http://127.0.0.1:8080/play/
```

`PORT` / `HOST` change where it listens. Browsers only allow the service
worker and `SharedArrayBuffer` on HTTPS or `localhost`, so put it behind TLS
for anything else.

## Where the engine comes from

The server never hosts Roblox's engine. The first time a browser opens a
game (or presses **Install engine** in the launcher), the page downloads the
engine straight from Roblox's CDN into that browser's Cache Storage, once:
about 24 MB over the network (the CDN's Brotli copy of `WebClient.wasm`),
about 36 MB stored (kept gzip-compressed and unpacked by the service worker
as the engine loads it). Game assets aren't installed up front; the engine
fetches each one when it needs it and the service worker keeps it. The
launcher card shows the installed version, checks for updates and can remove
it.

## Using it

- `/play/`: launcher. Search games or paste a roblox.com link.
- `/play/?placeId=<id>`: join a place.
- `&gameInstanceId=<job id>`: join that server.
- `/play/?followUserId=<id>`: join the server a friend is in (looked up with presence).
- `&renderer=webgl|webgpu`: force a renderer. By default it uses WebGPU when
  the browser has an adapter and WebGL otherwise.
- `&wisp=wss://…`: use another Wisp server (remembered in that browser).

The player has to be a top-level tab or popup, never an iframe, because it
must be cross-origin isolated.

### Signing in

Joining needs a `.ROBLOSECURITY` session (otherwise Roblox answers 524).
Either:

- sign in to roblox.com in a Scramjet 2 proxy browser served from the **same
  origin** (use "Email me a one-time code"; audio mode for CAPTCHAs), then
  press Sign in on the player. It reads the cookie from Scramjet's IndexedDB
  jar (`__scramjet_controller` → `state` → `cookies`); or
- paste the cookie value into the sign-in dialog.

The session lives in that browser's `localStorage` and is only ever sent to
Roblox hosts, over TLS that ends in the browser. The Wisp server sees
ciphertext only. Anyone who controls the server can still change the page's
JavaScript, so only sign in on a deployment you trust.

## Single-file version (static hosting, code from jsDelivr)

`index.html` at the top of this repo is the whole player as one page: its
markup is inline and everything else loads from this repo through jsDelivr
(`cdn.jsdelivr.net/gh/c00lkiddtech/web-roblox@<ref>/public/…`), plus epoxy
from jsDelivr's npm mirror. Next to it, `sw.js` is a one-line service worker
that loads `public/sw.js` the same way. Browsers only accept a service worker
from the page's own site, so these two files go together.

Before anything runs, a loading screen fetches every app file from jsDelivr
(code, styles, epoxy, the service worker) with a progress bar, then starts
the app fully styled. If a file can't be fetched it says which one and offers
**Try again**.

Host them on any HTTPS static host, e.g. GitHub Pages (Settings → Pages →
deploy from `main`, root): the player is then at
`https://c00lkiddtech.github.io/web-roblox/`. No server headers are needed:
on the first visit the service worker installs, the page reloads once, and
the worker serves it with COOP/COEP so it's cross-origin isolated.

It still needs a Wisp server for Roblox's API traffic (this repo's
`npm start` serves one at `/wisp/`). Set `wisp` in `index.html`, open the page
with `?wisp=wss://…`, or enter one when the page asks. RoValra's install
button needs the Node server, so it's hidden on static hosts.

`ref` in `index.html` and in `sw.js` must match. Use a commit SHA, not a
branch name: jsDelivr caches branch URLs like `@main` for up to 12 hours, so
browsers can get old files after a push. A commit URL never changes.

## How it works

```
engine (page + pthread workers)
   │ fetch/XHR to *.roblox.com, *.rbxcdn.com
   ▼
public/sw.js ──postMessage──► public/relay.js ──epoxy (TLS in browser)──► /wisp/ ──► Roblox
   ▲ pinned flags (stored with the engine)       cookie jar, join fixes

engine ──WebTransport (direct)──► *.qdmux.roblox.com  (game traffic)
```

| Path | What it does |
|---|---|
| `server/player.mjs` | Serves the `/play/` page files and the epoxy bundle with COOP/COEP. |
| `public/engine-install.js`, `engine-panel.js` | Installs the engine from Roblox's CDN into the browser's Cache Storage (once per browser, ~24 MB download, ~36 MB stored), pins its flags, and the launcher card to install, update or remove it. |
| `server/rovalra-api.mjs` | `/play/api/rovalra`: status, start an install, and a progress event stream for the launcher panel. |
| `server/index.mjs` | HTTP server plus a Wisp endpoint limited to Roblox hosts on 443 (no UDP, no raw IPs), so it isn't an open proxy. |
| `index.html`, `sw.js` (top level) | The single-file version for static hosting; loads everything else from jsDelivr. |
| `public/index.html`, `player.css` | Host page. Every element id the engine looks up is here; keep them. |
| `public/player.js` | Boot: isolation check, service worker, relay, session, renderer choice, then sets `window.__wasmLoaderContext` and loads `WasmPlayer.js`. |
| `public/sw.js` | Serves the engine from the browser's copy, and catches the engine's cross-origin Roblox requests and hands them to the page. Adds CORS + CORP so the engine can read `x-csrf-token`. |
| `public/relay.js` | Sends requests through epoxy, follows redirects, keeps cookies, applies the join fixes. |
| `public/join.js` | The undocumented parts: `rbx-user-agent: Roblox/Darwin` for gamejoin, a native user agent elsewhere, `join-game` → `join-game-instance` for a named server, and building `joinScript.gameFqdn` (`<token>-<machine hex>-<port hex>.<udmux ip +1 hex>.qdmux.roblox.com`) when Roblox leaves it out. |
| `public/cookies.js`, `session.js` | Cookie jar; session from the jar, Scramjet, or paste. |
| `public/launcher.js` | Search (omni-search) and link paste. |
| `integrations/scramjet/` | Scramjet 2 controller plugin (see below). |

### Scramjet 2 plugin

```js
import { ManagedPlugin } from "@mercuryworkshop/scramjet-controller";
import { createWebbloxPlugin } from "./integrations/scramjet/plugin.js";

const webblox = createWebbloxPlugin(ManagedPlugin, {
  player: "/play/",                 // where the player is served
  wisp: "wss://your.host/wisp/",    // optional
});
controller.createFrame(iframe, { plugins: [webblox] });
```

Inside proxied pages it catches `roblox-player:` and `roblox://` URIs (an
iframe `src` set by property or `setAttribute`, `window.open`, link clicks,
location changes) and `/games/start?placeId=` (link, `window.open`,
navigation), and opens the player in a new tab instead. A friend's "Join"
(`RequestFollowUser`) opens `?followUserId=`, which the player resolves.

## RoValra port (optional)

An unofficial port of [RoValra](https://github.com/NotValra/RoValra), the
GPL-3.0 Roblox website extension, that runs inside your Scramjet browser
instead of as a Chrome extension. Not affiliated with or endorsed by RoValra
or Roblox.

Install it from the launcher: open `/play/`, and under **RoValra** press
**Download RoValra**. The server clones the pinned commit, builds it, strips
the excluded branding and installs it, while the panel shows each step, the
build log and a final report (version, commit, files, size, branding removed,
time taken). The same panel shows what's installed later and offers
**Reinstall**. From a terminal, `npm run fetch-rovalra` does the same.

Who can press it: installing runs git, npm and a build on the server, so the
button only works from the server machine itself (loopback, not behind a
reverse proxy) unless you start the server with `WEBBLOX_ADMIN_TOKEN=<secret>`;
then anyone who enters that token in the panel can install. It only ever
installs the pinned revision, one install at a time, and needs Node, npm and
git on the server.

```js
import { ManagedPlugin } from "@mercuryworkshop/scramjet-controller";
import { createRovalraPlugin } from "./integrations/rovalra/plugin.js";
import { createWebbloxPlugin } from "./integrations/scramjet/plugin.js";

const plugins = [createRovalraPlugin(ManagedPlugin), createWebbloxPlugin(ManagedPlugin)];
controller.createFrame(iframe, { plugins });
```

The server serves the build at `/ext/rovalra/`; if you embed webblox in your
own server, mount `createExtHandler` from `server/ext.mjs` too. With the port
installed, the bundled Wisp server also allows `*.rovalra.com` (RoValra's API).

| Piece | How it runs |
|---|---|
| Files | Reachable inside proxied pages at `<page origin>/.webblox-ext/rovalra/…`. A Scramjet fetch hook answers those paths *before* rewriting, so the scripts are rewritten like any page script and see roblox.com as their location. |
| Content scripts | Added to the top of `<head>` on roblox.com pages; Scramjet's client loads first, then these, then the page, like `document_start`. Top-level pages only. The isolated-world script receives `chrome` as a function argument, not a global. |
| Background | Runs in a hidden same-origin iframe. Its Roblox/RoValra requests go out through an open proxied page's `fetch`, so they use the proxy's cookies. |
| `chrome.*` | `integrations/rovalra/runtime.js`: storage (local/session/sync, `onChanged`, persisted in IndexedDB and synced across tabs), runtime and tabs messaging with Chrome's `lastError`/promise rules, `getURL`/`getManifest`, `scripting.executeScript`/`insertCSS`, `onInstalled`/`onStartup`, permissions. |

Not emulated: `webRequest`, `webNavigation`, `contextMenus`, `cookies`, and
`declarativeNetRequest` rules (accepted and ignored). RoValra features built
on those stay off, including the account switcher (needs `cookies`) and the
redirect-based features. Its popup/settings page isn't wired up; settings it
shows on roblox.com pages work.

Licensing: RoValra is GPL-3.0. `fetch-rovalra` removes the branding images
its licence excludes from the GPL (logo, icons, contributor and donator art)
and records the upstream commit in `extensions/rovalra/PORT.json`. If you
serve the port to others, the GPL applies to it; point users to the upstream
source at that commit. `extensions/` is git-ignored.

## Caveats

- The join tweaks and qdmux name come from observing a working deployment,
  not from Roblox. A Roblox change can break them; `public/join.js` is the
  place to fix it.
- Using a modified client, and spoofing native user agents, can get an
  account warned or banned by Roblox. Use an account you can afford to lose.
- Roblox rate-limits by IP, and every player's API traffic comes from the
  Wisp server's IP.
- The engine and its assets belong to Roblox. Each browser downloads them
  straight from Roblox's CDN; this project never hosts or redistributes them.
- `@mercuryworkshop/epoxy-transport` is AGPL-3.0 and is served to browsers
  from `/play/epoxy.mjs`; check what that means for your deployment.
