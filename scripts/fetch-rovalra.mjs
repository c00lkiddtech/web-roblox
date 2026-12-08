#!/usr/bin/env node
// Fetches RoValra (https://github.com/NotValra/RoValra, GPL-3.0) at a pinned
// commit, builds its Chrome bundle, and installs it into extensions/rovalra/
// for the Scramjet port in integrations/rovalra/.
//
//   node scripts/fetch-rovalra.mjs              # the pinned commit below
//   node scripts/fetch-rovalra.mjs <commit|tag> # another revision
//
// RoValra's licence excludes some branding images from the GPL; they are not
// licensed for reuse, so they are deleted from the build and replaced with a
// neutral placeholder. Its LICENSE is kept next to the build.

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OUT = join(ROOT, "extensions", "rovalra");
const REPO = "https://github.com/NotValra/RoValra.git";
export const PINNED = "77e42fe"; // v2.7.4, 2026-11-30

// From RoValra's LICENSE: "excluded from the GPL-3.0 license and are not
// open-source assets". Paths are relative to the built extension.
export const EXCLUDED = [
  "public/Assets/Contributor.png",
  "public/Assets/icon-16.png",
  "public/Assets/icon-48.png",
  "public/Assets/icon-128.png",
  "public/Assets/RoValraLogo.png",
  "public/Assets/DonatorTiers",
];

// 1x1 transparent PNG.
const PLACEHOLDER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** Removes the licence-excluded assets from a built extension folder. */
export function stripExcluded(dir) {
  const removed = [];
  for (const rel of EXCLUDED) {
    const path = join(dir, rel);
    if (!existsSync(path)) continue;
    if (statSync(path).isDirectory()) {
      const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
      for (const file of walk(path)) {
        rmSync(file);
        if (file.endsWith(".png")) writeFileSync(file, PLACEHOLDER);
        removed.push(relative(dir, file).split(sep).join("/"));
      }
    } else {
      rmSync(path);
      if (path.endsWith(".png")) writeFileSync(path, PLACEHOLDER);
      removed.push(rel);
    }
  }
  return removed;
}

// ---- install ------------------------------------------------------------------

/** Runs a command without blocking the event loop; streams its output lines. */
function run(cmd, args, cwd, onLine, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], signal, env: { ...process.env, npm_config_update_notifier: "false" } });
    let out = "";
    const feed = (buf) => {
      const text = buf.toString();
      out += text;
      for (const line of text.split(/\r?\n/)) if (line.trim()) onLine(line.trimEnd());
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args[0]} exited with code ${code}`))));
  });
}

function folderStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        files++;
        bytes += st.size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

/** What's installed now, from extensions/rovalra/PORT.json and manifest.json. */
export function readRovalraStatus(out = OUT) {
  try {
    const port = JSON.parse(readFileSync(join(out, "PORT.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    return {
      installed: true,
      version: manifest.version ?? null,
      commit: port.commit ?? null,
      builtAt: port.builtAt ?? null,
      files: port.files ?? null,
      bytes: port.bytes ?? null,
      removed: port.removed ?? [],
      upstream: port.upstream ?? null,
    };
  } catch {
    return { installed: false };
  }
}

export const PHASES = [
  ["clone", "Downloading RoValra's source"],
  ["deps", "Installing build tools"],
  ["build", "Building the extension"],
  ["strip", "Removing licence-excluded branding"],
  ["install", "Installing"],
];

/**
 * Downloads, builds and installs RoValra. Never takes a revision from a web
 * request: the server only ever installs PINNED.
 *
 * @param {{ rev?: string, out?: string, onEvent?: (e: object) => void, signal?: AbortSignal }} [opts]
 * @returns {Promise<object>} the report also written to PORT.json
 */
export async function installRovalra({ rev = PINNED, out = OUT, onEvent = () => {}, signal } = {}) {
  if (!/^[\w.\-/]{4,64}$/.test(rev)) throw new Error(`"${rev}" doesn't look like a commit or tag`);
  const started = Date.now();
  const phase = (id) => onEvent({ type: "phase", phase: id, label: Object.fromEntries(PHASES)[id], at: Date.now() - started });
  const log = (line) => onEvent({ type: "log", line });
  const work = mkdtempSync(join(tmpdir(), "rovalra-"));
  const src = join(work, "src");
  const staging = `${out}.new`;
  try {
    phase("clone");
    log(`git clone ${REPO} (${rev})`);
    await run("git", ["clone", "--quiet", "--filter=blob:none", "--no-checkout", REPO, src], undefined, log, signal);
    await run("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", rev], src, log, signal);
    const commit = (await run("git", ["rev-parse", "HEAD"], src, () => {}, signal)).trim();
    log(`commit ${commit}`);

    phase("deps");
    await run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], src, log, signal);

    phase("build");
    await run("node", ["build.js"], src, log, signal);
    const dist = join(src, "dist");
    if (!existsSync(join(dist, "manifest.json"))) throw new Error("the build produced no dist/manifest.json");

    phase("strip");
    const removed = stripExcluded(dist);
    for (const r of removed) log(`removed ${r}`);

    phase("install");
    // Build the new copy beside the old one, then swap, so a failed install
    // never leaves a half-written extension in place.
    rmSync(staging, { recursive: true, force: true });
    cpSync(dist, staging, { recursive: true });
    const { files, bytes } = folderStats(staging);
    const manifest = JSON.parse(readFileSync(join(staging, "manifest.json"), "utf8"));
    const report = {
      upstream: REPO.replace(/\.git$/, ""),
      version: manifest.version ?? null,
      commit,
      builtAt: new Date().toISOString(),
      files,
      bytes,
      removed,
      durationMs: Date.now() - started,
      licence: "GPL-3.0 (see LICENSE); branding assets excluded by that licence were removed",
      note: "Unofficial port for webblox. Not affiliated with or endorsed by RoValra or Roblox.",
    };
    writeFileSync(join(staging, "PORT.json"), JSON.stringify(report, null, 2) + "\n");
    const old = `${out}.old`;
    rmSync(old, { recursive: true, force: true });
    if (existsSync(out)) renameSync(out, old);
    renameSync(staging, out);
    rmSync(old, { recursive: true, force: true });
    onEvent({ type: "done", report });
    return report;
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rev = process.argv[2];
  installRovalra({
    rev,
    onEvent: (e) => {
      if (e.type === "phase") console.log(`» ${e.label}`);
      else if (e.type === "log" && !/^(Compiled SCSS|Copied, Compressed)/.test(e.line)) console.log(`  ${e.line}`);
      else if (e.type === "done") {
        const r = e.report;
        console.log(`done: RoValra ${r.version} (${r.commit.slice(0, 7)}), ${r.files} files, ${(r.bytes / 1e6).toFixed(1)} MB, ${r.removed.length} branding assets removed, ${Math.round(r.durationMs / 1000)} s`);
      }
    },
  }).catch((e) => {
    console.error(`fetch-rovalra: ${e.message}`);
    process.exit(1);
  });
}
