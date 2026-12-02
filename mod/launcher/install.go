package main

// Installing for the current user: copy the launcher into Lumen's folder, add shortcuts, and start
// the helper at login (so Lumen loads into Spotify however Spotify gets opened). No admin rights needed,
// and Spotify's own files are never touched.

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func installedExe() string {
	name := "lumen"
	if runtime.GOOS == "windows" {
		name = "lumen.exe"
	}
	return filepath.Join(dataDir(), name)
}

func copyFile(src, dst string) error {
	if src == dst {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	out.Close()
	if runtime.GOOS == "windows" {
		os.Rename(dst, dst+".old") // in case an older copy is running
	}
	return os.Rename(tmp, dst)
}

func psQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func doInstall() error {
	if err := os.MkdirAll(dataDir(), 0o755); err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	self, _ = filepath.EvalSymlinks(self)
	dst := installedExe()
	askRunning("/quit") // stop an older helper so its file can be replaced
	if err := copyFile(self, dst); err != nil {
		return err
	}
	switch runtime.GOOS {
	case "windows":
		icon := filepath.Join(os.Getenv("APPDATA"), `Spotify\Spotify.exe`)
		script := ""
		for _, lnk := range []string{
			filepath.Join(os.Getenv("APPDATA"), `Microsoft\Windows\Start Menu\Programs\Lumen.lnk`),
			filepath.Join(os.Getenv("USERPROFILE"), `Desktop\Lumen.lnk`),
		} {
			script += fmt.Sprintf("$s=(New-Object -ComObject WScript.Shell).CreateShortcut(%s);$s.TargetPath=%s;$s.Description='Spotify with Lumen';", psQuote(lnk), psQuote(dst))
			if _, err := os.Stat(icon); err == nil {
				script += fmt.Sprintf("$s.IconLocation=%s;", psQuote(icon+",0"))
			}
			script += "$s.Save();"
		}
		if out, err := hiddenCmd("powershell", "-NoProfile", "-NonInteractive", "-Command", script).CombinedOutput(); err != nil {
			logf("shortcuts: %v %s", err, out)
		}
		hiddenCmd("reg", "add", `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, "/v", "Lumen", "/t", "REG_SZ", "/d", `"`+dst+`" --background`, "/f").Run()
	case "darwin":
		home, _ := os.UserHomeDir()
		plist := filepath.Join(home, "Library/LaunchAgents/app.lumen.launcher.plist")
		os.MkdirAll(filepath.Dir(plist), 0o755)
		os.WriteFile(plist, []byte(fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>app.lumen.launcher</string>
  <key>ProgramArguments</key><array><string>%s</string><string>--background</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`, dst)), 0o644)
		exec.Command("launchctl", "unload", plist).Run()
		exec.Command("launchctl", "load", "-w", plist).Run()
		// an app icon for Launchpad / the Dock that opens Spotify with Lumen
		app := filepath.Join(home, "Applications/Lumen.app")
		os.RemoveAll(app)
		os.MkdirAll(filepath.Dir(app), 0o755)
		exec.Command("osacompile", "-o", app, "-e", fmt.Sprintf(`do shell script quoted form of "%s" & " >/dev/null 2>&1 &"`, dst)).Run()
	default:
		home, _ := os.UserHomeDir()
		entry := func(args string) string {
			return fmt.Sprintf("[Desktop Entry]\nType=Application\nName=Lumen\nComment=Spotify with Lumen\nExec=\"%s\"%s\nIcon=spotify-client\nTerminal=false\nCategories=Audio;Music;\n", dst, args)
		}
		os.MkdirAll(filepath.Join(home, ".local/share/applications"), 0o755)
		os.WriteFile(filepath.Join(home, ".local/share/applications/lumen.desktop"), []byte(entry("")), 0o644)
		os.MkdirAll(filepath.Join(home, ".config/autostart"), 0o755)
		os.WriteFile(filepath.Join(home, ".config/autostart/lumen.desktop"), []byte(entry(" --background")), 0o644)
	}
	logf("installed to %s", dst)
	// start the installed copy: it opens Spotify with Lumen and keeps running in the background
	cmd := exec.Command(dst)
	detach(cmd)
	return cmd.Start()
}

func doUninstall() {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "windows":
		os.Remove(filepath.Join(os.Getenv("APPDATA"), `Microsoft\Windows\Start Menu\Programs\Lumen.lnk`))
		os.Remove(filepath.Join(os.Getenv("USERPROFILE"), `Desktop\Lumen.lnk`))
		hiddenCmd("reg", "delete", `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, "/v", "Lumen", "/f").Run()
	case "darwin":
		plist := filepath.Join(home, "Library/LaunchAgents/app.lumen.launcher.plist")
		exec.Command("launchctl", "unload", plist).Run()
		os.Remove(plist)
		os.RemoveAll(filepath.Join(home, "Applications/Lumen.app"))
	default:
		os.Remove(filepath.Join(home, ".local/share/applications/lumen.desktop"))
		os.Remove(filepath.Join(home, ".config/autostart/lumen.desktop"))
	}
	messageBox("Lumen", "Lumen is removed. Spotify is back to normal the next time you open it.")
}
