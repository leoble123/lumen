package main

// Lumen launcher: opens the official Spotify app with Lumen loaded into it, and keeps it that way.
//
//   lumen               open Spotify with Lumen (starts the background helper if needed)
//   lumen --background  just the helper: whenever Spotify starts, Lumen is loaded into it
//   lumen --install     install for this user (shortcuts + start at login), then open Spotify
//   lumen --uninstall   remove shortcuts and start-at-login (Spotify itself is never changed)
//   lumen --safe        open Spotify with Lumen paused (plain Spotify), in case something looks wrong
//   lumen --status      show what the helper is doing
//   lumen --attach N    (for testing) load Lumen into a page on DevTools port N, don't manage Spotify
//
// Nothing in Spotify's installation is modified: Lumen is loaded at runtime through Spotify's own
// DevTools port (local to this computer), so Spotify updates can't undo or break the install.

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"time"
)

var version = "2.0.0" // replaced at build time

func getenv(k string) string { return os.Getenv(k) }

func dataDir() string {
	if d := getenv("LUMEN_HOME"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "windows":
		return filepath.Join(os.Getenv("LOCALAPPDATA"), "Lumen")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "Lumen")
	default:
		return filepath.Join(home, ".local", "share", "lumen")
	}
}

var logger *log.Logger

func logf(f string, a ...any) {
	if logger != nil {
		logger.Printf(f, a...)
	}
}

func setupLog() {
	os.MkdirAll(dataDir(), 0o755)
	p := filepath.Join(dataDir(), "lumen.log")
	if fi, err := os.Stat(p); err == nil && fi.Size() > 1<<20 {
		os.Rename(p, p+".1")
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	var w io.Writer = os.Stderr
	if err == nil {
		w = io.MultiWriter(f, os.Stderr)
	}
	logger = log.New(w, "", log.LstdFlags)
}

func controlPort() int {
	if p, err := strconv.Atoi(getenv("LUMEN_CONTROL_PORT")); err == nil {
		return p
	}
	return 47811
}

/* ===================== the helper ===================== */

type hostMsg struct {
	Type     string          `json:"type"`
	Version  string          `json:"version"`
	OK       bool            `json:"ok"`
	Message  string          `json:"message"`
	Feature  string          `json:"feature"`
	Features map[string]bool `json:"features"`
	Source   string          `json:"source"`
}

type helper struct {
	mu          sync.Mutex
	st          *state
	port        int
	attachOnly  bool
	safe        bool
	conn        *cdpConn
	scriptID    string
	injected    string // runtime version loaded into the page
	boots       chan hostMsg
	launchReq   chan bool
	lastHealth  hostMsg
	wasRunning  bool
	firstTick   bool
	reloadLater bool
	lastErr     string
	lastKill    string
}

func newHelper() *helper {
	h := &helper{st: loadState(), boots: make(chan hostMsg, 8), launchReq: make(chan bool, 4), firstTick: true}
	if h.st.Port == 0 {
		h.st.Port = 9333
	}
	h.port = h.st.Port
	return h
}

// the runtime to use right now: a version on trial, else the current one, else the built-in copy
func (h *helper) activeBundle() *bundle {
	for _, v := range []string{h.st.Trial, h.st.Current} {
		if v == "" {
			continue
		}
		if b, err := loadBundle(v); err == nil {
			return b
		} else {
			logf("can't use %s: %v", v, err)
			if v == h.st.Trial {
				h.st.Trial = ""
			}
		}
	}
	b, err := embeddedBundle()
	if err != nil {
		logf("built-in copy missing: %v", err)
		return nil
	}
	return b
}

func (h *helper) source(b *bundle) string {
	kill := h.st.Kill
	if kill == nil {
		kill = b.Kill
	}
	boot, _ := json.Marshal(map[string]any{"version": b.Version, "css": b.CSS, "kill": kill, "safe": h.safe, "launcher": version})
	return "window.__LUMEN_BOOT=" + string(boot) + ";\n" + b.JS
}

// attach connects to Spotify's page and loads Lumen into it (now and on every reload).
func (h *helper) attach() error {
	t, err := findTarget(h.port)
	if err != nil {
		return err
	}
	c, err := dialCDP(t.WSURL)
	if err != nil {
		return err
	}
	for _, m := range []string{"Page.enable", "Runtime.enable"} {
		if _, err := c.Call(m, map[string]any{}); err != nil {
			c.Close()
			return err
		}
	}
	// Spotify's page only allows its own scripts and servers; this lets Lumen (and its lyrics lookups) in
	c.Call("Page.setBypassCSP", map[string]any{"enabled": true})
	c.Call("Runtime.addBinding", map[string]any{"name": "__lumenHost"})
	h.mu.Lock()
	h.conn = c
	h.scriptID = ""
	h.mu.Unlock()
	go h.events(c)
	logf("attached to Spotify (%s)", t.URL)
	return h.inject(true)
}

// inject (re)loads the active runtime: registers it for future page loads and runs it in the current one.
func (h *helper) inject(first bool) error {
	h.mu.Lock()
	c := h.conn
	h.mu.Unlock()
	if c == nil {
		return errors.New("not attached")
	}
	b := h.activeBundle()
	if b == nil {
		return errors.New("no runtime available")
	}
	src := h.source(b)
	if h.scriptID != "" {
		c.Call("Page.removeScriptToEvaluateOnNewDocument", map[string]any{"identifier": h.scriptID})
	}
	r, err := c.Call("Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": src})
	if err != nil {
		return err
	}
	var out struct {
		Identifier string `json:"identifier"`
	}
	json.Unmarshal(r, &out)
	h.scriptID = out.Identifier
	// was the page already loaded before we got here? then run Lumen now
	had, _ := c.Evaluate("typeof window.__lumenProbe !== 'undefined'")
	if _, err := c.Evaluate(src + "\n;true"); err != nil {
		logf("couldn't run Lumen in the page: %v", err)
	}
	h.injected = b.Version
	if first && string(had) == "false" {
		// Lumen arrived after the page loaded: its network rules only relax on the next load,
		// so reload once, at a moment that doesn't interrupt music (Spotify's audio lives outside the page anyway)
		h.reloadLater = true
	}
	logf("Lumen %s loaded", b.Version)
	return nil
}

func (h *helper) events(c *cdpConn) {
	for {
		select {
		case e := <-c.events:
			if e.Method != "Runtime.bindingCalled" {
				continue
			}
			var p struct {
				Name    string `json:"name"`
				Payload string `json:"payload"`
			}
			json.Unmarshal(e.Params, &p)
			if p.Name != "__lumenHost" {
				continue
			}
			var m hostMsg
			if json.Unmarshal([]byte(p.Payload), &m) != nil {
				continue
			}
			switch m.Type {
			case "boot":
				logf("Lumen %s started in Spotify (ok=%v) %s", m.Version, m.OK, m.Message)
				select {
				case h.boots <- m:
				default:
				}
			case "health":
				h.mu.Lock()
				h.lastHealth = m
				h.mu.Unlock()
			case "error":
				logf("Lumen feature %q had an error: %s", m.Feature, m.Message)
			}
		case <-c.closed:
			h.mu.Lock()
			if h.conn == c {
				h.conn = nil
				h.scriptID = ""
			}
			h.mu.Unlock()
			logf("disconnected from Spotify")
			return
		}
	}
}

// tryVersion runs a newly downloaded version; if it doesn't start cleanly, Lumen goes back to the last good one.
func (h *helper) tryVersion(v string) {
	h.st.Trial = v
	h.st.save()
	if h.conn == nil {
		return // tried on the next attach
	}
	for len(h.boots) > 0 {
		<-h.boots
	}
	if err := h.inject(false); err != nil {
		logf("update %s: %v", v, err)
	}
	h.awaitTrial()
}

func (h *helper) awaitTrial() {
	v := h.st.Trial
	if v == "" {
		return
	}
	wait := 20 * time.Second
	if s, err := strconv.Atoi(getenv("LUMEN_TRIAL_SECS")); err == nil && s > 0 {
		wait = time.Duration(s) * time.Second
	}
	deadline := time.After(wait)
	for {
		select {
		case m := <-h.boots:
			if m.Version != v {
				continue
			}
			if m.OK {
				h.st.Previous, h.st.Current, h.st.Trial = h.st.Current, v, ""
				h.st.save()
				pruneRuntimes(h.st)
				logf("Lumen %s is now the current version", v)
				return
			}
			h.rollback(v, "it reported an error at start: "+m.Message)
			return
		case <-deadline:
			h.rollback(v, "it didn't start in time")
			return
		}
	}
}

func (h *helper) rollback(v, why string) {
	logf("rolling back Lumen %s: %s", v, why)
	h.st.Bad = append(h.st.Bad, v)
	h.st.Trial = ""
	h.st.save()
	os.RemoveAll(runtimeDir(v))
	if h.conn != nil {
		h.inject(false)
	}
}

func (h *helper) checkUpdates() {
	v, m, err := checkForUpdate(h.st)
	if err != nil {
		logf("update check: %v", err)
		return
	}
	if m != nil && !h.attachOnly {
		if ok, err := selfUpdate(m); err != nil {
			logf("launcher update: %v", err)
		} else if ok {
			restartSelf()
		}
	}
	kb, _ := json.Marshal(h.st.Kill)
	killChanged := h.conn != nil && v == "" && h.injected != "" && string(kb) != h.lastKill
	h.lastKill = string(kb)
	if v != "" {
		logf("new Lumen %s available: trying it", v)
		h.tryVersion(v)
	} else if killChanged {
		h.inject(false) // feature switches may have changed: reload with the latest ones
	}
}

func (h *helper) tick() {
	if h.attachOnly {
		if h.conn == nil && portOpen(h.port) {
			if err := h.attach(); err != nil {
				h.noteErr(err)
			} else {
				go h.awaitTrial()
			}
		}
		return
	}
	running := spotifyRunning()
	open := running && portOpen(h.port)
	launch := false
	select {
	case <-h.launchReq:
		launch = true
	default:
	}
	path, ferr := findSpotify()
	switch {
	case launch && ferr != nil:
		explainMissing(ferr)
	case launch && !running:
		h.ensurePort()
		startSpotify(path, h.port, false)
	case launch && !open:
		quitSpotify()
		h.ensurePort()
		startSpotify(path, h.port, false)
	case launch && open:
		startSpotify(path, h.port, false) // already set up: this just brings Spotify to the front
	case running && !open && h.firstTick && ferr == nil && youngSpotify():
		// the helper started a moment after Spotify (both at login): load Lumen into it now
		quitSpotify()
		h.ensurePort()
		startSpotify(path, h.port, false)
	case running && !open && !h.wasRunning && !h.firstTick && ferr == nil:
		// Spotify was just started some other way (its own shortcut, start at login): restart it with Lumen
		quitSpotify()
		h.ensurePort()
		startSpotify(path, h.port, false)
	}
	h.firstTick = false
	h.wasRunning = running
	if open && h.conn == nil {
		if err := h.attach(); err != nil {
			h.noteErr(err)
		} else {
			go h.awaitTrial()
		}
	}
	if h.reloadLater && h.conn != nil {
		if v, err := h.conn.Evaluate("!!(window.__lumen && window.__lumen.player.paused())"); err == nil && string(v) == "true" {
			h.reloadLater = false
			h.conn.Call("Page.reload", map[string]any{})
		}
	}
}

func youngSpotify() bool {
	age, ok := spotifyAge()
	return ok && age < 90*time.Second
}

func (h *helper) noteErr(err error) {
	if err.Error() != h.lastErr {
		h.lastErr = err.Error()
		logf("%v", err)
	}
}

// ensurePort picks a free DevTools port if the usual one is taken by something else
func (h *helper) ensurePort() {
	if l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", h.port)); err == nil {
		l.Close()
		return
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return
	}
	h.port = l.Addr().(*net.TCPAddr).Port
	l.Close()
	h.st.Port = h.port
	h.st.save()
}

func explainMissing(err error) {
	logf("can't open Spotify: %v", err)
	if errors.Is(err, errStoreVersion) {
		messageBox("Lumen", "Lumen needs the regular Spotify app from spotify.com/download.\n\nThe Microsoft Store version of Spotify doesn't allow add-ons to load. Install the version from spotify.com, then open Lumen again.")
		return
	}
	messageBox("Lumen", "Spotify isn't installed on this computer yet.\n\nInstall it from spotify.com/download, then open Lumen again.")
}

func restartSelf() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if controlLn != nil {
		controlLn.Close()
	}
	cmd := exec.Command(exe, "--background")
	detach(cmd)
	if cmd.Start() == nil {
		os.Exit(0)
	}
}

/* ===================== single instance + local control ===================== */

var controlLn net.Listener

func (h *helper) serveControl() error {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", controlPort()))
	if err != nil {
		return err
	}
	controlLn = ln
	mux := http.NewServeMux()
	mux.HandleFunc("/launch", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" {
			h.launchReq <- true
		}
	})
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"launcher": version, "runtime": h.injected, "current": h.st.Current, "trial": h.st.Trial,
			"bad": h.st.Bad, "attached": h.conn != nil, "port": h.port, "health": h.lastHealth, "checked": h.st.Checked})
	})
	mux.HandleFunc("/quit", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" {
			go func() { time.Sleep(100 * time.Millisecond); os.Exit(0) }()
		}
	})
	go http.Serve(ln, mux)
	return nil
}

func askRunning(path string) (*http.Response, error) {
	c := &http.Client{Timeout: 3 * time.Second}
	if path == "/status" {
		return c.Get(fmt.Sprintf("http://127.0.0.1:%d%s", controlPort(), path))
	}
	return c.Post(fmt.Sprintf("http://127.0.0.1:%d%s", controlPort(), path), "text/plain", nil)
}

/* ===================== main ===================== */

func main() {
	bg := flag.Bool("background", false, "run the helper only")
	install := flag.Bool("install", false, "install for this user")
	uninstall := flag.Bool("uninstall", false, "uninstall")
	safe := flag.Bool("safe", false, "open Spotify with Lumen paused")
	status := flag.Bool("status", false, "show status")
	attach := flag.Int("attach", 0, "testing: load Lumen into DevTools port N")
	showVersion := flag.Bool("version", false, "print version")
	flag.Parse()

	if *showVersion {
		fmt.Println(version)
		return
	}
	if *status {
		r, err := askRunning("/status")
		if err != nil {
			fmt.Println("Lumen's helper isn't running.")
			return
		}
		io.Copy(os.Stdout, r.Body)
		return
	}
	setupLog()
	if *uninstall {
		askRunning("/quit")
		doUninstall()
		return
	}
	if *install {
		if err := doInstall(); err != nil {
			messageBox("Lumen", "Lumen couldn't be installed: "+err.Error())
			os.Exit(1)
		}
		return // the installed copy takes over
	}

	h := newHelper()
	h.safe = *safe
	if *attach > 0 {
		h.attachOnly = true
		h.port = *attach
	}
	if err := h.serveControl(); err != nil {
		// another helper is already running: ask it to open Spotify, then leave
		if !*bg {
			askRunning("/launch")
		}
		return
	}
	logf("Lumen launcher %s (%s) started", version, platformKey())
	os.Remove(func() string { e, _ := os.Executable(); return e + ".old" }())
	if !*bg && !h.attachOnly {
		h.launchReq <- true
	}

	// first update check right away (Lumen works from the built-in or stored copy meanwhile)
	every := 30 * time.Minute
	if s, err := strconv.Atoi(getenv("LUMEN_UPDATE_EVERY")); err == nil && s > 0 {
		every = time.Duration(s) * time.Second
	}
	updates := make(chan struct{}, 1)
	go func() {
		for {
			updates <- struct{}{}
			time.Sleep(every)
		}
	}()
	tick := time.NewTicker(1500 * time.Millisecond)
	for {
		select {
		case <-updates:
			h.checkUpdates()
		case <-tick.C:
			h.tick()
		}
	}
}
