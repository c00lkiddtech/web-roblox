// The launcher at /play/ (no ?placeId=): a home screen with rows of games,
// friends, favorites, recently played, charts and search, plus settings.
// Roblox's APIs have no CORS for this site, so JSON goes through the relay;
// thumbnails load directly (tr.rbxcdn.com allows CORS).

import { parseGameLink } from "./join.js";

// ---- pure helpers (unit-tested) ---------------------------------------------

/** Collects games from an omni-search answer, whatever grouping it uses. */
export function gamesFromSearch(json) {
  const out = [];
  const seen = new Set();
  for (const group of json?.searchResults ?? []) {
    for (const item of group?.contents ?? []) {
      const placeId = item?.rootPlaceId ?? item?.placeId;
      if (!placeId || !item?.universeId || seen.has(item.universeId)) continue;
      seen.add(item.universeId);
      out.push({
        universeId: String(item.universeId),
        placeId: String(placeId),
        name: String(item.name ?? "Untitled"),
        creator: item.creatorName ? String(item.creatorName) : "",
        playing: Number.isFinite(item.playerCount) ? item.playerCount : null,
        rating: ratingPercent(item.totalUpVotes, item.totalDownVotes),
      });
    }
  }
  return out;
}

/** Rows from an explore-api get-sorts answer: game sorts only, no ads. */
export function rowsFromSorts(json) {
  return (json?.sorts ?? [])
    .filter((s) => s?.contentType === "Games" && Array.isArray(s.games) && s.games.length)
    .map((s) => ({
      id: String(s.sortId),
      title: String(s.sortDisplayName || s.sortId),
      games: s.games
        .filter((g) => g?.universeId && g?.rootPlaceId && !g.isSponsored)
        .map((g) => ({
          universeId: String(g.universeId),
          placeId: String(g.rootPlaceId),
          name: String(g.name ?? "Untitled"),
          playing: Number.isFinite(g.playerCount) ? g.playerCount : null,
          rating: ratingPercent(g.totalUpVotes, g.totalDownVotes),
        })),
    }))
    .filter((r) => r.games.length);
}

export function ratingPercent(up, down) {
  const u = Number(up) || 0;
  const d = Number(down) || 0;
  return u + d > 0 ? Math.round((u / (u + d)) * 100) : null;
}

export function playUrl(base, { placeId, gameInstanceId }) {
  const url = new URL(base);
  url.search = "";
  url.hash = "";
  url.searchParams.set("placeId", placeId);
  if (gameInstanceId) url.searchParams.set("gameInstanceId", gameInstanceId);
  return url.href;
}

/**
 * Games from the "Continue" sort of a discovery-api omni-recommendation
 * answer (Roblox's home feed, signed in), in Roblox's order.
 */
export function continueFromRecommendations(json) {
  const sort = (json?.sorts ?? []).find((x) => /continue/i.test(String(x?.topic ?? "")) || /continue/i.test(String(x?.topicId ?? "")));
  if (!sort) return [];
  const meta = json?.contentMetadata?.Game ?? {};
  const seen = new Set();
  return (sort.recommendationList ?? [])
    .filter((r) => r?.contentType === "Game" && r.contentId && !seen.has(String(r.contentId)) && seen.add(String(r.contentId)))
    .map((r) => {
      const m = meta[String(r.contentId)] ?? {};
      return {
        universeId: String(r.contentId),
        placeId: m.rootPlaceId ? String(m.rootPlaceId) : "",
        name: m.name ? String(m.name) : "",
        playing: Number.isFinite(m.playerCount) ? m.playerCount : null,
        rating: ratingPercent(m.totalUpVotes, m.totalDownVotes),
      };
    });
}

/** Link to a creator's page on roblox.com. */
export function creatorUrl(creator) {
  if (!creator?.id) return "https://www.roblox.com/";
  return creator.type === "Group" ? `https://www.roblox.com/communities/${creator.id}` : `https://www.roblox.com/users/${creator.id}/profile`;
}

const RECENT_KEY = "webblox:recent";
/** Remembers a launched game (newest first, max 30). */
export function rememberGame(storage, game) {
  const list = recentGames(storage).filter((g) => g.universeId !== game.universeId);
  list.unshift({ universeId: game.universeId, placeId: game.placeId, name: game.name, at: Date.now() });
  storage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 30)));
}
export function recentGames(storage) {
  try {
    const list = JSON.parse(storage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((g) => g?.universeId && g?.placeId) : [];
  } catch {
    return [];
  }
}

// ---- view -----------------------------------------------------------------

const fmt = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const ICON = {
  thumb: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10v10H4V10h3Zm2 10V9.5l4.2-6.3a1.6 1.6 0 0 1 2.9 1.2L15.3 9H20a2 2 0 0 1 2 2.3l-1.3 7A2 2 0 0 1 18.7 20H9Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  person: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 20c.8-3.6 3.6-5.6 7-5.6s6.2 2 7 5.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c.nodeType ? c : document.createTextNode(String(c)));
  return node;
}
const html = (markup) => {
  const t = document.createElement("template");
  t.innerHTML = markup;
  return t.content.firstChild;
};

export function startLauncher({ root, relay, user, onSignIn, onSignOut }) {
  root.hidden = false;
  const $ = (sel) => root.querySelector(sel);
  const main = $("[data-role=view]");
  const icons = new Map(); // universeId -> url | Promise
  let me = user;
  let sortsCache = null;
  let viewSeq = 0;

  // ---- data ----

  async function api(url, init) {
    const res = await relay.fetch(url, { headers: { accept: "application/json" }, ...init });
    if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
    return res.json();
  }

  async function loadSorts() {
    if (sortsCache) return sortsCache;
    const session = crypto.randomUUID();
    const rows = [];
    let token = "";
    for (let page = 0; page < 3; page++) {
      const u = new URL("https://apis.roblox.com/explore-api/v1/get-sorts");
      u.searchParams.set("sessionId", session);
      u.searchParams.set("device", "computer");
      u.searchParams.set("country", "all");
      if (token) u.searchParams.set("sortsPageToken", token);
      const json = await api(u.href);
      rows.push(...rowsFromSorts(json));
      token = json.nextSortsPageToken;
      if (!token) break;
    }
    const seen = new Set();
    sortsCache = rows.filter((r) => !seen.has(r.id) && seen.add(r.id));
    return sortsCache;
  }

  /** Fills game icons for tiles under `scope`, batching thumbnail lookups. */
  async function fillIcons(scope) {
    const imgs = [...scope.querySelectorAll("img[data-universe]:not([src])")];
    const want = [...new Set(imgs.map((i) => i.dataset.universe))].filter((id) => !icons.has(id));
    for (let i = 0; i < want.length; i += 100) {
      const batch = want.slice(i, i + 100);
      const p = api(`https://thumbnails.roblox.com/v1/games/icons?universeIds=${batch.join(",")}&size=256x256&format=Webp&isCircular=false`)
        .then((j) => {
          for (const t of j?.data ?? []) if (t.state === "Completed" && t.imageUrl) icons.set(String(t.targetId), t.imageUrl);
        })
        .catch(() => {});
      batch.forEach((id) => icons.set(id, p));
    }
    await Promise.all([...new Set(imgs.map((i) => icons.get(i.dataset.universe)))].filter((v) => v?.then));
    for (const img of imgs) {
      const url = icons.get(img.dataset.universe);
      if (typeof url === "string") img.src = url;
    }
  }

  async function fillHeadshots(scope) {
    const imgs = [...scope.querySelectorAll("img[data-user]:not([src])")];
    const ids = [...new Set(imgs.map((i) => i.dataset.user))];
    for (let i = 0; i < ids.length; i += 100) {
      try {
        const j = await api(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${ids.slice(i, i + 100).join(",")}&size=150x150&format=Webp&isCircular=true`);
        for (const t of j?.data ?? []) {
          if (t.state !== "Completed") continue;
          for (const img of imgs) if (img.dataset.user === String(t.targetId)) img.src = t.imageUrl;
        }
      } catch {}
    }
  }

  let continueCache = null;
  /** Roblox's own Continue list for the signed-in user ([] if unavailable). */
  async function robloxContinue() {
    if (!me) return [];
    if (continueCache) return continueCache;
    const json = await api("https://apis.roblox.com/discovery-api/omni-recommendation", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ pageType: "Home", sessionId: crypto.randomUUID(), supportedTreatmentTypes: ["SortlessGrid"] }),
    });
    let list = continueFromRecommendations(json);
    // Fill in names/places the feed didn't include.
    const missing = list.filter((g) => !g.name || !g.placeId).map((g) => g.universeId);
    if (missing.length) {
      const info = await api(`https://games.roblox.com/v1/games?universeIds=${missing.slice(0, 50).join(",")}`).catch(() => null);
      const byId = new Map((info?.data ?? []).map((g) => [String(g.id), g]));
      list = list.map((g) => {
        const i = byId.get(g.universeId);
        return i ? { ...g, name: g.name || i.name, placeId: g.placeId || String(i.rootPlaceId), playing: g.playing ?? i.playing } : g;
      });
    }
    continueCache = list.filter((g) => g.placeId);
    return continueCache;
  }

  /** Continue playing: Roblox's list when signed in, then games started here. */
  async function continueGames() {
    const fromRoblox = await robloxContinue().catch(() => []);
    const seen = new Set(fromRoblox.map((g) => g.universeId));
    const local = recentGames(localStorage).filter((g) => !seen.has(g.universeId)).map((g) => ({ ...g, rating: null, playing: null }));
    return [...fromRoblox, ...local];
  }

  const gameCache = new Map();
  async function gameDetails(universeId) {
    if (gameCache.has(universeId)) return gameCache.get(universeId);
    const [info, votes, media] = await Promise.all([
      api(`https://games.roblox.com/v1/games?universeIds=${universeId}`),
      api(`https://games.roblox.com/v1/games/votes?universeIds=${universeId}`).catch(() => null),
      api(`https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${universeId}&countPerUniverse=10&defaults=true&size=768x432&format=Webp&isCircular=false`).catch(() => null),
    ]);
    const game = info?.data?.[0];
    if (!game) throw new Error("Roblox has no game with that id");
    const v = votes?.data?.[0];
    const details = {
      ...game,
      upVotes: v?.upVotes ?? 0,
      downVotes: v?.downVotes ?? 0,
      shots: (media?.data?.[0]?.thumbnails ?? []).filter((t) => t.state === "Completed" && t.imageUrl).map((t) => t.imageUrl),
    };
    gameCache.set(universeId, details);
    return details;
  }

  // ---- pieces ----

  function tile(game) {
    const meta = el("span", { class: "tile-meta" });
    if (game.rating !== null && game.rating !== undefined) meta.append(html(`<span class="stat">${ICON.thumb}${game.rating}%</span>`));
    if (game.playing !== null && game.playing !== undefined) meta.append(html(`<span class="stat">${ICON.person}${fmt.format(game.playing)}</span>`));
    return el("a", { class: "tile", href: `#game/${game.universeId}`, title: game.name },
      el("span", { class: "tile-art" }, el("img", { alt: "", loading: "lazy", crossorigin: "anonymous", referrerpolicy: "no-referrer", dataset: { universe: game.universeId } })),
      el("span", { class: "tile-name" }, game.name || "…"),
      meta);
  }

  function row(title, games, { seeAll, id } = {}) {
    const track = el("div", { class: "track" }, games.map(tile));
    const scrollBy = (dir) => track.scrollBy({ left: dir * track.clientWidth * 0.9, behavior: "smooth" });
    return el("section", { class: "row", dataset: { row: id ?? "" } },
      el("div", { class: "row-head" },
        el("h2", {}, seeAll ? el("a", { href: seeAll }, title, html('<span class="chev">›</span>')) : title),
        seeAll ? el("a", { class: "see-all", href: seeAll }, "See all") : null),
      el("div", { class: "track-wrap" },
        el("button", { class: "nudge left", type: "button", "aria-label": `Scroll ${title} left`, onclick: () => scrollBy(-1) }, "‹"),
        track,
        el("button", { class: "nudge right", type: "button", "aria-label": `Scroll ${title} right`, onclick: () => scrollBy(1) }, "›")));
  }

  const grid = (games) => el("div", { class: "grid" }, games.map(tile));
  const note = (text) => el("p", { class: "note" }, text);
  const heading = (text, extra) => el("div", { class: "view-head" }, el("h1", {}, text), extra ?? null);
  const backLink = () => el("button", { class: "back", type: "button", onclick: () => (history.length > 1 ? history.back() : (location.hash = "#home")) }, "‹ Back");
  const signInPill = () => el("button", { class: "pill", type: "button", onclick: signIn }, "Sign in to see your friends and favorites");

  // ---- views ----

  async function friendsData() {
    if (!me) return null;
    const j = await api(`https://friends.roblox.com/v1/users/${me.id}/friends`);
    let friends = (j?.data ?? []).map((f) => ({ id: String(f.id), name: f.name ?? "", displayName: f.displayName ?? "" }));
    const missing = friends.filter((f) => !f.name).map((f) => Number(f.id));
    if (missing.length) {
      const names = await api("https://users.roblox.com/v1/users", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ userIds: missing.slice(0, 200), excludeBannedUsers: true }) }).catch(() => null);
      const byId = new Map((names?.data ?? []).map((u) => [String(u.id), u]));
      friends = friends.map((f) => (f.name ? f : { ...f, name: byId.get(f.id)?.name ?? "", displayName: byId.get(f.id)?.displayName ?? "" }));
    }
    const presence = new Map();
    for (let i = 0; i < friends.length; i += 100) {
      const p = await api("https://presence.roblox.com/v1/presence/users", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ userIds: friends.slice(i, i + 100).map((f) => Number(f.id)) }) }).catch(() => null);
      for (const u of p?.userPresences ?? []) presence.set(String(u.userId), u);
    }
    // In game first, then online, then everyone else.
    const rank = (f) => ({ 2: 0, 1: 1, 3: 2 })[presence.get(f.id)?.userPresenceType] ?? 3;
    return friends.map((f) => ({ ...f, presence: presence.get(f.id) })).sort((a, b) => rank(a) - rank(b));
  }

  function friendCard(f) {
    const p = f.presence ?? {};
    const state = ({ 1: "online", 2: "ingame", 3: "studio" })[p.userPresenceType] ?? "offline";
    const label = state === "ingame" ? (p.lastLocation ? `Playing ${p.lastLocation}` : "In a game") : state === "online" ? "Online" : state === "studio" ? "In Studio" : "Offline";
    const canJoin = state === "ingame" && p.placeId;
    return el("div", { class: `friend ${state}` },
      el("span", { class: "avatar" }, el("img", { alt: "", loading: "lazy", crossorigin: "anonymous", referrerpolicy: "no-referrer", dataset: { user: f.id } }), el("span", { class: "dot", title: label })),
      el("span", { class: "friend-name" }, f.displayName || f.name),
      el("span", { class: "friend-status" }, label),
      canJoin ? el("a", { class: "join", href: `${location.pathname}?followUserId=${f.id}` }, "Join") : null);
  }

  const views = {
    async home(seq) {
      const parts = [heading("Home", me ? null : signInPill())];
      main.replaceChildren(...parts, note("Loading games…"));
      const blocks = [];
      if (me) {
        const friends = await friendsData().catch(() => null);
        if (seq !== viewSeq) return;
        if (friends?.length) {
          blocks.push(el("section", { class: "row" },
            el("div", { class: "row-head" }, el("h2", {}, el("a", { href: "#friends" }, `Friends (${friends.length})`, html('<span class="chev">›</span>'))), el("a", { class: "see-all", href: "#friends" }, "See all")),
            el("div", { class: "friends-strip" }, friends.slice(0, 12).map(friendCard))));
        }
      }
      const cont = await continueGames();
      if (seq !== viewSeq) return;
      if (cont.length) blocks.push(row("Continue playing", cont.slice(0, 24), { seeAll: "#recent" }));
      try {
        const sorts = await loadSorts();
        if (seq !== viewSeq) return;
        for (const s of sorts) blocks.push(row(s.title, s.games.slice(0, 24), { seeAll: `#charts/${encodeURIComponent(s.id)}`, id: s.id }));
      } catch (err) {
        blocks.push(note(`Couldn't load games: ${err.message}`));
      }
      main.replaceChildren(...parts, ...blocks);
      fillIcons(main);
      fillHeadshots(main);
    },

    async charts(seq, sortId) {
      main.replaceChildren(heading("Charts"), note("Loading charts…"));
      let sorts;
      try {
        sorts = await loadSorts();
      } catch (err) {
        main.replaceChildren(heading("Charts"), note(`Couldn't load charts: ${err.message}`));
        return;
      }
      if (seq !== viewSeq) return;
      const current = sorts.find((s) => s.id === sortId) ?? sorts[0];
      const tabs = el("div", { class: "tabs", role: "tablist" }, sorts.map((s) =>
        el("a", { role: "tab", href: `#charts/${encodeURIComponent(s.id)}`, class: s === current ? "on" : "", "aria-selected": s === current ? "true" : "false" }, s.title)));
      main.replaceChildren(heading("Charts"), tabs, current ? grid(current.games) : note("No charts right now."));
      fillIcons(main);
    },

    async friends(seq) {
      main.replaceChildren(heading("Friends"), me ? note("Loading friends…") : signInPill());
      if (!me) return;
      try {
        const friends = await friendsData();
        if (seq !== viewSeq) return;
        main.replaceChildren(heading("Friends", el("span", { class: "count" }, String(friends.length))),
          friends.length ? el("div", { class: "friends-grid" }, friends.map(friendCard)) : note("No friends yet."));
        fillHeadshots(main);
      } catch (err) {
        main.replaceChildren(heading("Friends"), note(`Couldn't load friends: ${err.message}`));
      }
    },

    async favorites(seq) {
      main.replaceChildren(heading("Favorites"), me ? note("Loading favorites…") : signInPill());
      if (!me) return;
      try {
        const fav = await api(`https://games.roblox.com/v2/users/${me.id}/favorite/games?limit=50&sortOrder=Desc`);
        const list = (fav?.data ?? []).filter((g) => g?.id && g?.rootPlace?.id);
        const stats = new Map();
        if (list.length) {
          const ids = list.map((g) => g.id).join(",");
          const [info, votes] = await Promise.all([
            api(`https://games.roblox.com/v1/games?universeIds=${ids}`).catch(() => null),
            api(`https://games.roblox.com/v1/games/votes?universeIds=${ids}`).catch(() => null),
          ]);
          for (const g of info?.data ?? []) stats.set(String(g.id), { playing: g.playing });
          for (const v of votes?.data ?? []) stats.set(String(v.id), { ...stats.get(String(v.id)), rating: ratingPercent(v.upVotes, v.downVotes) });
        }
        if (seq !== viewSeq) return;
        const games = list.map((g) => ({ universeId: String(g.id), placeId: String(g.rootPlace.id), name: g.name, playing: stats.get(String(g.id))?.playing ?? null, rating: stats.get(String(g.id))?.rating ?? null }));
        main.replaceChildren(heading("Favorites"), games.length ? grid(games) : note("You haven't favorited any games."));
        fillIcons(main);
      } catch (err) {
        main.replaceChildren(heading("Favorites"), note(`Couldn't load favorites: ${err.message}`));
      }
    },

    async recent(seq) {
      main.replaceChildren(heading("Continue playing"), note("Loading…"));
      const list = await continueGames();
      if (seq !== viewSeq) return;
      const hasLocal = recentGames(localStorage).length > 0;
      const clear = hasLocal ? el("button", { class: "ghost", type: "button", onclick: () => { localStorage.removeItem(RECENT_KEY); route(); } }, "Clear this browser's history") : null;
      const empty = me ? "Games you play show up here." : "Sign in to see the games you've played on Roblox. Games you start here show up too.";
      main.replaceChildren(heading("Continue playing", clear), me ? null : signInPill(), list.length ? grid(list) : note(empty));
      fillIcons(main);
    },

    async game(seq, universeId) {
      if (!/^\d{1,19}$/.test(universeId ?? "")) return views.home(seq);
      main.replaceChildren(note("Loading game…"));
      let g;
      try {
        g = await gameDetails(universeId);
      } catch (err) {
        main.replaceChildren(backLink(), note(`Couldn't load this game: ${err.message}`));
        return;
      }
      if (seq !== viewSeq) return;
      const placeId = String(g.rootPlaceId);
      const play = (gameInstanceId) => {
        rememberGame(localStorage, { universeId, placeId, name: g.name });
      };
      const playHref = playUrl(location.href, { placeId });

      // Media: screenshots (or the icon when there are none).
      const big = el("img", { alt: "", crossorigin: "anonymous", referrerpolicy: "no-referrer" });
      const strip = el("div", { class: "media-strip" });
      const show = (url, btn) => {
        big.src = url;
        for (const b of strip.children) b.classList.toggle("on", b === btn);
      };
      g.shots.forEach((url, i) => {
        const b = el("button", { type: "button", "aria-label": `Screenshot ${i + 1}`, onclick: () => show(url, b) },
          el("img", { alt: "", loading: "lazy", crossorigin: "anonymous", referrerpolicy: "no-referrer", src: url }));
        strip.append(b);
      });
      const media = el("div", { class: "media" }, el("div", { class: "media-main" }, big), g.shots.length > 1 ? strip : null);
      if (g.shots.length) show(g.shots[0], strip.children[0]);
      else {
        big.dataset.universe = universeId;
        big.classList.add("as-icon");
      }

      const votes = g.upVotes + g.downVotes;
      const rating = ratingPercent(g.upVotes, g.downVotes);
      const side = el("div", { class: "game-side" },
        el("h1", {}, g.name),
        el("p", { class: "by" }, "By ",
          el("a", { href: creatorUrl(g.creator), target: "_blank", rel: "noopener" }, g.creator?.name ?? "Unknown"),
          g.creator?.hasVerifiedBadge ? el("span", { class: "verified", title: "Verified creator" }, "✔") : null),
        rating !== null ? html(`<p class="game-rating"><span class="stat">${ICON.thumb}${rating}%</span><span class="votes">${fmt.format(votes)} votes</span></p>`) : null,
        el("a", { class: "play-btn", href: playHref, onclick: () => play() }, html('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>'), "Play"),
        g.price ? el("p", { class: "game-note" }, `Paid access: ${fmt.format(g.price)} Robux`) : null,
        el("a", { class: "game-ext", href: `https://www.roblox.com/games/${placeId}`, target: "_blank", rel: "noopener" }, "Open on roblox.com ↗"));

      const date = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");
      const stats = [
        ["Active", fmt.format(g.playing ?? 0)],
        ["Favorites", fmt.format(g.favoritedCount ?? 0)],
        ["Visits", fmt.format(g.visits ?? 0)],
        ["Server size", String(g.maxPlayers ?? "—")],
        ["Genre", g.genre_l1 || g.genre || "—"],
        ["Created", date(g.created)],
        ["Updated", date(g.updated)],
      ];
      const statList = el("dl", { class: "game-stats" }, stats.flatMap(([k, v]) => [el("div", {}, el("dt", {}, k), el("dd", {}, v))]));

      const desc = el("p", { class: "desc clamp" }, (g.description ?? "").trim() || "No description.");
      const more = el("button", { class: "ghost more", type: "button", onclick: () => {
        const open = desc.classList.toggle("clamp");
        more.textContent = open ? "Show more" : "Show less";
      } }, "Show more");

      const serverList = el("div", { class: "server-list" }, note("Loading servers…"));
      const loadMore = el("button", { class: "ghost", type: "button", hidden: true }, "Load more servers");
      let cursor = "";
      async function loadServers(reset) {
        if (reset) {
          cursor = "";
          serverList.replaceChildren(note("Loading servers…"));
        }
        loadMore.hidden = true;
        try {
          const u = new URL(`https://games.roblox.com/v1/games/${placeId}/servers/Public`);
          u.searchParams.set("sortOrder", "Desc");
          u.searchParams.set("excludeFullGames", "true");
          u.searchParams.set("limit", "25");
          if (cursor) u.searchParams.set("cursor", cursor);
          const j = await api(u.href);
          if (reset) serverList.replaceChildren();
          const rows = (j?.data ?? []).filter((x) => x?.id).map((x) => {
            const pct = x.maxPlayers ? Math.min(100, Math.round((x.playing / x.maxPlayers) * 100)) : 0;
            return el("div", { class: "server" },
              el("div", { class: "server-fill" }, el("span", { class: "server-count" }, `${x.playing ?? 0} / ${x.maxPlayers ?? "?"} players`), el("span", { class: "meter" }, el("span", { style: `width:${pct}%` }))),
              el("span", { class: "server-ping" }, x.ping ? `${Math.round(x.ping)} ms` : ""),
              el("a", { class: "join", href: playUrl(location.href, { placeId, gameInstanceId: x.id }), onclick: () => play(x.id) }, "Join"));
          });
          if (!rows.length && reset) serverList.replaceChildren(note("No open public servers right now. Press Play to start one."));
          serverList.append(...rows);
          cursor = j?.nextPageCursor ?? "";
          loadMore.hidden = !cursor;
        } catch (err) {
          if (reset) serverList.replaceChildren(note(`Couldn't load servers: ${err.message}`));
        }
      }
      loadMore.onclick = () => loadServers(false);

      main.replaceChildren(el("div", { class: "game-page" },
        backLink(),
        el("div", { class: "game-hero" }, media, side),
        statList,
        el("section", { class: "about" }, el("h2", {}, "About"), desc, more),
        el("section", { class: "servers" },
          el("div", { class: "row-head" }, el("h2", {}, "Servers"), el("button", { class: "ghost", type: "button", onclick: () => loadServers(true) }, "Refresh")),
          serverList, loadMore)));
      requestAnimationFrame(() => {
        if (desc.scrollHeight <= desc.clientHeight + 2) more.hidden = true;
      });
      fillIcons(main);
      loadServers(true);
    },

    async search(seq, q) {
      main.replaceChildren(heading(`Results for “${q}”`), note("Searching…"));
      try {
        const u = new URL("https://apis.roblox.com/search-api/omni-search");
        u.searchParams.set("searchQuery", q);
        u.searchParams.set("pageType", "all");
        u.searchParams.set("sessionId", crypto.randomUUID());
        const games = gamesFromSearch(await api(u.href));
        if (seq !== viewSeq) return;
        main.replaceChildren(heading(`Results for “${q}”`), games.length ? grid(games) : note("No games found."));
        fillIcons(main);
      } catch (err) {
        main.replaceChildren(heading("Search"), note(`Search failed: ${err.message}`));
      }
    },

    async settings() {
      const settings = $("[data-role=settings]");
      settings.hidden = false;
      main.replaceChildren(heading("Settings"), settings);
    },
  };

  // ---- routing ----

  function route() {
    const seq = ++viewSeq;
    const [name, arg] = decodeURIComponent(location.hash.slice(1)).split("/");
    const view = name in views ? name : "home";
    for (const a of root.querySelectorAll(".side a[data-view]")) a.classList.toggle("on", a.dataset.view === view);
    if (view !== "settings") $("[data-role=settings-home]").append($("[data-role=settings]"));
    main.scrollTop = 0;
    views[view](seq, arg).catch((err) => main.replaceChildren(note(err.message)));
  }
  addEventListener("hashchange", route);

  // ---- top bar ----

  const search = $("form[role=search]");
  search.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = search.elements.namedItem("q").value.trim();
    if (!q) return;
    const link = parseGameLink(q);
    if (!link) {
      location.hash = `#search/${encodeURIComponent(q)}`;
      return;
    }
    if (link.gameInstanceId) {
      location.href = playUrl(location.href, link);
      return;
    }
    api(`https://apis.roblox.com/universes/v1/places/${link.placeId}/universe`)
      .then((j) => (j?.universeId ? (location.hash = `#game/${j.universeId}`) : (location.href = playUrl(location.href, link))))
      .catch(() => (location.href = playUrl(location.href, link)));
  });

  async function signIn() {
    try {
      me = await onSignIn();
      sortsCache = null;
      continueCache = null;
      renderUser();
      route();
    } catch {}
  }

  function renderUser() {
    const slot = $("[data-role=user]");
    if (!me) {
      slot.replaceChildren(el("button", { class: "primary", type: "button", onclick: signIn }, "Sign in"));
      return;
    }
    const menu = el("div", { class: "menu", hidden: true },
      el("span", { class: "menu-who" }, `@${me.name}`),
      el("a", { href: `https://www.roblox.com/users/${me.id}/profile`, target: "_blank", rel: "noopener" }, "Profile on roblox.com ↗"),
      el("button", { type: "button", onclick: () => { onSignOut(); me = null; continueCache = null; renderUser(); route(); } }, "Sign out"));
    const btn = el("button", { class: "me", type: "button", "aria-haspopup": "true", onclick: () => (menu.hidden = !menu.hidden) },
      el("img", { alt: "", crossorigin: "anonymous", referrerpolicy: "no-referrer", dataset: { user: String(me.id) } }),
      el("span", {}, me.displayName ?? me.name));
    slot.replaceChildren(btn, menu);
    fillHeadshots(slot);
  }

  $("[data-role=menu-toggle]")?.addEventListener("click", () => root.classList.toggle("side-open"));
  root.querySelector(".side")?.addEventListener("click", (e) => {
    if (e.target.closest("a")) root.classList.remove("side-open");
  });

  renderUser();
  route();
}
