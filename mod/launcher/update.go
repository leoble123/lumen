package main

// Lumen keeps itself up to date from GitHub, safely:
//   - every file is checked against the SHA-256 in the manifest before it's used
//   - the last version that worked is kept; a new version that fails its health check is rolled back
//     automatically and skipped from then on
//   - a copy of Lumen is built into the launcher, so it works on the very first start and offline
//   - the launcher updates itself the same way (verified download, swap, restart)

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

//go:embed embedded/*
var embeddedFS embed.FS

const defaultBase = "https://raw.githubusercontent.com/leoble123/lumen/main/"

func baseURL() string {
	if b := getenv("LUMEN_BASE"); b != "" {
		return strings.TrimRight(b, "/") + "/"
	}
	return defaultBase
}

type fileRef struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

type manifest struct {
	Version  string            `json:"version"`
	Notes    string            `json:"notes"`
	Files    map[string]string `json:"files"` // runtime file name -> sha256
	Kill     map[string]bool   `json:"kill"`
	Launcher struct {
		Version string             `json:"version"`
		Files   map[string]fileRef `json:"files"` // "windows-amd64" -> file
	} `json:"launcher"`
}

type bundle struct {
	Version string
	JS, CSS string
	Kill    map[string]bool
}

type state struct {
	Current  string          `json:"current"`
	Previous string          `json:"previous"`
	Trial    string          `json:"trial"` // a new version waiting to prove it starts
	Bad      []string        `json:"bad"`
	Port     int             `json:"port"`
	Kill     map[string]bool `json:"kill"`
	Checked  time.Time       `json:"checked"`
}

func statePath() string { return filepath.Join(dataDir(), "state.json") }

func loadState() *state {
	s := &state{}
	if b, err := os.ReadFile(statePath()); err == nil {
		json.Unmarshal(b, s)
	}
	return s
}

func (s *state) save() {
	b, _ := json.MarshalIndent(s, "", "  ")
	os.MkdirAll(dataDir(), 0o755)
	tmp := statePath() + ".tmp"
	if os.WriteFile(tmp, b, 0o644) == nil {
		os.Rename(tmp, statePath())
	}
}

func (s *state) isBad(v string) bool {
	for _, b := range s.Bad {
		if b == v {
			return true
		}
	}
	return false
}

// compareVersions: "2.0.10" > "2.0.9"
func compareVersions(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(strings.SplitN(pa[i], "-", 2)[0])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(strings.SplitN(pb[i], "-", 2)[0])
		}
		if x != y {
			if x > y {
				return 1
			}
			return -1
		}
	}
	return 0
}

func download(url string, limit int64) ([]byte, error) {
	c := &http.Client{Timeout: 60 * time.Second}
	req, _ := http.NewRequest("GET", url+"?t="+strconv.FormatInt(time.Now().Unix(), 10), nil)
	req.Header.Set("Cache-Control", "no-cache")
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("%s: HTTP %d", url, resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, limit))
}

func sha(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func fetchManifest() (*manifest, error) {
	b, err := download(baseURL()+"mod/runtime/version.json", 1<<20)
	if err != nil {
		return nil, err
	}
	m := &manifest{}
	if err := json.Unmarshal(b, m); err != nil || m.Version == "" || len(m.Files) == 0 {
		return nil, errors.New("update manifest is not valid")
	}
	return m, nil
}

func runtimeDir(v string) string { return filepath.Join(dataDir(), "runtime", v) }

// downloadRuntime fetches and verifies a runtime version into its own folder (all or nothing).
func downloadRuntime(m *manifest) error {
	dir := runtimeDir(m.Version)
	tmp := dir + ".partial"
	os.RemoveAll(tmp)
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		return err
	}
	for name, want := range m.Files {
		if strings.ContainsAny(name, `/\`) || strings.HasPrefix(name, ".") {
			return fmt.Errorf("unexpected file name %q", name)
		}
		b, err := download(baseURL()+"mod/runtime/"+name, 16<<20)
		if err != nil {
			return err
		}
		if got := sha(b); got != want {
			os.RemoveAll(tmp)
			return fmt.Errorf("%s failed the integrity check", name)
		}
		if err := os.WriteFile(filepath.Join(tmp, name), b, 0o644); err != nil {
			return err
		}
	}
	mb, _ := json.Marshal(m)
	os.WriteFile(filepath.Join(tmp, "version.json"), mb, 0o644)
	os.RemoveAll(dir)
	return os.Rename(tmp, dir)
}

// loadBundle reads a stored runtime version, re-checking every file's hash (a damaged copy is never used).
func loadBundle(v string) (*bundle, error) {
	if v == "" || v == "embedded" {
		return embeddedBundle()
	}
	dir := runtimeDir(v)
	mb, err := os.ReadFile(filepath.Join(dir, "version.json"))
	if err != nil {
		return nil, err
	}
	m := &manifest{}
	if err := json.Unmarshal(mb, m); err != nil {
		return nil, err
	}
	files := map[string]string{}
	for name, want := range m.Files {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || sha(b) != want {
			return nil, fmt.Errorf("stored copy of %s %s is damaged", v, name)
		}
		files[name] = string(b)
	}
	return &bundle{Version: m.Version, JS: files["lumen.js"], CSS: files["lumen.css"], Kill: m.Kill}, nil
}

func embeddedBundle() (*bundle, error) {
	js, err := embeddedFS.ReadFile("embedded/lumen.js")
	if err != nil {
		return nil, err
	}
	css, _ := embeddedFS.ReadFile("embedded/lumen.css")
	v := "embedded"
	if vb, err := embeddedFS.ReadFile("embedded/version.json"); err == nil {
		var m manifest
		if json.Unmarshal(vb, &m) == nil && m.Version != "" {
			v = m.Version
		}
	}
	return &bundle{Version: v, JS: string(js), CSS: string(css)}, nil
}

// checkForUpdate downloads a newer runtime (if any). Returns the new version, or "" when up to date.
func checkForUpdate(st *state) (string, *manifest, error) {
	m, err := fetchManifest()
	if err != nil {
		return "", nil, err
	}
	st.Kill = m.Kill // switches can change without a new version
	st.Checked = time.Now()
	cur := st.Current
	if cur == "" {
		if eb, err := embeddedBundle(); err == nil {
			cur = eb.Version
		}
	}
	if st.isBad(m.Version) || compareVersions(m.Version, cur) <= 0 {
		st.save()
		return "", m, nil
	}
	if _, err := os.Stat(runtimeDir(m.Version)); err != nil {
		if err := downloadRuntime(m); err != nil {
			return "", m, err
		}
	}
	st.save()
	return m.Version, m, nil
}

// Remove stored versions other than the current and previous one.
func pruneRuntimes(st *state) {
	entries, _ := os.ReadDir(filepath.Join(dataDir(), "runtime"))
	for _, e := range entries {
		n := e.Name()
		if n != st.Current && n != st.Previous && n != st.Trial {
			os.RemoveAll(filepath.Join(dataDir(), "runtime", n))
		}
	}
}

/* ---------- the launcher updating itself ---------- */

func platformKey() string { return runtime.GOOS + "-" + runtime.GOARCH }

// selfUpdate replaces the launcher with a newer verified build and restarts it.
// Only runs for an installed launcher (the copy in Lumen's own folder).
func selfUpdate(m *manifest) (bool, error) {
	if m == nil || m.Launcher.Version == "" || compareVersions(m.Launcher.Version, version) <= 0 {
		return false, nil
	}
	f, ok := m.Launcher.Files[platformKey()]
	if !ok {
		return false, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return false, err
	}
	exe, _ = filepath.EvalSymlinks(exe)
	if filepath.Dir(exe) != dataDir() {
		return false, nil // a development copy: leave it alone
	}
	b, err := download(baseURL()+f.Path, 64<<20)
	if err != nil {
		return false, err
	}
	if sha(b) != f.SHA256 {
		return false, errors.New("launcher update failed the integrity check")
	}
	newPath := exe + ".new"
	if err := os.WriteFile(newPath, b, 0o755); err != nil {
		return false, err
	}
	old := exe + ".old"
	os.Remove(old)
	if runtime.GOOS == "windows" {
		// a running .exe can be renamed but not overwritten
		if err := os.Rename(exe, old); err != nil {
			return false, err
		}
	}
	if err := os.Rename(newPath, exe); err != nil {
		if runtime.GOOS == "windows" {
			os.Rename(old, exe)
		}
		return false, err
	}
	logf("launcher updated to %s", m.Launcher.Version)
	return true, nil
}
