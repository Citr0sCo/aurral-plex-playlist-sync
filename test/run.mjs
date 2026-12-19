// End-to-end test against a fake Plex server. Run with: node test/run.mjs
// Not used by Aurral; it only loads manifest.json and index.js.

process.env.PLEX_PLAYLIST_SYNC_SCAN_WAIT_MS = "0";

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const plugin = (await import("../index.js")).default;
const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));

// ---- fake storage: root is /music in Aurral and D:\Library\Music in Plex; <root>/Aurral is the Library folder.
// <outside> stands for /data, which Plex cannot see.
const root = mkdtempSync(path.join(os.tmpdir(), "plex-sync-"));
const posixRoot = root.replace(/\\/g, "/");
const libraryFolder = path.join(root, "Aurral");
const outside = mkdtempSync(path.join(os.tmpdir(), "plex-sync-data-"));
function track(rel, title, artist) {
  const file = path.join(libraryFolder, ...rel.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  return { path: file, title, artist, durationMs: 200500 };
}
const t1 = track("Kult/Spokojnie/01 Arahja.flac", "Arahja", "Kult");
const t2 = track("Żółć/Łąka/02 Źdźbło.flac", "Źdźbło", "Żółć");
const t3 = track("Kult/Spokojnie/03 Do Ani.flac", "Do Ani", "Kult");
const gone = { path: path.join(libraryFolder, "Flow", "gone.flac"), title: "Gone", artist: "Nobody" };

// ---- fake Plex
const plex = { mode: "inplace", naming: "file", playlists: new Map(), nextKey: 100, scans: [], uploads: [], token: "secret" };
const fromPlex = (p) => path.join(root, ...p.replace(/^D:\\Library\\Music\\?/i, "").split("\\"));
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, body) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(body ? JSON.stringify(body) : "");
  };
  if (req.headers["x-plex-token"] !== plex.token) return send(401);
  if (req.method === "GET" && url.pathname === "/") return send(200, { MediaContainer: { friendlyName: "Test PMS" } });
  if (req.method === "GET" && url.pathname === "/library/sections")
    return send(200, {
      MediaContainer: {
        Directory: [
          { key: "1", type: "movie", title: "Movies", Location: [{ path: "D:\\Movies" }] },
          { key: "3", type: "artist", title: "Music", Location: [{ path: "d:\\library\\Music\\" }] },
          { key: "4", type: "artist", title: "Old", Location: [{ path: "/music" }] },
        ],
      },
    });
  const refresh = url.pathname.match(/^\/library\/sections\/(\w+)\/refresh$/);
  if (req.method === "GET" && refresh) {
    plex.scans.push(url.searchParams.get("path") ?? "(all)");
    return send(200);
  }
  if (req.method === "GET" && url.pathname === "/playlists")
    return send(200, {
      MediaContainer: {
        Metadata: [...plex.playlists.values()].map((p) => ({
          ratingKey: p.key,
          guid: p.guid,
          title: p.title,
          leafCount: p.items,
          smart: p.smart ? 1 : 0,
        })),
      },
    });
  if (req.method === "POST" && url.pathname === "/playlists/upload") {
    const m3u = url.searchParams.get("path");
    plex.uploads.push({ sectionID: url.searchParams.get("sectionID"), path: m3u });
    const text = readFileSync(fromPlex(m3u), "utf8");
    const items = text.split(/\r?\n/).filter((l) => l && !l.startsWith("#")).filter((l) => existsSync(fromPlex(l))).length;
    // Real Plex: guid ends with the file path; the title is not always the file name.
    const guid = `com.plexapp.agents.none://${m3u}`;
    const title = plex.naming === "file" ? path.win32.basename(m3u, ".m3u") : "Imported playlist";
    const existing = [...plex.playlists.values()].find((p) => p.guid === guid);
    if (plex.mode === "inplace" && existing) existing.items = items;
    else plex.playlists.set(String(plex.nextKey), { key: String(plex.nextKey++), guid, title, items });
    return send(200);
  }
  const del = url.pathname.match(/^\/playlists\/(\w+)$/);
  if (req.method === "PUT" && del && plex.playlists.has(del[1])) {
    plex.playlists.get(del[1]).title = url.searchParams.get("title");
    return send(200);
  }
  if (req.method === "DELETE" && del) return send(plex.playlists.delete(del[1]) ? 200 : 404);
  send(404);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const settings = {
  plexUrl: `http://127.0.0.1:${server.address().port}/`,
  plexToken: "secret",
  aurralPrefix: posixRoot,
  plexPrefix: "D:\\Library\\Music",
};
let n = 0;
const dataFolder = () => path.join(root, "plugin-data", String(n++));

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log("ok -", name);
}
const titles = () => [...plex.playlists.values()].map((p) => `${p.title}:${p.items}`).sort();

// ---- tests
await check("manifest lists every handler index.js exports", () => {
  assert.equal(manifest.id, "plex-playlist-sync");
  assert.equal(manifest.test, typeof plugin.test === "function");
  assert.ok(manifest.schedule && typeof plugin.scheduled === "function");
  for (const e of manifest.events) assert.equal(typeof plugin.events[e], "function", e);
  for (const a of manifest.actions) assert.equal(typeof plugin.actions[a.id], "function", a.id);
});

await check("test finds the music library by folder", async () => {
  const { message } = await plugin.test({ settings, libraryFolder });
  assert.match(message, /Test PMS, music library "Music" \(ID 3\)/);
  assert.match(message, /Plex sees as D:\\Library\\Music\\_plex\./);
  assert.doesNotMatch(message, /Note/);
});

await check("playlists go under the Aurral prefix even when the Library folder is elsewhere", async () => {
  const { message } = await plugin.test({ settings, libraryFolder: "/data" });
  assert.match(message, /Note: Aurral's Library folder \/data is outside/);
  const abs = await plugin.test({ settings: { ...settings, playlistFolder: `${posixRoot}/Lists/Plex` }, libraryFolder });
  assert.match(abs.message, /D:\\Library\\Music\\Lists\\Plex\./);
  await assert.rejects(plugin.test({ settings: { ...settings, playlistFolder: "/data/_plex" }, libraryFolder }), /not under/);
});

await check("test rejects a bad token, a wrong prefix and a non-music library", async () => {
  await assert.rejects(plugin.test({ settings: { ...settings, plexToken: "nope" }, libraryFolder }), /401/);
  await assert.rejects(plugin.test({ settings: { ...settings, plexPrefix: "E:\\Other" }, libraryFolder }), /No Plex music library/);
  await assert.rejects(plugin.test({ settings: { ...settings, sectionId: "1" }, libraryFolder }), /not a music library/);
  await assert.rejects(plugin.test({ settings: { ...settings, plexToken: "" }, libraryFolder }), /Plex token/);
});

for (const [mode, naming] of [["inplace", "file"], ["duplicate", "file"], ["inplace", "generic"], ["duplicate", "generic"]]) {
  await check(`full lifecycle: re-upload ${mode}, Plex names imports after the ${naming === "file" ? "file" : "M3U generically"}`, async () => {
    plex.mode = mode;
    plex.naming = naming;
    plex.playlists.clear();
    plex.playlists.set("7", { key: "7", title: "Wieczór", items: 1, manual: true }); // hand-made, same name
    const df = dataFolder();
    const base = { settings, libraryFolder, dataFolder: df };
    const playlist = { id: 42, name: "Wieczór", kind: "flow", file: null, tracks: [t1, t2, gone] };

    await plugin.events["playlist.changed"]({ ...base, event: "playlist.changed", playlist, title: "Wieczór" });
    const m3uFile = path.join(root, "_plex", "Wieczór.m3u");
    const m3u = readFileSync(m3uFile, "utf8");
    assert.ok(m3u.startsWith("#EXTM3U\r\n"), "CRLF and header");
    assert.ok(m3u.includes("\r\nD:\\Library\\Music\\Aurral\\Kult\\Spokojnie\\01 Arahja.flac\r\n"));
    assert.ok(m3u.includes("\r\nD:\\Library\\Music\\Aurral\\Żółć\\Łąka\\02 Źdźbło.flac\r\n"), "UTF-8 path");
    assert.ok(m3u.includes("#EXTINF:201,Kult - Arahja"));
    assert.ok(!m3u.includes("gone.flac"), "missing flow track left out");
    assert.equal(plex.playlists.size, 1, "nothing uploaded during the event");

    plex.scans = [];
    await plugin.scheduled(base);
    assert.deepEqual(plex.scans.sort(), ["D:\\Library\\Music\\Aurral\\Kult\\Spokojnie", "D:\\Library\\Music\\Aurral\\Żółć\\Łąka"]);
    assert.equal(plex.uploads.at(-1).path, "D:\\Library\\Music\\_plex\\Wieczór.m3u");
    assert.equal(plex.uploads.at(-1).sectionID, "3");
    assert.deepEqual(titles(), ["Wieczór:1", "Wieczór:2"]);
    const state = () => JSON.parse(readFileSync(path.join(df, "state.json"), "utf8")).playlists["42"];
    assert.equal(state().pending, false);
    assert.equal(state().missing, 1);

    // Nothing pending: a second run uploads nothing.
    const uploads = plex.uploads.length;
    await plugin.scheduled(base);
    assert.equal(plex.uploads.length, uploads);

    // Playlist grows: still one plugin-made copy, hand-made one untouched.
    playlist.tracks = [t1, t2, t3];
    await plugin.events["playlist.changed"]({ ...base, event: "playlist.changed", playlist, title: "Wieczór" });
    await plugin.scheduled(base);
    assert.deepEqual(titles(), ["Wieczór:1", "Wieczór:3"]);

    // Rename: the old Plex playlist and M3U go.
    await plugin.events["playlist.changed"]({ ...base, event: "playlist.changed", playlist, title: "Noc: <best>?" });
    assert.ok(!existsSync(m3uFile));
    assert.ok(existsSync(path.join(root, "_plex", "Noc_ _best__.m3u")), "unsafe characters replaced");
    await plugin.scheduled(base);
    assert.deepEqual(titles(), ["Noc: <best>?:3", "Wieczór:1"]);

    // Removed: deleted from Plex straight away, hand-made one survives.
    await plugin.events["playlist.removed"]({ ...base, event: "playlist.removed", playlist: { title: "Noc: <best>?" } });
    assert.deepEqual(titles(), ["Wieczór:1"]);
    assert.ok(!existsSync(path.join(root, "_plex", "Noc_ _best__.m3u")));
  });
}

await check("copies left by an older version are cleaned up and the playlist gets its real title", async () => {
  plex.mode = "duplicate";
  plex.naming = "generic";
  plex.playlists.clear();
  const df = dataFolder();
  const base = { settings, libraryFolder, dataFolder: df };
  const guid = "com.plexapp.agents.none://D:\\Library\\Music\\_plex\\Discover Weekly.m3u";
  plex.playlists.set("50", { key: "50", guid, title: "Imported playlist", items: 2 });
  plex.playlists.set("51", { key: "51", guid, title: "Imported playlist", items: 2 });
  plex.playlists.set("52", { key: "52", guid: "", title: "Imported playlist", items: 4, manual: true });
  const playlist = { id: 77, name: "Discover Weekly", kind: "flow", tracks: [t1, t2] };
  await plugin.events["playlist.changed"]({ ...base, playlist, title: "Discover Weekly" });
  await plugin.scheduled(base);
  assert.deepEqual(titles(), ["Discover Weekly:2", "Imported playlist:4"]);
});

await check("tracks Plex has not indexed yet are retried on the next run", async () => {
  plex.mode = "inplace";
  plex.naming = "file";
  plex.playlists.clear();
  const df = dataFolder();
  const base = { settings, libraryFolder, dataFolder: df };
  const late = track("Late/Album/01 Late.flac", "Late", "Late");
  const lateFile = late.path;
  const playlist = { id: 5, name: "Late", kind: "playlist", tracks: [t1, late] };
  await plugin.events["playlist.changed"]({ ...base, playlist, title: "Late" });
  // Pretend Plex has not indexed the late track: hide it from the fake Plex only.
  rmSync(lateFile);
  // The M3U was written while it existed, so the plugin expects 2 tracks.
  await plugin.scheduled(base);
  let s = JSON.parse(readFileSync(path.join(df, "state.json"), "utf8")).playlists["5"];
  assert.equal(s.pending, true);
  assert.match(s.lastError, /matched 1 of 2/);
  writeFileSync(lateFile, "x");
  await plugin.scheduled(base);
  s = JSON.parse(readFileSync(path.join(df, "state.json"), "utf8")).playlists["5"];
  assert.equal(s.pending, false);
  assert.deepEqual(titles(), ["Late:2"]);
});

await check("Send to Plex now action and the skip-flows setting", async () => {
  plex.playlists.clear();
  const base = { settings, libraryFolder, dataFolder: dataFolder(), user: { id: 1, username: "a", role: "admin" } };
  const { message } = await plugin.actions.sendNow({ ...base, playlist: { id: 9, name: "Rano", kind: "playlist", tracks: [t1, t3] } });
  assert.match(message, /Sent "Rano" to Plex \(2 tracks\)/);
  assert.deepEqual(titles(), ["Rano:2"]);
  const skipped = await plugin.actions.sendNow({
    ...base,
    settings: { ...settings, skipFlows: true },
    playlist: { id: 10, name: "Flow", kind: "flow", tracks: [t1] },
  });
  assert.match(skipped.message, /Flows are turned off/);
});

await check("tracks stored where Plex cannot see them are left out and reported", async () => {
  plex.playlists.clear();
  const base = { settings, libraryFolder: outside, dataFolder: dataFolder() };
  const hidden = path.join(outside, "Flow", "01 Hidden.flac");
  mkdirSync(path.dirname(hidden), { recursive: true });
  writeFileSync(hidden, "x");
  const onlyHidden = { id: 30, name: "Hidden", kind: "flow", tracks: [{ path: hidden, title: "Hidden", artist: "H" }] };
  await assert.rejects(plugin.actions.sendNow({ ...base, playlist: onlyHidden }), /Nothing sent: 1 track\(s\) are outside .* \(for example .*Hidden\.flac\)/);
  assert.deepEqual(titles(), []);
  const mixed = { id: 31, name: "Mixed", kind: "playlist", tracks: [t1, onlyHidden.tracks[0]] };
  const { message } = await plugin.actions.sendNow({ ...base, playlist: mixed });
  assert.match(message, /Sent "Mixed" to Plex \(1 tracks, 1 left out\)\. 1 track\(s\) are outside/);
});

await check("playlists written by 1.0 into the Library folder are moved", async () => {
  plex.mode = "inplace";
  plex.naming = "file";
  plex.playlists.clear();
  const df = dataFolder();
  const old = { settings: { ...settings, playlistFolder: `${posixRoot}/Aurral/_plex` }, libraryFolder, dataFolder: df };
  const playlist = { id: 60, name: "Moved", kind: "playlist", tracks: [t1] };
  await plugin.actions.sendNow({ ...old, playlist });
  assert.ok(existsSync(path.join(libraryFolder, "_plex", "Moved.m3u")));
  await plugin.events["playlist.changed"]({ settings, libraryFolder, dataFolder: df, playlist, title: "Moved" });
  assert.ok(!existsSync(path.join(libraryFolder, "_plex", "Moved.m3u")), "old M3U removed");
  assert.ok(existsSync(path.join(root, "_plex", "Moved.m3u")));
  await plugin.scheduled({ settings, libraryFolder, dataFolder: df });
  assert.deepEqual(titles(), ["Moved:1"], "old Plex playlist replaced, not duplicated");
});

await check("scheduled never throws when Plex is down", async () => {
  const df = dataFolder();
  const down = { ...settings, plexUrl: "http://127.0.0.1:9" };
  await plugin.events["playlist.changed"]({ settings: down, libraryFolder, dataFolder: df, playlist: { id: 1, name: "X", tracks: [t1] } });
  await plugin.scheduled({ settings: down, libraryFolder, dataFolder: df });
});

await check("Linux-style Plex prefix keeps forward slashes", async () => {
  const df = dataFolder();
  const s = { ...settings, plexPrefix: "/mnt/music/" };
  await plugin.events["playlist.changed"]({ settings: s, libraryFolder, dataFolder: df, playlist: { id: 2, name: "L", tracks: [t1] }, title: "L" });
  const m3u = readFileSync(path.join(root, "_plex", "L.m3u"), "utf8");
  assert.ok(m3u.includes("\n/mnt/music/Aurral/Kult/Spokojnie/01 Arahja.flac\n"));
  assert.ok(!m3u.includes("\r"));
});

server.close();
rmSync(root, { recursive: true, force: true });
rmSync(outside, { recursive: true, force: true });
console.log(`\n${passed} passed`);
