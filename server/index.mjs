#!/usr/bin/env node
// webblox server: the player at /play/ and a Wisp endpoint at /wisp/.
//
//   node server/index.mjs            # 127.0.0.1:8080
//   PORT=3000 HOST=0.0.0.0 node server/index.mjs
//
// The Wisp endpoint only opens TLS connections to Roblox (port 443), so it
// can't be used as a general proxy. The player's epoxy client does TLS
// inside the browser; this server only ever sees ciphertext.

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { createExtHandler, EXT_PREFIX } from "./ext.mjs";
import { API_PREFIX, createRovalraApi } from "./rovalra-api.mjs";
import { createPlayerHandler, isolationHeaders, PREFIX } from "./player.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROBLOX_HOSTS = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
// RoValra's own API, allowed only when the RoValra port is installed.
export const ROVALRA_HOSTS = /(^|\.)rovalra\.com$/i;

export function configureWisp({ extensionsRoot = join(ROOT, "extensions") } = {}) {
  wisp.options.hostname_whitelist = [ROBLOX_HOSTS];
  if (existsSync(join(extensionsRoot, "rovalra", "manifest.json"))) wisp.options.hostname_whitelist.push(ROVALRA_HOSTS);
  wisp.options.port_whitelist = [443];
  wisp.options.allow_direct_ip = false;
  wisp.options.allow_udp_streams = false;
  logging.set_level(logging.WARN);
}

export function createWebbloxServer({
  extensionsRoot = join(ROOT, "extensions"),
  adminToken = process.env.WEBBLOX_ADMIN_TOKEN ?? "",
  rovalraInstaller,
} = {}) {
  configureWisp({ extensionsRoot });
  const handleExt = createExtHandler({ root: extensionsRoot });
  const handleRovalraApi = createRovalraApi({
    extensionsRoot,
    adminToken,
    installer: rovalraInstaller,
    // A fresh install also needs RoValra's API host allowed through Wisp.
    onInstalled: () => configureWisp({ extensionsRoot }),
  });
  const handlePlayer = createPlayerHandler({
    page: join(ROOT, "public"),
    // The browser imports it as an ES module: serve the .mjs build, not the
    // CommonJS one require.resolve would pick.
    epoxy: fileURLToPath(import.meta.resolve("@mercuryworkshop/epoxy-transport")),
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/" || url.pathname === PREFIX.slice(0, -1)) {
      res.writeHead(308, { location: PREFIX + url.search });
      return res.end();
    }
    if (url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`)) {
      return handleRovalraApi(req, res, url.pathname).catch((err) => {
        console.error(`[webblox] ${url.pathname}: ${err.stack ?? err}`);
        if (!res.headersSent) res.writeHead(500, isolationHeaders({ "content-type": "text/plain" }));
        res.end();
      });
    }
    if (url.pathname.startsWith(PREFIX)) {
      return handlePlayer(req, res, url.pathname).catch((err) => {
        console.error(`[webblox] ${url.pathname}: ${err.stack ?? err}`);
        if (!res.headersSent) res.writeHead(500, isolationHeaders({ "content-type": "text/plain" }));
        res.end();
      });
    }
    if (url.pathname.startsWith(EXT_PREFIX)) {
      return handleExt(req, res, url.pathname).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
  });

  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url ?? "/", "http://localhost").pathname === "/wisp/") wisp.routeRequest(req, socket, head);
    else socket.destroy();
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || "127.0.0.1";
  createWebbloxServer().listen(port, host, () => {
    console.log(`[webblox] http://${host === "0.0.0.0" ? "localhost" : host}:${port}${PREFIX}`);
  });
}
