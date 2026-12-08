// Serves installed extensions (extensions/<name>/) at /ext/<name>/ for the
// Scramjet port in integrations/. Read-only, no directory listings.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";

export const EXT_PREFIX = "/ext/";
const NAME = /^[a-z0-9-]{1,40}$/;
const SEGMENT = /^[\w@ .()+,'&-]+$/;
const TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/** Validates "<name>/<path>" and returns [name, path segments] or null. */
export function parseExtPath(rel) {
  const parts = rel.split("/");
  const [name, ...rest] = parts;
  if (!NAME.test(name ?? "") || !rest.length) return null;
  if (rest.some((s) => !SEGMENT.test(s) || s === "." || s === "..")) return null;
  return [name, rest];
}

export function createExtHandler({ root }) {
  const base = resolve(root);
  return async function handleExt(req, res, pathname) {
    const fail = (status) => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(status === 404 ? "not found\n" : "bad request\n");
    };
    if (req.method !== "GET" && req.method !== "HEAD") return fail(405);
    let rel;
    try {
      rel = decodeURIComponent(pathname.slice(EXT_PREFIX.length));
    } catch {
      return fail(400);
    }
    const parsed = parseExtPath(rel);
    if (!parsed) return fail(404);
    const path = resolve(base, parsed[0], ...parsed[1]);
    if (!path.startsWith(join(base, parsed[0]) + sep)) return fail(404);
    let info;
    try {
      info = await stat(path);
    } catch {
      return fail(404);
    }
    if (!info.isFile()) return fail(404);
    res.writeHead(200, {
      "content-type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(info.size),
      "cache-control": "no-cache",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
      "x-content-type-options": "nosniff",
    });
    if (req.method === "HEAD") return res.end();
    createReadStream(path).pipe(res);
  };
}
