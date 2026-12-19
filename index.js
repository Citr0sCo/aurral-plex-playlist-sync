// Plex Playlist Sync: an Aurral plugin.
//
// Aurral writes playlists with the paths it sees inside its container
// (for example /data/Aurral/Artist/Album/01 Track.flac). A Plex server that
// sees the same files under another path (for example D:\Library\Aurral\...)
// cannot match those. This plugin rewrites the paths, writes a Plex copy of
// each playlist as an M3U file in the Library folder, and imports it into Plex.
//
// playlist.changed  -> write the Plex M3U, mark the playlist as pending (fast)
// scheduled (15m)   -> scan the track folders in Plex, then upload pending M3Us
// playlist.removed  -> delete the Plex playlist this plugin made, and its M3U
// sendNow action    -> do both steps for one playlist right away

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const LOG = "[plex-playlist-sync]";
const STATE_FILE = "state.json";
const MAX_ATTEMPTS = 8; // scheduled runs before giving up on a partial match
const MAX_SCAN_DIRS = 30; // above this, scan the whole Plex library instead
const SCAN_WAIT_MS = Number(process.env.PLEX_PLAYLIST_SYNC_SCAN_WAIT_MS ?? 30000);
const PLEX_TIMEOUT_MS = 15000;

// ---------------------------------------------------------------- settings

function config(settings = {}) {
  const text = (v) => (v == null ? "" : String(v).trim());
  const plexPrefix = text(settings.plexPrefix);
  const windows = /^[A-Za-z]:/.test(plexPrefix) || /^\\\\/.test(plexPrefix);
  const sep = windows ? "\\" : "/";
  const aurralPrefix = toPosix(text(settings.aurralPrefix) || "/data").replace(/\/+$/, "");
  // Playlist folder: an absolute container path, or a folder name under the Aurral path prefix.
  const folder = toPosix(text(settings.playlistFolder)).replace(/\/+$/, "");
  const playlistDir = /^(\/|[A-Za-z]:\/)/.test(folder)
    ? folder
    : `${aurralPrefix}/${folder.replace(/^\/+/, "") || "_plex"}`;
  return {
    plexUrl: text(settings.plexUrl).replace(/\/+$/, ""),
    plexToken: text(settings.plexToken),
    sectionId: text(settings.sectionId),
    aurralPrefix,
    plexPrefix: plexPrefix.replace(/[\\/]+$/, ""),
    playlistDir,
    skipFlows: settings.skipFlows === true || settings.skipFlows === "true",
    skipArtwork: settings.skipArtwork === true || settings.skipArtwork === "true",
    windows,
    sep,
  };
}

function requireConfig(c) {
  const missing = [];
  if (!c.plexUrl) missing.push("Plex URL");
  if (!c.plexToken) missing.push("Plex token");
  if (!c.plexPrefix) missing.push("Plex path prefix");
  if (missing.length) throw new Error(`Fill in: ${missing.join(", ")}`);
  if (!/^https?:\/\//i.test(c.plexUrl)) throw new Error("Plex URL must start with http:// or https://");
}

// ------------------------------------------------------------------- paths

function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

/** Rewrites an Aurral path to the path Plex sees, or returns null if it is outside the prefix. */
export function mapPath(p, c) {
  const norm = toPosix(p);
  const pre = c.aurralPrefix;
  if (pre && norm !== pre && !norm.startsWith(pre + "/")) return null;
  const rest = norm.slice(pre.length).split("/").filter(Boolean);
  return [c.plexPrefix, ...rest].join(c.sep);
}

/** Path comparison key: forward slashes, no trailing slash, case-folded for Windows. */
function pathKey(p, c) {
  const k = toPosix(p).replace(/\/+$/, "");
  return c.windows ? k.toLowerCase() : k;
}

function isInside(child, parent, c) {
  const a = pathKey(child, c);
  const b = pathKey(parent, c);
  return a === b || a.startsWith(b + "/");
}

function plexDirname(p, c) {
  const i = p.lastIndexOf(c.sep);
  return i > 0 ? p.slice(0, i) : p;
}

/** A playlist title made safe for a Windows or Linux file name. */
export function safeFileName(title) {
  let name = String(title)
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
  if (!name) name = "Playlist";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) name = `_${name}`;
  return name.slice(0, 150);
}

/** True if a Plex playlist guid ends with the given M3U path (it may be URL-encoded). */
function guidMatches(guid, m3uPath, c) {
  if (!guid) return false;
  let decoded = guid;
  try {
    decoded = decodeURIComponent(guid);
  } catch {}
  const want = pathKey(m3uPath, c).toLowerCase();
  return [guid, decoded].some((g) => pathKey(g, c).toLowerCase().endsWith(want));
}

function sameTitle(a, b) {
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}

// ------------------------------------------------------------------- state

const cache = new Map(); // dataFolder -> state, shared by calls in this process
let saveChain = Promise.resolve();

async function loadState(dataFolder) {
  if (cache.has(dataFolder)) return cache.get(dataFolder);
  let state = { playlists: {}, removals: [] };
  try {
    state = JSON.parse(await readFile(path.join(dataFolder, STATE_FILE), "utf8"));
    state.playlists ??= {};
    state.removals ??= [];
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(LOG, "could not read state, starting fresh:", err.message);
  }
  cache.set(dataFolder, state);
  return state;
}

function saveState(dataFolder, state) {
  const run = async () => {
    await mkdir(dataFolder, { recursive: true });
    const file = path.join(dataFolder, STATE_FILE);
    await writeFile(`${file}.tmp`, JSON.stringify(state, null, 2));
    await rename(`${file}.tmp`, file);
  };
  saveChain = saveChain.then(run, run);
  return saveChain;
}

// -------------------------------------------------------------------- plex

function query(params) {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

async function plex(c, method, route, { timeout = PLEX_TIMEOUT_MS, allow404 = false, body, contentType } = {}) {
  let res;
  try {
    res = await fetch(c.plexUrl + route, {
      method,
      headers: {
        "X-Plex-Token": c.plexToken,
        "X-Plex-Client-Identifier": "aurral-plex-playlist-sync",
        "X-Plex-Product": "Aurral Plex Playlist Sync",
        Accept: "application/json",
        ...(contentType ? { "Content-Type": contentType } : {}),
      },
      body,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new Error(`Could not reach Plex at ${c.plexUrl}: ${err.cause?.message ?? err.message}`);
  }
  const where = route.split("?")[0]; // never log the query: it holds paths, and could hold a token
  if (res.status === 401) throw new Error("Plex refused the token (HTTP 401)");
  if (res.status === 404 && allow404) return null;
  if (!res.ok) {
    const err = new Error(`Plex ${method} ${where} failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function listAudioPlaylists(c) {
  const data = await plex(c, "GET", `/playlists?${query({ playlistType: "audio" })}`);
  return (data?.MediaContainer?.Metadata ?? []).map((p) => ({
    ratingKey: String(p.ratingKey),
    title: p.title,
    guid: p.guid ?? "",
    leafCount: Number(p.leafCount ?? 0),
    smart: p.smart === true || p.smart === 1 || p.smart === "1",
  }));
}

async function deletePlexPlaylist(c, ratingKey) {
  await plex(c, "DELETE", `/playlists/${encodeURIComponent(ratingKey)}`, { allow404: true });
}

/** Finds the Plex music library to use for the playlists. */
async function resolveSection(c) {
  const data = await plex(c, "GET", "/library/sections");
  const sections = (data?.MediaContainer?.Directory ?? []).map((d) => ({
    key: String(d.key),
    title: d.title,
    type: d.type,
    locations: (d.Location ?? []).map((l) => l.path),
  }));
  const target = mapPath(c.playlistDir, c);
  if (!target) {
    throw new Error(`The playlist folder ${c.playlistDir} is not under the Aurral path prefix ${c.aurralPrefix}`);
  }
  // A music library that holds the playlist folder, or failing that one with a folder under the Plex path prefix.
  const covers = (s) => s.locations.some((loc) => isInside(target, loc, c));
  const related = (s) => covers(s) || s.locations.some((loc) => isInside(loc, c.plexPrefix, c));
  let section;
  if (c.sectionId) {
    section = sections.find((s) => s.key === c.sectionId);
    if (!section) throw new Error(`Plex has no library with ID ${c.sectionId}`);
    if (section.type !== "artist") throw new Error(`Plex library "${section.title}" is not a music library`);
  } else {
    section =
      sections.find((s) => s.type === "artist" && covers(s)) ??
      sections.find((s) => s.type === "artist" && related(s));
    if (!section) {
      const music = sections.filter((s) => s.type === "artist");
      throw new Error(
        `No Plex music library has a folder containing ${target} or inside ${c.plexPrefix}. ` +
          (music.length
            ? `Music libraries: ${music.map((s) => `"${s.title}" (${s.locations.join(", ")})`).join("; ")}. `
            : "") +
          "Add that folder to a Plex music library, or check the path prefixes.",
      );
    }
  }
  return { section, target, covered: related(section), sections };
}

// --------------------------------------------------------------- playlists

// Plex reads the M3U from another machine (often over SMB or NFS), so the folder and
// files must be readable by everyone, whatever umask the Aurral container runs with.
const DIR_MODE = 0o775;
const FILE_MODE = 0o664;
let chmodWarned = false;

async function makeReadable(target, mode) {
  try {
    await chmod(target, mode);
  } catch (err) {
    if (!chmodWarned) console.warn(LOG, `could not set permissions on ${target}: ${err.message}`);
    chmodWarned = true;
  }
}

/** Writes the Plex M3U for one playlist and records it as pending. */
async function writePlaylist({ playlist, title, settings, libraryFolder, dataFolder }) {
  const c = config(settings);
  requireConfig(c);
  if (!playlist || playlist.id == null) throw new Error("No playlist in the event");
  if (c.skipFlows && playlist.kind === "flow") return { skipped: true };

  const state = await loadState(dataFolder);
  const displayTitle = String(title ?? playlist.title ?? playlist.name ?? `Playlist ${playlist.id}`).trim();
  const fileBase = safeFileName(displayTitle);
  const outDir = c.playlistDir;
  const m3uPath = path.posix.join(outDir, `${fileBase}.m3u`);
  const plexM3uPath = mapPath(m3uPath, c);
  if (!plexM3uPath) {
    throw new Error(`The playlist folder ${outDir} is not under the Aurral path prefix ${c.aurralPrefix}`);
  }

  const eol = c.windows ? "\r\n" : "\n";
  const lines = ["#EXTM3U", `#PLAYLIST:${displayTitle}`];
  const dirs = new Set();
  let included = 0;
  let missing = 0;
  let unmapped = 0;
  let unmappedExample = null;
  for (const track of playlist.tracks ?? []) {
    if (!track?.path) {
      missing++;
      continue;
    }
    const local = path.isAbsolute(track.path) ? track.path : path.join(libraryFolder, track.path);
    if (!existsSync(local)) {
      missing++; // flow tracks come and go; leave out what is not on disk now
      continue;
    }
    const mapped = mapPath(local, c);
    if (!mapped) {
      unmapped++; // Plex cannot see this file, so it cannot be in a Plex playlist
      unmappedExample ??= local;
      continue;
    }
    const secs = track.durationMs ? Math.round(track.durationMs / 1000) : -1;
    const label = [track.artist, track.title].filter(Boolean).join(" - ") || path.basename(local);
    lines.push(`#EXTINF:${secs},${label.replace(/[\r\n]+/g, " ")}`, mapped);
    dirs.add(plexDirname(mapped, c));
    included++;
  }

  await mkdir(outDir, { recursive: true });
  await makeReadable(outDir, DIR_MODE);
  await writeFile(`${m3uPath}.tmp`, lines.join(eol) + eol, "utf8");
  await makeReadable(`${m3uPath}.tmp`, FILE_MODE);
  await rename(`${m3uPath}.tmp`, m3uPath);

  // Aurral keeps each playlist's cover next to its own M3U, with the same name: <name>.webp, .jpg or .png.
  const artworkBase = playlist.file
    ? toPosix(playlist.file).replace(/\.m3u8?$/i, "")
    : defaultArtworkBase(libraryFolder, displayTitle);

  const id = String(playlist.id);
  const prev = state.playlists[id];
  if (prev && prev.m3uPath !== m3uPath) {
    // Renamed or moved: Plex ties an imported playlist to its file, so the old one goes.
    await rm(prev.m3uPath, { force: true });
    if (prev.ratingKey) state.removals.push({ ratingKey: prev.ratingKey, title: prev.plexTitle });
  }
  state.playlists[id] = {
    id,
    kind: playlist.kind ?? "playlist",
    title: displayTitle,
    plexTitle: fileBase,
    fileBase,
    m3uPath,
    plexM3uPath,
    dirs: [...dirs],
    expected: included,
    missing,
    unmapped,
    unmappedExample,
    artworkBase,
    artworkSig: prev && prev.m3uPath === m3uPath ? prev.artworkSig ?? null : null,
    ratingKey: prev && prev.m3uPath === m3uPath ? prev.ratingKey ?? null : null,
    pending: true,
    attempts: 0,
    rev: (prev?.rev ?? 0) + 1,
    lastError: null,
    changedAt: new Date().toISOString(),
    syncedAt: prev?.syncedAt ?? null,
  };
  await saveState(dataFolder, state);

  if (unmapped) {
    console.warn(
      LOG,
      `"${displayTitle}": left out ${unmapped} of ${(playlist.tracks ?? []).length} tracks because they are ` +
        `outside ${c.aurralPrefix}, where Plex cannot see them (for example ${unmappedExample})`,
    );
  }
  if (!(playlist.tracks ?? []).length) {
    console.log(LOG, `"${displayTitle}" has no tracks on disk yet; a flow fills up as its tracks download`);
  }
  console.log(
    LOG,
    `wrote "${displayTitle}" (${included} tracks${missing ? `, ${missing} not on disk` : ""}) -> ${plexM3uPath}`,
  );
  return { entry: state.playlists[id] };
}

async function removePlaylist({ playlist, title, settings, dataFolder }) {
  const c = config(settings);
  const state = await loadState(dataFolder);
  const name = playlist?.title ?? title ?? playlist?.name;
  const ids = Object.keys(state.playlists).filter(
    (id) =>
      (playlist?.id != null && id === String(playlist.id)) ||
      sameTitle(state.playlists[id].title, name) ||
      sameTitle(state.playlists[id].plexTitle, name),
  );
  if (!ids.length) {
    console.log(LOG, `"${name}" was removed, but this plugin never sent it to Plex`);
    return;
  }
  for (const id of ids) {
    const entry = state.playlists[id];
    await rm(entry.m3uPath, { force: true });
    if (entry.ratingKey) state.removals.push({ ratingKey: entry.ratingKey, title: entry.plexTitle });
    delete state.playlists[id];
    console.log(LOG, `removed "${entry.title}"`);
  }
  await saveState(dataFolder, state);
  // Try the Plex delete now; anything left over is retried on the next scheduled run.
  if (c.plexUrl && c.plexToken) {
    try {
      await processRemovals(c, state, 5000);
      await saveState(dataFolder, state);
    } catch (err) {
      console.warn(LOG, "Plex delete will be retried:", err.message);
    }
  }
}

async function processRemovals(c, state, timeout) {
  while (state.removals.length) {
    const r = state.removals[0];
    await plex(c, "DELETE", `/playlists/${encodeURIComponent(r.ratingKey)}`, { allow404: true, timeout });
    console.log(LOG, `deleted Plex playlist "${r.title}"`);
    state.removals.shift();
  }
}

async function requestScans(c, sectionKey, entries) {
  const dirs = [...new Set(entries.flatMap((e) => e.dirs))];
  if (!dirs.length) return;
  const base = `/library/sections/${encodeURIComponent(sectionKey)}/refresh`;
  if (dirs.length > MAX_SCAN_DIRS) {
    await plex(c, "GET", base);
    return;
  }
  for (const dir of dirs) await plex(c, "GET", `${base}?${query({ path: dir })}`);
}

/** Uploads one M3U, replaces the playlist this plugin made before, and checks how many tracks matched. */
async function uploadOne(c, sectionKey, entry) {
  if (entry.expected === 0) {
    // Plex cannot hold an empty playlist. A flow is empty while it refreshes, so keep last
    // round's Plex playlist (and its ID and pins) until new tracks arrive. An emptied static
    // playlist is removed from Plex.
    if (entry.ratingKey && entry.kind !== "flow") {
      await deletePlexPlaylist(c, entry.ratingKey);
      entry.ratingKey = null;
    }
    return { done: true, matched: 0, empty: true };
  }
  const before = new Set((await listAudioPlaylists(c)).map((p) => p.ratingKey));
  try {
    await plex(c, "POST", `/playlists/upload?${query({ sectionID: sectionKey, path: entry.plexM3uPath })}`, {
      timeout: 60000,
    });
  } catch (err) {
    if (err.status !== 500) throw err;
    throw new Error(
      "Plex could not import the playlist (HTTP 500). That usually means none of its tracks are in Plex yet; will try again",
    );
  }
  const all = (await listAudioPlaylists(c)).filter((p) => !p.smart);
  // Plex gives a playlist imported from a file a guid that ends with the file's path,
  // and does not reliably name it after the file. Match on the guid first.
  const fromOurFile = all.filter((p) => guidMatches(p.guid, entry.plexM3uPath, c));
  const fresh = all.filter((p) => !before.has(p.ratingKey));
  const titled = (p) => sameTitle(p.title, entry.plexTitle) || sameTitle(p.title, entry.title);
  // Only ever adopt a playlist made from our file, one this upload just made, or one this
  // plugin made before; never a hand-made playlist that happens to share the name.
  const mine =
    fromOurFile.find((p) => !before.has(p.ratingKey)) ??
    fromOurFile.find((p) => p.ratingKey === entry.ratingKey) ??
    fromOurFile[0] ??
    fresh.find(titled) ??
    (fresh.length === 1 ? fresh[0] : undefined) ??
    all.find((p) => p.ratingKey === entry.ratingKey);
  if (!mine) {
    throw new Error(
      `Plex made no playlist from ${entry.plexM3uPath}. Check that Plex can open that file ` +
        `and has these tracks in its library (Plex lists ${all.length} audio playlists)`,
    );
  }
  // Remove copies this plugin left behind: earlier imports of the same file, and the previous playlist.
  const stale = new Set(fromOurFile.map((p) => p.ratingKey));
  if (entry.ratingKey && all.some((p) => p.ratingKey === entry.ratingKey)) stale.add(entry.ratingKey);
  stale.delete(mine.ratingKey);
  for (const key of stale) await deletePlexPlaylist(c, key);
  if (stale.size) console.log(LOG, `"${entry.title}": removed ${stale.size} older copy(ies) in Plex`);

  if (mine.title !== entry.title) {
    await plex(c, "PUT", `/playlists/${encodeURIComponent(mine.ratingKey)}?${query({ title: entry.title })}`);
  }
  entry.ratingKey = mine.ratingKey;
  return { done: mine.leafCount >= entry.expected, matched: mine.leafCount };
}

/** Where Aurral keeps a playlist's cover when the event did not say: <Library folder>/_playlists/<M3U name>. */
function defaultArtworkBase(libraryFolder, title) {
  return libraryFolder && title ? path.posix.join(toPosix(libraryFolder), "_playlists", String(title)) : null;
}

/** Playlists synced before 1.2.0 have no artwork path stored; derive it from the Library folder. */
function ensureArtworkBase(entry, libraryFolder) {
  entry.artworkBase ??= defaultArtworkBase(libraryFolder, entry.title);
}

const ARTWORK_TYPES = { ".webp": "image/webp", ".jpg": "image/jpeg", ".png": "image/png" };

/** Uploads Aurral's cover for a playlist as its Plex poster, when it is new or has changed. */
async function syncArtwork(c, entry) {
  if (c.skipArtwork || !entry.ratingKey || !entry.artworkBase) return false;
  if (existsSync(`${entry.artworkBase}.no-artwork`)) return false; // removed in Aurral
  let file = null;
  let info = null;
  for (const ext of Object.keys(ARTWORK_TYPES)) {
    try {
      info = await stat(`${entry.artworkBase}${ext}`);
      file = `${entry.artworkBase}${ext}`;
      break;
    } catch {}
  }
  if (!file) return false;
  const sig = `${entry.ratingKey}|${path.posix.basename(file)}|${info.size}|${Math.round(info.mtimeMs)}`;
  if (sig === entry.artworkSig) return false;
  const body = await readFile(file);
  await plex(c, "POST", `/library/metadata/${encodeURIComponent(entry.ratingKey)}/posters`, {
    body,
    contentType: ARTWORK_TYPES[path.posix.extname(file)],
    timeout: 60000,
  });
  entry.artworkSig = sig;
  console.log(LOG, `"${entry.title}": uploaded artwork ${path.posix.basename(file)}`);
  return true;
}

/** Checks every synced playlist for new or changed artwork; Aurral may draw a cover after the tracks land. */
async function syncAllArtwork({ settings, dataFolder, libraryFolder }) {
  const c = config(settings);
  if (c.skipArtwork) return;
  requireConfig(c);
  const state = await loadState(dataFolder);
  let changed = false;
  for (const entry of Object.values(state.playlists)) {
    if (entry.pending || !entry.ratingKey) continue;
    ensureArtworkBase(entry, libraryFolder);
    try {
      changed = (await syncArtwork(c, entry)) || changed;
    } catch (err) {
      console.warn(LOG, `"${entry.title}": artwork not uploaded: ${err.message}`);
      if (/Could not reach Plex|HTTP 401/.test(err.message)) break;
    }
  }
  if (changed) await saveState(dataFolder, state);
}

/** Sends pending playlists to Plex. With onlyId, sends that one whether pending or not. */
async function syncPending({ settings, dataFolder, libraryFolder }, { onlyId = null } = {}) {
  const c = config(settings);
  requireConfig(c);
  const state = await loadState(dataFolder);

  await processRemovals(c, state);
  await saveState(dataFolder, state);

  const entries = Object.values(state.playlists).filter((e) => (onlyId ? e.id === String(onlyId) : e.pending));
  if (!entries.length) return [];

  const { section } = await resolveSection(c);
  await requestScans(c, section.key, entries);
  if (entries.some((e) => e.expected > 0)) await new Promise((r) => setTimeout(r, SCAN_WAIT_MS));

  const results = [];
  for (const entry of entries) {
    const rev = entry.rev;
    try {
      const { done, matched, empty } = await uploadOne(c, section.key, entry);
      entry.attempts += 1;
      try {
        ensureArtworkBase(entry, libraryFolder);
        await syncArtwork(c, entry);
      } catch (err) {
        console.warn(LOG, `"${entry.title}": artwork not uploaded: ${err.message}`);
      }
      // The playlist may have changed or been removed while Plex was scanning.
      const current = state.playlists[entry.id];
      if (!current) {
        if (entry.ratingKey) state.removals.push({ ratingKey: entry.ratingKey, title: entry.plexTitle });
      } else if (current !== entry && current.m3uPath === entry.m3uPath) {
        current.ratingKey = entry.ratingKey;
        current.artworkSig = entry.artworkSig;
      } else if (current !== entry && entry.ratingKey && entry.ratingKey !== current.ratingKey) {
        state.removals.push({ ratingKey: entry.ratingKey, title: entry.plexTitle }); // renamed meanwhile
      }
      const changedMeanwhile = current?.rev !== rev;
      if (done || entry.attempts >= MAX_ATTEMPTS) {
        if (!changedMeanwhile) entry.pending = false;
        entry.lastError = done
          ? null
          : `Plex matched ${matched} of ${entry.expected} tracks after ${entry.attempts} tries; gave up`;
        entry.syncedAt = new Date().toISOString();
      } else {
        entry.lastError = `Plex matched ${matched} of ${entry.expected} tracks; will try again`;
      }
      if (empty) {
        console.log(LOG, `"${entry.title}": no tracks yet, nothing to send` + (entry.ratingKey ? "; kept the Plex playlist from last time" : ""));
      } else {
        console.log(LOG, `"${entry.title}": Plex has ${matched} of ${entry.expected} tracks`);
      }
      results.push({ entry, matched, empty });
    } catch (err) {
      entry.attempts += 1;
      entry.lastError = err.message;
      if (entry.attempts >= MAX_ATTEMPTS) entry.pending = false;
      console.warn(LOG, `"${entry.title}": ${err.message}`);
      results.push({ entry, error: err.message });
    }
    await saveState(dataFolder, state);
  }
  return results;
}

// ------------------------------------------------------------------ export

export default {
  async test({ settings, libraryFolder }) {
    const c = config(settings);
    requireConfig(c);
    const root = await plex(c, "GET", "/");
    const server = root?.MediaContainer?.friendlyName ?? "Plex";
    const { section, target, covered } = await resolveSection(c);
    if (!covered) {
      throw new Error(
        `Plex library "${section.title}" has no folder inside ${c.plexPrefix} ` +
          `(its folders: ${section.locations.join(", ") || "none"})`,
      );
    }
    await mkdir(c.playlistDir, { recursive: true });
    await makeReadable(c.playlistDir, DIR_MODE);
    const parts = [
      `Connected to ${server}, music library "${section.title}" (ID ${section.key}).`,
      `Playlists go to ${c.playlistDir}, which Plex sees as ${target}.`,
    ];
    if (libraryFolder && !mapPath(libraryFolder, c)) {
      parts.push(
        `Note: Aurral's Library folder ${libraryFolder} is outside ${c.aurralPrefix}, so Plex cannot see tracks ` +
          "stored there and they will be left out of the playlists.",
      );
    }
    return { message: parts.join(" ") };
  },

  async scheduled(input) {
    // Plex being down for a while must not count against the plugin, so errors are logged, not thrown.
    try {
      await syncPending(input);
      await syncAllArtwork(input);
    } catch (err) {
      console.warn(LOG, "sync skipped:", err.message);
    }
  },

  actions: {
    async sendNow(input) {
      const written = await writePlaylist(input);
      if (written.skipped) return { message: "Flows are turned off in the plugin settings" };
      const [result] = await syncPending(input, { onlyId: input.playlist.id });
      if (!result) return { message: "Nothing to send" };
      const { entry, matched, empty } = result;
      const outside = entry.unmapped
        ? `${entry.unmapped} track(s) are outside ${config(input.settings).aurralPrefix}, where Plex cannot see them ` +
          `(for example ${entry.unmappedExample})`
        : "";
      if (entry.expected === 0 && entry.unmapped) throw new Error(`Nothing sent: ${outside}`);
      if (result.error) throw new Error(outside ? `${result.error}. Also, ${outside}` : result.error);
      if (empty) {
        return {
          message:
            `"${entry.title}" has no tracks on disk yet, so there is nothing to send. ` +
            (entry.kind === "flow"
              ? "A flow fills up as its tracks download; it is sent automatically once they arrive."
              : "It is sent automatically once it has tracks."),
        };
      }
      const extra =
        (entry.missing ? `, ${entry.missing} not on disk` : "") + (entry.unmapped ? `, ${entry.unmapped} left out` : "");
      const sent =
        matched >= entry.expected
          ? `Sent "${entry.title}" to Plex (${matched} tracks${extra})`
          : `Sent "${entry.title}"; Plex matched ${matched} of ${entry.expected} tracks so far and will be retried`;
      return { message: outside ? `${sent}. ${outside}` : sent };
    },
  },

  events: {
    async "playlist.changed"(input) {
      try {
        await writePlaylist(input);
      } catch (err) {
        console.warn(LOG, "could not write playlist:", err.message);
      }
    },
    async "playlist.removed"(input) {
      try {
        await removePlaylist(input);
      } catch (err) {
        console.warn(LOG, "could not remove playlist:", err.message);
      }
    },
  },
};
