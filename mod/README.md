# Retired: Lumen for Spotify (desktop mod)

The experimental mod that loaded Lumen into the Spotify desktop app is retired. Its code lives on
in this repository's history (commit 34527dc and earlier).

These three files stay because copies that are still installed read them: `runtime/version.json`
switches every mod feature off (`"kill"`), so Spotify looks normal again even if someone never
uninstalls. To remove an installed copy completely:

- Windows: `%LOCALAPPDATA%\Lumen\lumen.exe --uninstall`
- Mac: `~/Library/Application Support/Lumen/lumen --uninstall`
