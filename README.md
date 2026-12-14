# Lumen: your own Spotify player

> The experimental desktop mod (Lumen inside the Spotify app, in `mod/`) is retired and switched off remotely.
> To remove it completely, run `%LOCALAPPDATA%\Lumen\lumen.exe --uninstall` (Windows) or
> `~/Library/Application\ Support/Lumen/lumen --uninstall` (Mac).

Liquid-glass design, Apple Music-style synced lyrics, and a fully customizable UI.
Lumen doesn't modify the Spotify app, so Spotify updates can't break it.

## First-time setup (about 5 minutes)

1. **Install Node.js** (the LTS button) from https://nodejs.org. If Windows still says it's
   missing afterwards, restart your PC once.
2. **Start Lumen**
   - **Windows:** double-click `start-windows.bat`
   - **Mac:** double-click `start-mac.command` (first time: right-click → Open)
   - Lumen opens in Chrome or Edge.
3. **Install it as an app:** click **Install** in the bubble at the bottom-left
   (or ⚙ Customize → "Install Lumen as an app").
   From then on, open **Lumen from your Start menu / taskbar / Dock / Launchpad** like any app.
   You won't need the start file or Node.js running anymore. It even opens offline.
4. **Connect Spotify:** the welcome screen walks you through it
   (create a free app at developer.spotify.com, paste the Client ID).
   You need Spotify Premium to play music. Spotify requires it for all developer apps.

## Android app
Install the newest APK from **`android/releases/`** (allow "install unknown apps" when asked). Already have Lumen?
It offers the update itself: tap **Install** in the bubble.

One-time Spotify setup, in the Spotify Developer Dashboard → your Lumen app → **Edit settings**:
1. Add the Redirect URI **`lumen://callback`** (keep the `http://127.0.0.1:8888/callback` one for your computer).
2. Under **Android packages**, add package name **`app.lumen.player`** with SHA-1 fingerprint
   **`E3:3B:45:12:CE:15:2F:C0:1C:45:7B:24:02:66:71:69:39:18:D1:DC`**. This lets Lumen play through the Spotify app on your phone.
3. Save.

**Playing on your phone:** Lumen plays through the Spotify app (Spotify's official App Remote SDK), so music comes out of
your phone, keeps playing in the background, and shows Spotify's usual notification and lock-screen controls.
The Spotify app must be installed and logged in. The first time, Spotify asks you to allow Lumen.
In Customize → Playback (or the Devices panel) you can switch to controlling your other devices instead.

**Smooth mode:** on phones and tablets Lumen automatically uses lighter effects (Customize → General → Effects: Auto).
In testing on a phone-speed CPU it ran at 60 fps instead of 13 with full effects. Pick **Full** if your device handles it.

**Gestures:** swipe the album art left/right to skip; swipe the mini player up to open Now Playing, or sideways to skip;
pull a panel down by its header to close it. Taps have light haptic feedback.

**Floating lyrics:** Aa on the lyrics → *Float lyrics over other apps*. The current line floats over any app while music
plays; drag it anywhere, tap it to open Lumen. Android asks once to allow "Display over other apps".
**Widget:** long-press your home screen → Widgets → Lumen. **Quick Settings tile:** edit your Quick Settings and drag in Lumen.

On phones, tap the 💬 button in Now Playing for full-screen lyrics. The back button closes panels, then goes back.

**Updates:** Lumen inside the app updates itself over the air from this repo (same fingerprint checks and automatic
rollback as on the computer). The rare update to the app itself shows an **Install** button in Lumen.

Building the APK yourself: `android/build.sh` (needs the Android SDK, JDK 17+, and the signing key in
`android/keystore.properties`, which is never committed). The Spotify App Remote SDK (Apache 2.0) is in `android/app/libs/`.

## Updates (automatic)
Lumen updates itself over the air. When it opens (and every few hours) it checks
github.com/leoble123/lumen for a new version, downloads it in the background, and shows a
**Restart** bubble. You can also use ⚙ Customize → **Check for updates**, or turn off
**Automatic updates** there.

- Only changed files are downloaded.
- Every file is checked against the SHA-256 fingerprint in `version.json`, so a corrupted
  or tampered download is thrown away.
- If a new version ever fails to start, Lumen goes back to the last working version and
  skips the broken one.

### Publishing an update (for developers)
```bash
node tools/release.js 0.4.1 "What's new in this version"
git commit -am "Lumen 0.4.1" && git push
```

## Liked Songs, sorted properly
Spotify's own genres are oddly specific ("escape room", "pov: indie"), so Lumen folds them into ~17 clear
genres (Hip-Hop, Pop, R&B & Soul, Indie & Alternative, Rock, Electronic, Latin, K-Pop & J-Pop, Afro &
Caribbean, Country, Metal, Chill & Lo-fi, …), each with real sub-genres (Trap, Drill, Melodic rap, Neo-soul,
Shoegaze & Dream pop, House, Reggaeton…). Artists without Spotify genres get them from MusicBrainz.
Switch to **Eras** for 2020s / 2010s / 90s…, sort by release date, artist, album, title or length, play just
that selection, or **Save as playlist**. Each artist is looked up once, slowly in the background, and
remembered on your device for a month, so it barely touches Spotify's limit.

## Artist pages
Popular songs (5, then *Show more*), the latest release, your own top songs by them and how long you've listened,
the full discography (albums, singles & EPs, appears on), who they work with, a countdown for anything announced,
and a short bio from Wikipedia.

## Staying under Spotify's limit
Spotify limits how many requests a personal app can make, shared by every device using it. Lumen:
- remembers answers on your device (your profile for a day, albums and artists for 12 hours, your
  playlists for a couple of minutes), so pages and reloads open instantly and cost almost nothing;
- only checks "what's playing?" when music is playing on *another* device (in Lumen itself and on the
  phone, updates arrive by themselves), at the moment the song ends, when you come back to Lumen,
  and otherwise every 10 seconds while you're looking, or once a minute in the background;
- paces its requests and waits out short pauses quietly.
Customize → Advanced → *How much is Lumen asking Spotify?* shows the numbers.

## Downloads
Spotify's songs are copy-protected, so only the Spotify app may save them for offline. The **↓** button on albums,
playlists and Liked Songs opens them in Spotify, where you tap Download.

## Search
Results appear as you type, with a **Top result** (the artist when the name matches, otherwise the best song).
With an empty box you see your **recent searches** and the things you recently opened from search.

## Home
Lumen opens on **Home** (change it in Customize → General): your quick picks, the albums and playlists you were just
playing, recently played songs, your top artists, what's on repeat, your saved albums and your playlists.

## Make it yours (⚙ Customize)
- **Themes:** one-tap presets (Midnight, Sunset, Vapor, Mono, Crystal, Lava, Spotlight). Save your own look, share it
  as a code, or import a friend's.
- **Backgrounds:** GPU-rendered Mesh gradient, Aurora, Lava lamp, Waves, Starfield, plus Fluid, Album art and Solid,
  with motion, intensity and film-grain sliders. They all take their colors from the album art.
- **Layout:** Classic, Big art, Lyrics only (zen) or Compact; album art as Rounded, Square, Circle, a spinning
  **Vinyl** record or a **CD**; tab bar at the bottom, top or side (or hidden until you point at it); show or hide
  volume, song times, "Playing on" and the top buttons.
- **Appearance:** Dark, OLED black, or Light.
- **Glass:** Liquid / Frosted / Tinted, plus refraction, thickness, color fringe, edge shine, tint color and corner roundness.
- **Your own wallpaper:** any image or looping video (kept on your computer), with dim and blur.
- **Particles:** dust, bokeh, snow or fireflies in your album colors.
- **Album colors:** Vibrant, Muted, Dark or Light palettes picked from the cover (via node-vibrant), or your own color.
- **Fonts:** 36 Google Fonts, chosen separately for lyrics and for the app.
- **Custom CSS** (Advanced): restyle anything with your own CSS, Spicetify-style, with live preview.
- **Lyrics styles:** Word by word (each word lights up and lifts as it's sung), Line sweep, Minimal and One line,
  with size, glow, letter spacing and line spacing controls.

## Lyrics extras
Tap the **Aa** button on the lyrics: **translate** them (pick the language in Customize → Lyrics), or show the
**pronunciation** for Japanese, Korean and Chinese songs. Korean and Chinese work offline; Japanese uses Google when
available. Lyrics and translations are saved on your device, so songs you've played before load instantly, even offline.

## More
- **Sleep timer:** the 🌙 in the Queue panel (15 min to 1½ hours, or the end of the song).
- **Song info & credits:** ••• on any song → who wrote, produced and played on it (MusicBrainz), plus Genius and Spotify links.
- **Artist bios** from Wikipedia on artist pages.
- **Your listening:** minutes today and this week, your streak, and your top artists and songs, at the bottom of Home.
  It's counted on your own device and never leaves it.
- **Floating mini player** (PC, Chrome/Edge): the small window icon next to "Playing on…" keeps the song and lyric line on top of other apps.
- **Keyboard shortcuts:** press `?`.

## Command palette — Ctrl+K (⌘K on Mac)
Type to do almost anything: change a setting ("aurora"), apply a theme ("theme sunset"), jump to a page, control
playback, or search Spotify and play or open the result.

## Media keys
Your keyboard's play/pause/next/previous keys control Lumen, and Lumen shows up in the Windows media pop-up and the
Mac's Now Playing menu with the album art.

## Getting around
- **Playlists, albums, artists:** tap any cover or name to open its page. The round ▶ on a cover plays it right away.
  Artist and album names are tappable everywhere, including in the player and mini player. The cover art opens the album.
- **Song options:** hover a song and press **•••** (or right-click) to add it to the queue, add it to a playlist, like it,
  or go to its album or artist.
- **Queue** (top-right list icon): see what's playing next and remove songs. Spotify doesn't let apps delete
  queue items, so Lumen skips removed songs automatically while it's open.
- **Devices** (top-right, or "Playing on …" in the player): move playback to your phone, a speaker or TV, change
  a device's volume, or bring the music back to Lumen. To pick your computer's speakers or headphones, use your
  computer's sound settings.
- **Your playlists:** create one with **New playlist** in Library. On a playlist you own, ✏️ renames or deletes it,
  drag songs to reorder them, and use ••• → Remove to take songs out.
- **Liked songs:** the ♡ in the player, or ••• → Save to Liked Songs.

Spotify limits what personal apps can see: songs inside playlists you **don't own** can't be listed
(you can still play them), and there's no "top songs" list for artists, so Lumen shows popular songs from search.

## Playback (⚙ Customize → Play audio in)
- **Lumen:** Lumen plays the music itself.
- **Spotify app:** the normal Spotify app (or your phone) plays the music, and Lumen shows lyrics + controls.
  Lumen switches to this automatically if in-app playback ever fails.

## Shortcuts
Ctrl/Cmd+K = command palette · Space = play/pause · ← / → = seek 5s · Shift+← / → = previous / next · Ctrl/Cmd+F = search ·
Ctrl/Cmd+, = customize · click a lyric line to jump to it · scroll the lyrics to look ahead

## Notes
- Liquid glass refraction works in Chrome and Edge. Other browsers automatically use the Frosted style.
- Lyrics come from lrclib.net, a free community database. A few songs may be missing.
- Since February 2026 Spotify limits developer apps to 10 search results per request, so Lumen
  loads more with "Show more songs".

## Credits
Bundled open-source libraries (MIT, see `public/vendor/LICENSES.txt`): node-vibrant (album palettes), CodeMirror 5
(CSS editor), hangul-romanization and pinyin-pro (pronunciation). Android: Spotify App Remote SDK (Apache 2.0).
Data from LRCLIB (lyrics), Wikipedia (bios), MusicBrainz (credits); translation via Google Translate and MyMemory. Ideas borrowed from great open-source projects (no code copied): Apple Music-like Lyrics (AMLL) and Beautiful Lyrics
for word-by-word lyrics, whatamesh for mesh gradients, and cmdk / ninja-keys for the command palette.
Lyrics: [LRCLIB](https://lrclib.net).
