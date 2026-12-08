// Serves the player under /play/: the host page (public/) and the epoxy
// client bundle. The Roblox engine is not served from here: each browser
// installs it from Roblox's CDN and its service worker serves it locally.
//
// Every response carries COOP same-origin + COEP require-corp: the engine runs
// pthreads over a shared WebAssembly.Memory, which needs SharedArrayBuffer,
// which needs a cross-origin isolated page.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

export const PREFIX = "/play/";

const PAGE_FILES = new Set(["index.html", "player.js", "relay.js", "launcher.js", "session.js", "join.js", "cookies.js", "extensions.js", "engine-install.js", "engine-panel.js", "sw.js", "player.css"]);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

export function isolationHeaders(extra = {}) {
  return {
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    ...extra,
  };
}

async function fileInfo(path) {
  try {
    const s = await stat(path);
    return s.isFile() ? s : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ page: string, epoxy: string }} opts
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, pathname: string) => Promise<void>}
 */
export function createPlayerHandler(opts) {
  const page = resolve(opts.page);
  const epoxy = resolve(opts.epoxy);

  function send(res, status, headers, body) {
    res.writeHead(status, isolationHeaders(headers));
    res.end(body);
  }

  async function sendFile(req, res, path, more = {}) {
    const info = await fileInfo(path);
    if (!info) return false;
    const headers = {
      "content-type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(info.size),
      "cache-control": "no-cache",
      "last-modified": info.mtime.toUTCString(),
      ...more,
    };
    const since = Date.parse(req.headers["if-modified-since"] ?? "");
    if (!Number.isNaN(since) && Math.floor(info.mtimeMs / 1000) <= Math.floor(since / 1000)) {
      delete headers["content-length"];
      send(res, 304, headers);
      return true;
    }
    res.writeHead(200, isolationHeaders(headers));
    if (req.method === "HEAD") res.end();
    else createReadStream(path).pipe(res);
    return true;
  }

  return async function handle(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, { allow: "GET, HEAD", "content-type": "text/plain" }, "method not allowed\n");
    }
    let rel;
    try {
      rel = decodeURIComponent(pathname.slice(PREFIX.length));
    } catch {
      return send(res, 400, { "content-type": "text/plain" }, "bad path\n");
    }
    if (rel === "") rel = "index.html";
    if (rel === "epoxy.mjs") {
      if (await sendFile(req, res, epoxy)) return;
    } else if (PAGE_FILES.has(rel)) {
      // The service worker must be allowed to control all of /play/.
      if (await sendFile(req, res, join(page, rel), rel === "sw.js" ? { "service-worker-allowed": PREFIX } : {})) return;
    }
    send(res, 404, { "content-type": "text/plain" }, "not found\n");
  };
}
