# Plex Playlist Sync for Aurral

An [Aurral](https://github.com/lklynet/aurral) plugin that sends Aurral playlists and flows to a Plex Media Server that sees your music under a **different path** than Aurral does.

The usual case: Aurral runs in Docker and sees the music as `/data/...`, while Plex runs on Windows and sees the same files as `D:\Library\...`. Aurral's built-in **Send playlists** fails with *"No Plex music library has /data"*, because Aurral 3 sends Plex the paths it sees itself and has no path mapping for media servers. This plugin rewrites the paths and imports the playlists into Plex.

It works for any path difference, not only Windows: for example `/data` in Aurral and `/mnt/music` in a Plex container.

## How it works

1. **A playlist changes in Aurral.** The plugin rewrites every track path, for example
   `/data/Aurral/Kult/Spokojnie/01 Arahja.flac` → `D:\Library\Aurral\Kult\Spokojnie\01 Arahja.flac`,
   and writes a Plex copy of the playlist to `<Aurral path prefix>/_plex/<playlist name>.m3u`, for example `/music/_plex`, which Plex sees as `D:\Library\Music\_plex`. Tracks that are not on disk (flow tracks come and go) are left out, and so are tracks outside the Aurral path prefix, because Plex cannot see them; the log names an example.
2. **Every 15 minutes**, for each playlist that changed, the plugin asks Plex to scan the folders of its tracks, waits for the scan, then imports the M3U into Plex (`/playlists/upload`).
   If Plex has not indexed every track yet, it tries again on the next run, up to 8 times.
   After each import it uploads the playlist's cover from Aurral (the `.webp`, `.jpg` or `.png` Aurral keeps beside its own M3U in `_playlists`) as the Plex poster. Every run also checks for covers Aurral drew or changed later, and sends only those.
3. **A playlist is removed in Aurral.** The plugin deletes the Plex playlist it made, and its M3U.
4. **Send to Plex now** on a playlist's menu does all of this for one playlist right away.

The plugin only changes Plex playlists it made itself. A playlist you made by hand in Plex with the same name is left alone.

## Before you install

- Pick the **Aurral path prefix**: a folder mounted into the Aurral container that Plex can also see, and that holds the tracks your playlists use. For example, with `/mnt/plex/Library/Music:/music` in Aurral's Docker volumes and the same share being `D:\Library\Music` on the Plex machine, the prefixes are `/music` and `D:\Library\Music`.
- That folder must be in a Plex **music** library. Tracks Aurral keeps anywhere else (for example a download folder only Aurral can see) cannot be in a Plex playlist, so they are left out.
- Find your Plex token: follow Plex's guide [Finding an authentication token / X-Plex-Token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/).

## Install

In Aurral, go to **Settings → Plugins → Install from link**, paste

```
https://github.com/Citr0sCo/aurral-plex-playlist-sync
```

and select **Check**, then install.

Or copy this repository's files into `/config/plugins/plex-playlist-sync/` in the Aurral container (the folder name must be `plex-playlist-sync`), then open Settings → Plugins. On Docker Swarm, make sure `/config` is the same storage on every node.

A new plugin starts turned off. Fill in the settings, select **Test**, then turn it on.

## Settings

| Setting | Example | What it is |
|---|---|---|
| Plex URL | `http://192.168.1.20:32400` | Plex as Aurral can reach it. |
| Plex token | | Your X-Plex-Token. |
| Aurral path prefix | `/music` | A folder as Aurral sees it that Plex can also see. Blank means `/data`. |
| Plex path prefix | `D:\Library\Music` | The same folder as Plex sees it. A drive letter or `\\server\share` makes the plugin write backslashes and Windows line endings. |
| Plex music library ID | `3` | Optional. Blank picks the music library that holds the playlist folder, or else one with a folder under the Plex path prefix. |
| Playlist folder | `_plex` | Where the Plex copies of the playlists go: a folder name under the Aurral path prefix, or a full container path under it such as `/music/Playlists`. |
| Skip flows | off | Turn on to send only static playlists. |
| Skip artwork | off | Turn on to keep Plex's own playlist covers. |

**Test** checks that Plex answers, that the token works and which music library will be used, and tells you where the playlists go, for example: `Playlists go to /music/_plex, which Plex sees as D:\Library\Music\_plex.` It also warns you if Aurral's Library folder is outside the Aurral path prefix.

Once the plugin works, turn **off** Aurral's own **Send playlists** (Settings → Listening → Plex) so the two don't fight. You can keep Plex connected in Aurral for play history.

## Things to know

- **Flows.** A flow refreshes by clearing its tracks and downloading new ones, and the plugin follows along as tracks arrive. While a flow has no tracks yet, Plex keeps last round's playlist (Plex cannot hold an empty one), so its ID and any pins stay. After moving Aurral's Library folder, flows stay empty until they next refresh; refresh them in Aurral to fill them now.
- **Timing.** Changes reach Plex on the next 15-minute run, or right away with **Send to Plex now**.
- **Playlist names.** The plugin gives each Plex playlist its Aurral name. Only the M3U file name has characters Windows does not allow (`< > : " / \ | ? *`) replaced by `_`. Renaming a playlist in Aurral replaces it in Plex.
- **Re-imports.** Plex updates a playlist imported from the same file in place. If it ever makes a new one instead, the plugin deletes the older copies, so a poster or description you set in Plex on a synced playlist may not survive a change.
- **Paths must match exactly** what Plex has for the library, apart from letter case on Windows. If Plex has the library as a network path (`\\nas\music`) but you enter a drive letter (`M:\`), Plex will not match the tracks. Use the form shown in Plex → Manage Library → Edit → Add folders.
- **Plex must be able to read the playlist folder.** The plugin creates the folder and files readable by everyone. If the Library folder is on a NAS share, the NAS can still block it: when Windows says it *cannot access* the `_plex` folder, fix the folder's permissions on the NAS (on Synology: File Station → the folder → Properties → Permission, and apply them to subfolders and files), and check how the NAS maps the Aurral container's user for NFS or SMB.
- **Logs** appear in the Aurral log as `plugin:plex-playlist-sync`. The plugin's state is in its data folder as `state.json`, including the last error for each playlist.
- If Plex is unreachable, the scheduled run logs it and tries again later; it does not count as a plugin failure.

## Development

`index.js` has no dependencies. `test/run.mjs` runs the plugin against a fake Plex server:

```
node test/run.mjs
```

Aurral plugins are in beta, and the plugin API can change in any Aurral release. See the [plugin API docs](https://docs.aurral.org/api/plugins/).

## License

MIT
