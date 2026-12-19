# Plex Playlist Sync for Aurral

An [Aurral](https://github.com/lklynet/aurral) plugin that sends Aurral playlists and flows to a Plex Media Server that sees your music under a **different path** than Aurral does.

The usual case: Aurral runs in Docker and sees the music as `/data/...`, while Plex runs on Windows and sees the same files as `D:\Library\...`. Aurral's built-in **Send playlists** fails with *"No Plex music library has /data"*, because Aurral 3 sends Plex the paths it sees itself and has no path mapping for media servers. This plugin rewrites the paths and imports the playlists into Plex.

It works for any path difference, not only Windows: for example `/data` in Aurral and `/mnt/music` in a Plex container.

## How it works

1. **A playlist changes in Aurral.** The plugin rewrites every track path, for example
   `/data/Aurral/Kult/Spokojnie/01 Arahja.flac` → `D:\Library\Aurral\Kult\Spokojnie\01 Arahja.flac`,
   and writes a Plex copy of the playlist to `<Library folder>/_plex/<playlist name>.m3u`. Tracks that are not on disk (flow tracks come and go) are left out.
2. **Every 15 minutes**, for each playlist that changed, the plugin asks Plex to scan the folders of its tracks, waits for the scan, then imports the M3U into Plex (`/playlists/upload`).
   If Plex has not indexed every track yet, it tries again on the next run, up to 8 times.
3. **A playlist is removed in Aurral.** The plugin deletes the Plex playlist it made, and its M3U.
4. **Send to Plex now** on a playlist's menu does all of this for one playlist right away.

The plugin only changes Plex playlists it made itself. A playlist you made by hand in Plex with the same name is left alone.

## Before you install

- The folder Aurral downloads into (Settings → Library → Library folder) must be in a Plex **music** library, as Plex sees it. For example, with Aurral's Library folder at `/data/Aurral` and `/data` being `D:\Library` on the Plex machine, add `D:\Library\Aurral` to a Plex music library, either as its own library or as an extra folder in your existing one.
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
| Aurral path prefix | `/data` | Start of the paths as Aurral sees them. Blank means `/data`. |
| Plex path prefix | `D:\Library` | The same folder as Plex sees it. A drive letter or `\\server\share` makes the plugin write backslashes and Windows line endings. |
| Plex music library ID | `3` | Optional. Blank picks the music library whose folders contain the Library folder. |
| Playlist subfolder | `_plex` | Where the Plex copies of the playlists go, inside the Library folder. |
| Skip flows | off | Turn on to send only static playlists. |

**Test** checks that Plex answers, that the token works, which music library will be used, and that it contains the Library folder. It tells you how your Library folder maps, for example: `/data/Aurral is D:\Library\Aurral in Plex library "Music" (ID 3)`.

Once the plugin works, turn **off** Aurral's own **Send playlists** (Settings → Listening → Plex) so the two don't fight. You can keep Plex connected in Aurral for play history.

## Things to know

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
