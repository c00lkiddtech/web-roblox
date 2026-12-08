// /play/api/rovalra: lets the launcher download and install the RoValra port
// on this server and watch it happen.
//
//   GET  /play/api/rovalra          status, current job, and whether you may install
//   POST /play/api/rovalra/install  start an install (pinned revision only)
//   GET  /play/api/rovalra/events   progress as a text/event-stream
//
// Installing runs git, npm and a build on the server, so only these callers
// may start one or read its log:
//   * a request made on the server machine itself (loopback, not proxied), or
//   * one carrying the WEBBLOX_ADMIN_TOKEN value in an x-webblox-admin header.
// Writes also need an x-webblox-request header, which a cross-site page can't
// send without a CORS preflight this server never approves.

import { timingSafeEqual } from "node:crypto";
import { installRovalra, readRovalraStatus } from "../scripts/fetch-rovalra.mjs";
import { isolationHeaders } from "./player.mjs";

export const API_PREFIX = "/play/api/rovalra";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip"];
const MAX_LOG = 400;

/** Decides whether a request may install / read the install log. */
export function installPermission(req, adminToken) {
  const given = req.headers["x-webblox-admin"];
  if (adminToken && typeof given === "string" && given.length > 0) {
    const a = Buffer.from(given);
    const b = Buffer.from(adminToken);
    if (a.length === b.length && timingSafeEqual(a, b)) return { allowed: true, via: "token" };
    return { allowed: false, reason: "That admin token is wrong." };
  }
  const proxied = PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
  if (!proxied && LOOPBACK.has(req.socket?.remoteAddress ?? "")) return { allowed: true, via: "local" };
  return {
    allowed: false,
    needsToken: true,
    reason: adminToken
      ? "Installing needs the admin token (WEBBLOX_ADMIN_TOKEN on the server)."
      : "Installing is only allowed from the server machine itself. To allow it from here, start the server with WEBBLOX_ADMIN_TOKEN set.",
  };
}

/** Same-origin check for writes. */
function sameOrigin(req) {
  if (req.headers["x-webblox-request"] !== "1") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/**
 * @param {{ extensionsRoot: string, adminToken?: string, installer?: typeof installRovalra,
 *           status?: () => object, onInstalled?: (report: object) => void }} opts
 */
export function createRovalraApi({ extensionsRoot, adminToken = "", installer = installRovalra, status, onInstalled = () => {} }) {
  const out = `${extensionsRoot}/rovalra`;
  const readStatus = status ?? (() => readRovalraStatus(out));
  let job = { state: "idle" };

  const json = (res, code, body) => {
    res.writeHead(code, isolationHeaders({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }));
    res.end(JSON.stringify(body));
  };

  const publicJob = () => {
    const { state, phase, startedAt, finishedAt, error, report } = job;
    return { state, phase, startedAt, finishedAt, error, report };
  };

  function emit(event) {
    if (event.type === "log") {
      job.logCount = (job.logCount ?? 0) + 1;
      job.events.push(event);
      // Keep phases and the end; trim old log lines.
      const logs = job.events.filter((e) => e.type === "log");
      if (logs.length > MAX_LOG) job.events.splice(job.events.indexOf(logs[0]), 1);
    } else {
      job.events.push(event);
    }
    if (event.type === "phase") job.phase = event.phase;
    for (const send of job.listeners) send(event);
  }

  function start() {
    job = { state: "running", phase: null, startedAt: new Date().toISOString(), events: [], listeners: new Set() };
    const current = job;
    installer({ out, onEvent: (e) => (e.type === "done" ? null : emit(e)) })
      .then((report) => {
        current.state = "done";
        current.report = report;
        current.finishedAt = new Date().toISOString();
        emit({ type: "done", report });
        try {
          onInstalled(report);
        } catch {}
      })
      .catch((err) => {
        current.state = "error";
        current.error = String(err?.message ?? err);
        current.finishedAt = new Date().toISOString();
        emit({ type: "error", message: current.error });
      })
      .finally(() => {
        for (const close of current.closers ?? []) close();
      });
  }

  function stream(req, res) {
    res.writeHead(200, isolationHeaders({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    }));
    const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    send({ type: "job", job: publicJob() });
    for (const e of job.events ?? []) send(e);
    if (job.state !== "running") return res.end();
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    const close = () => {
      clearInterval(ping);
      job.listeners?.delete(send);
      res.end();
    };
    job.listeners.add(send);
    (job.closers ??= []).push(close);
    req.on("close", close);
  }

  return async function handleRovalraApi(req, res, pathname) {
    const sub = pathname.slice(API_PREFIX.length) || "/";
    const perm = installPermission(req, adminToken);

    if (sub === "/" && req.method === "GET") {
      return json(res, 200, { status: readStatus(), job: publicJob(), permission: { allowed: perm.allowed, reason: perm.reason ?? null, needsToken: Boolean(perm.needsToken) } });
    }
    if (sub === "/install" && req.method === "POST") {
      if (!sameOrigin(req)) return json(res, 403, { error: "Cross-site requests can't start an install." });
      if (!perm.allowed) return json(res, 403, { error: perm.reason, needsToken: Boolean(perm.needsToken) });
      if (job.state === "running") return json(res, 409, { error: "An install is already running.", job: publicJob() });
      start();
      return json(res, 202, { started: true, job: publicJob() });
    }
    if (sub === "/events" && req.method === "GET") {
      if (!sameOrigin(req)) return json(res, 403, { error: "Cross-site requests can't read the install log." });
      if (!perm.allowed) return json(res, 403, { error: perm.reason, needsToken: Boolean(perm.needsToken) });
      return stream(req, res);
    }
    return json(res, 404, { error: "not found" });
  };
}
