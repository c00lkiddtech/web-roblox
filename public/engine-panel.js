// Launcher card for the Roblox engine installed in this browser:
// install / update / remove, with progress.

import { browserEngine, formatMB, installEngine, latestEngine, removeEngine } from "./engine-install.js";

export function describeProgress(p) {
  if (p.phase === "flags") return "Saving the matching settings…";
  if (p.phase === "done") return "Installed.";
  const pct = p.total ? Math.min(99, Math.floor((p.done / p.total) * 100)) : 0;
  return `Downloading the engine from Roblox (about 24 MB)… ${pct}%`;
}

export function startEnginePanel(root, relay) {
  const $ = (sel) => root.querySelector(sel);
  const line = $("[data-role=engine-status]");
  const install = $("[data-role=engine-install]");
  const remove = $("[data-role=engine-remove]");
  const bar = $("[data-role=engine-progress]");
  const error = $("[data-role=engine-error]");
  root.hidden = false;
  let busy = false;

  async function refresh() {
    error.textContent = "";
    const local = await browserEngine();
    remove.hidden = !local;
    if (local) {
      line.textContent = `Installed in this browser: ${local.version ? `${local.version} ` : ""}(${local.upload}), ${formatMB(local.bytes)} stored. Game assets are added as you play.`;
      install.textContent = "Check for update";
    } else {
      line.textContent = "Not installed. Games install it automatically when you join, or install it now (about 24 MB download, 36 MB stored in this browser).";
      install.textContent = "Install engine";
    }
  }

  install.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    install.disabled = remove.disabled = true;
    error.textContent = "";
    try {
      const local = await browserEngine();
      const latest = await latestEngine(relay);
      if (local?.upload === latest.upload) {
        line.textContent = `Up to date: ${latest.version ?? ""} (${latest.upload}).`;
        return;
      }
      bar.hidden = false;
      await installEngine({
        relay,
        upload: latest.upload,
        onProgress: (p) => {
          line.textContent = describeProgress(p);
          bar.value = p.total ? p.done / p.total : 0;
        },
      });
      await refresh();
    } catch (err) {
      error.textContent = `Install failed: ${err.message}`;
    } finally {
      busy = false;
      bar.hidden = true;
      install.disabled = remove.disabled = false;
    }
  });

  remove.addEventListener("click", async () => {
    if (busy || !confirm("Remove the Roblox engine from this browser? Games will download it again next time.")) return;
    await removeEngine();
    await refresh();
  });

  refresh().catch((e) => (line.textContent = `Couldn't check the engine: ${e.message}`));
}
