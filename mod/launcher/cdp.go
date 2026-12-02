package main

// A small Chrome DevTools Protocol client: just enough to load Lumen into Spotify's page.
// Spotify's desktop app is built on Chromium; started with --remote-debugging-port it accepts
// these connections from this computer only (we also pass --remote-debugging-address=127.0.0.1).

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

type target struct {
	ID    string `json:"id"`
	Type  string `json:"type"`
	Title string `json:"title"`
	URL   string `json:"url"`
	WSURL string `json:"webSocketDebuggerUrl"`
}

var httpc = &http.Client{Timeout: 4 * time.Second}

// Spotify's app page: https://xpui.app.spotify.com/index.html on desktop, open.spotify.com on the web.
// LUMEN_TARGET (a regular expression) overrides this for tests.
func targetPattern() *regexp.Regexp {
	if p := getenv("LUMEN_TARGET"); p != "" {
		return regexp.MustCompile(p)
	}
	return regexp.MustCompile(`^https://(xpui\.app\.spotify\.com|open\.spotify\.com)/`)
}

func findTarget(port int) (*target, error) {
	resp, err := httpc.Get(fmt.Sprintf("http://127.0.0.1:%d/json/list", port))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var list []target
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		return nil, err
	}
	re := targetPattern()
	for i := range list {
		t := &list[i]
		if t.Type == "page" && t.WSURL != "" && re.MatchString(t.URL) {
			return t, nil
		}
	}
	return nil, errors.New("Spotify's page isn't open yet")
}

func portOpen(port int) bool {
	resp, err := httpc.Get(fmt.Sprintf("http://127.0.0.1:%d/json/version", port))
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

type cdpConn struct {
	ws      *websocket.Conn
	nextID  int64
	mu      sync.Mutex // serialises writes
	pending sync.Map   // id -> chan json.RawMessage
	events  chan cdpEvent
	closed  chan struct{}
	once    sync.Once
}

type cdpEvent struct {
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type cdpMsg struct {
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func dialCDP(wsURL string) (*cdpConn, error) {
	d := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
	ws, _, err := d.Dial(wsURL, nil) // no Origin header, so no --remote-allow-origins is needed
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(64 << 20)
	c := &cdpConn{ws: ws, events: make(chan cdpEvent, 64), closed: make(chan struct{})}
	go c.readLoop()
	return c, nil
}

func (c *cdpConn) readLoop() {
	defer c.Close()
	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			return
		}
		var m cdpMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		if m.ID != 0 {
			if ch, ok := c.pending.LoadAndDelete(m.ID); ok {
				if m.Error != nil {
					b, _ := json.Marshal(map[string]string{"__error": m.Error.Message})
					ch.(chan json.RawMessage) <- b
				} else {
					ch.(chan json.RawMessage) <- m.Result
				}
			}
			continue
		}
		if m.Method != "" {
			select {
			case c.events <- cdpEvent{m.Method, m.Params}:
			default: // nobody listening fast enough: drop (events are advisory)
			}
		}
	}
}

func (c *cdpConn) Close() {
	c.once.Do(func() { close(c.closed); c.ws.Close() })
}

func (c *cdpConn) Call(method string, params any) (json.RawMessage, error) {
	id := atomic.AddInt64(&c.nextID, 1)
	ch := make(chan json.RawMessage, 1)
	c.pending.Store(id, ch)
	msg, _ := json.Marshal(map[string]any{"id": id, "method": method, "params": params})
	c.mu.Lock()
	c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	err := c.ws.WriteMessage(websocket.TextMessage, msg)
	c.mu.Unlock()
	if err != nil {
		c.pending.Delete(id)
		return nil, err
	}
	select {
	case r := <-ch:
		if strings.HasPrefix(string(r), `{"__error"`) {
			var e map[string]string
			json.Unmarshal(r, &e)
			return nil, fmt.Errorf("%s: %s", method, e["__error"])
		}
		return r, nil
	case <-c.closed:
		return nil, errors.New("connection to Spotify closed")
	case <-time.After(20 * time.Second):
		c.pending.Delete(id)
		return nil, fmt.Errorf("%s: no answer from Spotify", method)
	}
}

// Evaluate runs JavaScript in the page and returns the value (as JSON).
func (c *cdpConn) Evaluate(expr string) (json.RawMessage, error) {
	r, err := c.Call("Runtime.evaluate", map[string]any{"expression": expr, "returnByValue": true, "awaitPromise": true})
	if err != nil {
		return nil, err
	}
	var out struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		Exception *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	json.Unmarshal(r, &out)
	if out.Exception != nil {
		return nil, fmt.Errorf("page error: %s", out.Exception.Text)
	}
	return out.Result.Value, nil
}
