package main

// Finding, starting and restarting the official Spotify app.

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var errStoreVersion = errors.New("store version")

// findSpotify returns the path to Spotify's program (on macOS: the .app bundle).
func findSpotify() (string, error) {
	if p := getenv("LUMEN_SPOTIFY"); p != "" {
		return p, nil
	}
	home, _ := os.UserHomeDir()
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		candidates = []string{
			filepath.Join(os.Getenv("APPDATA"), `Spotify\Spotify.exe`),
			filepath.Join(os.Getenv("LOCALAPPDATA"), `Spotify\Spotify.exe`),
			filepath.Join(os.Getenv("ProgramFiles"), `Spotify\Spotify.exe`),
			filepath.Join(os.Getenv("ProgramFiles(x86)"), `Spotify\Spotify.exe`),
		}
	case "darwin":
		candidates = []string{"/Applications/Spotify.app", filepath.Join(home, "Applications/Spotify.app")}
	default:
		candidates = []string{"/usr/bin/spotify", "/usr/local/bin/spotify", "/opt/spotify/spotify", "/usr/share/spotify/spotify", "/snap/bin/spotify",
			"/var/lib/flatpak/exports/bin/com.spotify.Client", filepath.Join(home, ".local/share/flatpak/exports/bin/com.spotify.Client")}
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c, nil
		}
	}
	if runtime.GOOS == "windows" {
		// The Microsoft Store build can't be started with extra options, so it can't load Lumen
		if m, _ := filepath.Glob(filepath.Join(os.Getenv("LOCALAPPDATA"), `Microsoft\WindowsApps\SpotifyAB.SpotifyMusic*`)); len(m) > 0 {
			return "", errStoreVersion
		}
	}
	return "", errors.New("Spotify isn't installed")
}

func spotifyRunning() bool {
	switch runtime.GOOS {
	case "windows":
		out, _ := hiddenCmd("tasklist", "/FI", "IMAGENAME eq Spotify.exe", "/NH", "/FO", "CSV").Output()
		return strings.Contains(strings.ToLower(string(out)), "spotify.exe")
	case "darwin":
		return exec.Command("pgrep", "-x", "Spotify").Run() == nil
	default:
		return exec.Command("pgrep", "-x", "spotify").Run() == nil
	}
}

func debugArgs(port int) []string {
	return []string{fmt.Sprintf("--remote-debugging-port=%d", port), "--remote-debugging-address=127.0.0.1"}
}

// startSpotify starts Spotify with its local DevTools port turned on (bound to this computer only).
func startSpotify(path string, port int, minimized bool) error {
	args := debugArgs(port)
	if minimized {
		args = append(args, "--minimized")
	}
	logf("starting Spotify (%s) on port %d", path, port)
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", append([]string{"-a", path, "--args"}, args...)...).Start()
	default:
		cmd := exec.Command(path, args...)
		detach(cmd)
		return cmd.Start()
	}
}

// quitSpotify closes Spotify (politely first) and waits until it's gone.
func quitSpotify() {
	logf("restarting Spotify so it can load Lumen")
	switch runtime.GOOS {
	case "windows":
		hiddenCmd("taskkill", "/IM", "Spotify.exe").Run()
	case "darwin":
		exec.Command("osascript", "-e", `tell application "Spotify" to quit`).Run()
	default:
		exec.Command("pkill", "-x", "spotify").Run()
	}
	for i := 0; i < 50 && spotifyRunning(); i++ {
		time.Sleep(200 * time.Millisecond)
	}
	if spotifyRunning() {
		switch runtime.GOOS {
		case "windows":
			hiddenCmd("taskkill", "/IM", "Spotify.exe", "/T", "/F").Run()
		case "darwin":
			exec.Command("pkill", "-9", "-x", "Spotify").Run()
		default:
			exec.Command("pkill", "-9", "-x", "spotify").Run()
		}
		for i := 0; i < 25 && spotifyRunning(); i++ {
			time.Sleep(200 * time.Millisecond)
		}
	}
}

// spotifyAge: how long Spotify has been running (so the helper can tell "just started at login"
// from "you've been listening for an hour" and never interrupt the second).
func spotifyAge() (time.Duration, bool) {
	switch runtime.GOOS {
	case "windows":
		out, err := hiddenCmd("powershell", "-NoProfile", "-NonInteractive", "-Command",
			"((Get-Date)-(Get-Process Spotify | Sort-Object StartTime | Select-Object -First 1).StartTime).TotalSeconds").Output()
		if err != nil {
			return 0, false
		}
		f, err := strconv.ParseFloat(strings.TrimSpace(strings.ReplaceAll(string(out), ",", ".")), 64)
		if err != nil {
			return 0, false
		}
		return time.Duration(f * float64(time.Second)), true
	default:
		name := "spotify"
		if runtime.GOOS == "darwin" {
			name = "Spotify"
		}
		pid, err := exec.Command("pgrep", "-o", "-x", name).Output()
		if err != nil {
			return 0, false
		}
		out, err := exec.Command("ps", "-o", "etime=", "-p", strings.TrimSpace(string(pid))).Output()
		if err != nil {
			return 0, false
		}
		return parseEtime(strings.TrimSpace(string(out)))
	}
}

// ps etime: [[dd-]hh:]mm:ss
func parseEtime(s string) (time.Duration, bool) {
	days := 0
	if i := strings.Index(s, "-"); i >= 0 {
		days, _ = strconv.Atoi(s[:i])
		s = s[i+1:]
	}
	parts := strings.Split(s, ":")
	secs := 0
	for _, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil {
			return 0, false
		}
		secs = secs*60 + n
	}
	return time.Duration(days*86400+secs) * time.Second, true
}
