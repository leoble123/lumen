# Lumen for Spotify (desktop)

Lumen inside the **official Spotify app** on Windows and Mac: the Lumen look (album-art backdrop,
glass panels, album accent colours), a full-window **Now Playing** with Apple Music-style word-by-word
lyrics, and its own settings. Everything else is real Spotify: search, library, Connect, sync across
your devices, Jam, podcasts, downloads.

## Install

**Windows**: open PowerShell and paste:

```
irm https://raw.githubusercontent.com/leoble123/lumen/main/mod/install.ps1 | iex
```

**Mac**: open Terminal and paste:

```
curl -fsSL https://raw.githubusercontent.com/leoble123/lumen/main/mod/install.sh | bash
```

Spotify restarts with Lumen. From then on, open Spotify any way you like (the **Lumen** shortcut, your
taskbar or Dock, or at login) and Lumen is there. It needs the regular Spotify app from spotify.com; the
Microsoft Store version can't load add-ons.

Inside Spotify:
- **✦ button** (next to the volume) or **Alt+L** opens Lumen Now Playing. **Esc** closes it. Click a lyric line to jump there.
- The **sliders button** in the top bar opens Lumen's settings: look, glass style, background, accent, lyrics.
  It also shows a health list and has a **Pause Lumen** button (plain Spotify, one click).

## Why it doesn't break like Spicetify

- **Spotify's files are never modified.** Spicetify edits Spotify's installed files, so every Spotify
  update undoes it. Lumen is loaded while Spotify runs, through Spotify's DevTools port (local to your
  computer only), so a Spotify update has nothing to undo.
- **Only stable hooks.** Lumen uses Spotify's `data-testid` labels, element ids and design-system colour
  variables, plus the player info Spotify itself publishes. It never relies on generated class names.
- **Every feature checks itself.** Each feature checks its hooks before it switches on, and again every
  few seconds. If Spotify changes something, that feature steps aside and Spotify looks normal. A
  feature that throws errors switches itself off.
- **Updates itself, safely.** The helper checks GitHub every 30 minutes. Every file is verified against
  its SHA-256. A new version is applied live, without a restart, and if it doesn't start cleanly it's
  rolled back to the last good one and skipped from then on.
- **Remote switches.** If a Spotify change ever breaks a feature, it can be turned off for everyone by
  editing `kill` in `runtime/version.json`, with no new version needed.
- **Self-healing.** If Spotify reloads its page, Lumen is there again from the first moment. If Spotify
  restarts, the helper reattaches. If Spotify is started some other way, the helper restarts it with
  Lumen, but only if it has just opened, so it never interrupts your music.

## How it fits together

| Part | What it does |
|---|---|
| `launcher/` (Go) | The helper. Finds Spotify, starts it with `--remote-debugging-port` bound to 127.0.0.1, attaches, loads the runtime on every page load, and applies verified updates with rollback. Also installs shortcuts and start-at-login, and updates itself. |
| `runtime/lumen.js` | Runs inside Spotify: the player adapter, theme, Now Playing and lyrics (LRCLIB), settings, health checks and teardown for live updates. |
| `runtime/lumen.css` | The look, built on Spotify's colour tokens. |
| `runtime/version.json` | The update manifest: version, SHA-256 per file, kill switches, launcher builds. |
| `dist/` | Launcher builds for Windows, macOS (Apple Silicon and Intel) and Linux. |
| `test/` | Runtime tests (stand-in Spotify page plus the real open.spotify.com), and launcher end-to-end tests (real Chromium plus a fake GitHub). |

Helper commands: `lumen --status`, `lumen --safe` (open Spotify with Lumen paused), `lumen --uninstall`.
Files and logs: `%LOCALAPPDATA%\Lumen` on Windows, `~/Library/Application Support/Lumen` on Mac.

## Releasing

```
node tools/release-mod.js 2.0.1 "What changed"
```

Then commit and push. Use `--runtime-only` for a runtime-only update, which skips rebuilding the
launchers. Tests:

```
node mod/test/runtime.test.js
```

```
node mod/test/launcher.test.js mod/dist/lumen-linux-amd64
```

```
(cd mod/launcher && go test ./...)
```

## Good to know

- The DevTools port only listens on your own computer. Any program already running on your computer
  could use it to control Spotify while it's open, the same trade-off as Spotify's own developer mode.
- The launcher isn't code-signed, so Windows Defender or SmartScreen may ask once. The install scripts
  download it directly and verify its checksum.
- Modifying the Spotify client isn't officially supported by Spotify. Lumen only changes how Spotify
  looks on your computer: it doesn't touch audio, ads, accounts or downloads.
