// Launcher panel: download/install the RoValra port on this server and show
// what happened. Talks to /play/api/rovalra (server/rovalra-api.mjs).

// The install API is part of the Node server; on a static host it doesn't
// exist and the panel stays hidden.
const API = new URL("api/rovalra", new URL("./", location.href)).href;
const TOKEN_KEY = "webblox:admin-token";
const STEPS = [
  ["clone", "Download source"],
  ["deps", "Install build tools"],
  ["build", "Build"],
  ["strip", "Remove excluded branding"],
  ["install", "Install"],
];

const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
const short = (c) => (c ? String(c).slice(0, 7) : "?");
const when = (iso) => {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
};

function headers() {
  const h = { "x-webblox-request": "1" };
  const token = sessionStorage.getItem(TOKEN_KEY);
  if (token) h["x-webblox-admin"] = token;
  return h;
}

/** Reads a text/event-stream response body, calling onEvent per event. */
export async function readEvents(body, onEvent) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      try {
        onEvent(JSON.parse(data));
      } catch {}
    }
  }
}

export function startExtensionsPanel(root) {
  const $ = (sel) => root.querySelector(sel);
  const statusLine = $("[data-role=ext-status]");
  const button = $("[data-role=ext-install]");
  const steps = $("[data-role=ext-steps]");
  const report = $("[data-role=ext-report]");
  const log = $("[data-role=ext-log]");
  const logBox = $("[data-role=ext-logbox]");
  const tokenForm = $("[data-role=ext-token]");
  const errorLine = $("[data-role=ext-error]");
  let timer = null;
  let startedAt = 0;
  let current = null;

  function renderSteps(active, state) {
    steps.replaceChildren(...STEPS.map(([id, label]) => {
      const li = document.createElement("li");
      const idx = STEPS.findIndex(([s]) => s === id);
      const at = STEPS.findIndex(([s]) => s === active);
      li.textContent = label;
      li.className = state === "done" || idx < at ? "done" : idx === at ? (state === "error" ? "failed" : "active") : "";
      return li;
    }));
    steps.hidden = !active && state !== "done";
  }

  function renderStatus(status) {
    if (status?.installed) {
      statusLine.textContent = `Installed: RoValra ${status.version ?? "?"} (commit ${short(status.commit)})${status.builtAt ? `, built ${when(status.builtAt)}` : ""}.`;
      button.textContent = "Reinstall RoValra";
    } else {
      statusLine.textContent = "Not installed.";
      button.textContent = "Download RoValra";
    }
  }

  function renderReport(r) {
    report.hidden = false;
    report.replaceChildren();
    const rows = [
      ["Version", r.version ?? "?"],
      ["Commit", short(r.commit)],
      ["Files", String(r.files ?? "?")],
      ["Size", r.bytes ? mb(r.bytes) : "?"],
      ["Branding removed", `${r.removed?.length ?? 0} images (not covered by RoValra's GPL licence)`],
      ["Took", r.durationMs ? `${Math.round(r.durationMs / 1000)} s` : "?"],
    ];
    const h = document.createElement("strong");
    h.textContent = "RoValra installed";
    const dl = document.createElement("dl");
    for (const [k, v] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      dl.append(dt, dd);
    }
    const note = document.createElement("p");
    note.textContent = "It now loads on roblox.com pages in this site's Scramjet browser. Reload any open roblox.com tabs there.";
    report.append(h, dl, note);
  }

  function addLog(line) {
    logBox.hidden = false;
    log.textContent += `${line}\n`;
    if (log.textContent.length > 60_000) log.textContent = log.textContent.slice(-50_000);
    log.scrollTop = log.scrollHeight;
  }

  function tick() {
    const s = Math.round((Date.now() - startedAt) / 1000);
    const label = STEPS.find(([id]) => id === current)?.[1] ?? "Starting";
    statusLine.textContent = `${label}… (${s} s)`;
  }

  function busy(on) {
    button.disabled = on;
    clearInterval(timer);
    if (on) timer = setInterval(tick, 1000);
  }

  async function follow() {
    const res = await fetch(`${API}/events`, { headers: headers() });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    let finished = false;
    await readEvents(res.body, (e) => {
      if (e.type === "job" && e.job?.startedAt) startedAt = Date.parse(e.job.startedAt);
      if (e.type === "phase") {
        current = e.phase;
        renderSteps(current, "running");
        addLog(`» ${e.label}`);
        tick();
      } else if (e.type === "log") {
        addLog(e.line);
      } else if (e.type === "done") {
        finished = true;
        busy(false);
        renderSteps(current, "done");
        renderStatus({ installed: true, ...e.report });
        renderReport(e.report);
      } else if (e.type === "error") {
        finished = true;
        busy(false);
        renderSteps(current, "error");
        errorLine.textContent = `Install failed: ${e.message}`;
        refresh();
      }
    });
    if (!finished) busy(false);
  }

  async function install() {
    errorLine.textContent = "";
    report.hidden = true;
    log.textContent = "";
    const res = await fetch(`${API}/install`, { method: "POST", headers: headers() });
    const body = await res.json().catch(() => ({}));
    if (res.status === 403) {
      errorLine.textContent = body.error ?? "Not allowed.";
      tokenForm.hidden = !body.needsToken && !sessionStorage.getItem(TOKEN_KEY);
      if (body.needsToken) tokenForm.hidden = false;
      return;
    }
    if (res.status !== 202 && res.status !== 409) {
      errorLine.textContent = body.error ?? `Couldn't start (HTTP ${res.status}).`;
      return;
    }
    startedAt = Date.parse(body.job?.startedAt ?? new Date().toISOString());
    current = body.job?.phase ?? null;
    renderSteps(current ?? "clone", "running");
    busy(true);
    tick();
    try {
      await follow();
    } catch (err) {
      busy(false);
      errorLine.textContent = `Lost the progress stream: ${err.message}`;
    }
  }

  async function refresh() {
    // The single-file page (window.WEBBLOX) runs on static hosts, which have
    // no install API: keep the panel hidden without asking.
    if (globalThis.WEBBLOX) {
      root.hidden = true;
      return;
    }
    try {
      const res = await fetch(API, { headers: headers() });
      if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) {
        root.hidden = true;
        return;
      }
      const { status, job, permission } = await res.json();
      renderStatus(status);
      if (!permission.allowed && permission.needsToken) {
        tokenForm.hidden = false;
        errorLine.textContent = permission.reason ?? "";
      }
      if (job?.state === "running" && permission.allowed) {
        startedAt = Date.parse(job.startedAt);
        current = job.phase;
        renderSteps(current ?? "clone", "running");
        busy(true);
        follow().catch(() => busy(false));
      }
    } catch (err) {
      statusLine.textContent = `Couldn't read the install status: ${err.message}`;
    }
  }

  root.hidden = false;
  button.addEventListener("click", () => install().catch((e) => (errorLine.textContent = e.message)));
  tokenForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const v = tokenForm.elements.namedItem("token").value.trim();
    if (v) sessionStorage.setItem(TOKEN_KEY, v);
    else sessionStorage.removeItem(TOKEN_KEY);
    tokenForm.hidden = true;
    errorLine.textContent = "";
    refresh();
  });
  refresh();
}
