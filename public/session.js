// Getting a Roblox session (.ROBLOSECURITY) into the relay's cookie jar.
//
// 1. Already in the jar from an earlier visit.
// 2. From a Scramjet 2 proxy browser on this same origin: its controller keeps
//    cookies in IndexedDB "__scramjet_controller", store "state", key
//    "cookies", a JSON object keyed "domain@path@name".
// 3. Pasted by the user.

import { cleanPastedSession, domainMatch, SESSION_COOKIE } from "./cookies.js";

const SCRAMJET_DB = "__scramjet_controller";

/** Pulls .ROBLOSECURITY out of a Scramjet cookie dump (string or object). */
export function sessionFromScramjetDump(dump) {
  let data = dump;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const entries = Array.isArray(data) ? data.map((c) => [`${c?.domain}@${c?.path}@${c?.name}`, c]) : Object.entries(data);
  for (const [key, cookie] of entries) {
    const parts = String(key).split("@");
    const name = typeof cookie === "object" && cookie?.name ? cookie.name : parts[parts.length - 1];
    const domain = typeof cookie === "object" && cookie?.domain ? cookie.domain : parts[0];
    if (name !== SESSION_COOKIE || !domainMatch("www.roblox.com", String(domain).replace(/^\./, ""))) continue;
    let value = typeof cookie === "string" ? cookie : cookie?.value;
    if (typeof value === "string" && value.startsWith(`${SESSION_COOKIE}=`)) value = value.slice(SESSION_COOKIE.length + 1).split(";")[0];
    const clean = cleanPastedSession(value ?? "");
    if (clean) return clean;
  }
  return null;
}

/**
 * Reads Scramjet's cookie dump without ever creating the database: if it
 * doesn't exist, the upgrade that open() starts is aborted, which rolls the
 * creation back.
 */
export function readScramjetSession(idb = globalThis.indexedDB) {
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    let req;
    try {
      req = idb.open(SCRAMJET_DB);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      try {
        req.transaction.abort();
      } catch {}
    };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      const done = (v) => {
        db.close();
        resolve(v);
      };
      if (!db.objectStoreNames.contains("state")) return done(null);
      try {
        const get = db.transaction("state", "readonly").objectStore("state").get("cookies");
        get.onsuccess = () => done(sessionFromScramjetDump(get.result));
        get.onerror = () => done(null);
      } catch {
        done(null);
      }
    };
  });
}

/** Who the session belongs to, or null if Roblox says it isn't signed in. */
export async function whoAmI(relay) {
  const res = await relay.fetch("https://users.roblox.com/v1/users/authenticated", { headers: { accept: "application/json" } });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`users.roblox.com answered ${res.status}`);
  const me = await res.json();
  return me?.id ? me : null;
}

/**
 * Shows the sign-in dialog and resolves once a working session is in the jar
 * (or rejects if the user closes it).
 */
export function askForSession({ jar, relay, dialog, reason }) {
  const form = dialog.querySelector("form");
  const input = form.elements.namedItem("cookie");
  const error = dialog.querySelector("[data-role=error]");
  const note = dialog.querySelector("[data-role=reason]");
  note.textContent = reason ?? "";
  note.hidden = !reason;
  error.textContent = "";
  input.value = "";

  return new Promise((resolve, reject) => {
    const fail = (text) => {
      error.textContent = text;
      form.querySelector("button[type=submit]").disabled = false;
    };
    form.onsubmit = async (e) => {
      if (e.submitter?.value === "cancel") return; // let the dialog close
      e.preventDefault();
      form.querySelector("button[type=submit]").disabled = true;
      error.textContent = "";
      let value = input.value.trim() ? cleanPastedSession(input.value) : await readScramjetSession();
      if (!value) {
        return fail(input.value.trim()
          ? "That doesn't look like a .ROBLOSECURITY value."
          : "No Roblox sign-in found in this site's proxy browser. Sign in there first, or paste the cookie.");
      }
      jar.setSession(value);
      try {
        const me = await whoAmI(relay);
        if (!me) {
          jar.clearSession();
          return fail("Roblox didn't accept that session. It may have expired; sign in again.");
        }
        dialog.close();
        resolve(me);
      } catch (err) {
        fail(`Couldn't reach Roblox: ${err.message}`);
      }
    };
    dialog.onclose = () => {
      if (dialog.returnValue === "cancel") reject(new Error("sign-in cancelled"));
    };
    dialog.showModal();
  });
}

/** Makes sure the jar holds a session Roblox accepts; returns the user. */
export async function ensureSession({ jar, relay, dialog }) {
  if (!jar.session) {
    const fromProxy = await readScramjetSession();
    if (fromProxy) jar.setSession(fromProxy);
  }
  if (jar.session) {
    const me = await whoAmI(relay);
    if (me) return me;
    jar.clearSession();
    return askForSession({ jar, relay, dialog, reason: "Your saved Roblox session has expired." });
  }
  return askForSession({ jar, relay, dialog });
}
