package hub

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

// dialTestConn opens a real WebSocket connection. It only serves as the conn
// that deliverSlow closes when it gives up; the tests ignore its traffic.
func dialTestConn(t *testing.T) *websocket.Conn {
	t.Helper()
	var upgrader websocket.Upgrader
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = upgrader.Upgrade(w, r, nil)
	}))
	t.Cleanup(ts.Close)

	u := "ws" + strings.TrimPrefix(ts.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(u, nil)
	if err != nil {
		t.Fatalf("dial test conn: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// newTestClient bypasses Register (no real handshake or welcome) and attaches
// a Client with a send buffer of the given size directly to the Hub, so tests
// can fill the buffer precisely.
func newTestClient(t *testing.T, h *Hub, buf int) *Client {
	t.Helper()
	c := &Client{
		hub:    h,
		conn:   dialTestConn(t),
		send:   make(chan []byte, buf),
		device: Device{ID: "11111111-1111-1111-1111-111111111111"},
	}
	h.mu.Lock()
	h.clients[c] = true
	h.mu.Unlock()
	return c
}

func withRetryTiming(window, delay time.Duration) func() {
	origWindow, origDelay := slowClientRetryWindow, slowClientRetryDelay
	slowClientRetryWindow, slowClientRetryDelay = window, delay
	return func() { slowClientRetryWindow, slowClientRetryDelay = origWindow, origDelay }
}

// A momentarily full send queue must not disconnect the client at once. That
// was the root cause of phones (higher latency, lower throughput than computers
// on the same LAN) repeatedly dropping and reconnecting: deliver kicked them as
// soon as the buffer filled.
func TestDeliverSlowClientRecoversWithinRetryWindow(t *testing.T) {
	defer withRetryTiming(500*time.Millisecond, 10*time.Millisecond)()

	h := New(time.Minute)
	c := newTestClient(t, h, 1)
	c.send <- []byte("first") // fill the buffer of capacity 1

	h.broadcast([]byte("second")) // buffer full: should retry via deliverSlow, not disconnect

	time.Sleep(50 * time.Millisecond)
	h.mu.RLock()
	_, stillThere := h.clients[c]
	h.mu.RUnlock()
	if !stillThere {
		t.Fatal("client should not be disconnected immediately when its send buffer is briefly full")
	}

	<-c.send // drain the filler so deliverSlow can deliver

	select {
	case msg := <-c.send:
		if string(msg) != "second" {
			t.Fatalf("expected retried broadcast, got %q", msg)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("deliverSlow did not retry delivery after the buffer drained")
	}

	h.mu.RLock()
	_, stillThere = h.clients[c]
	h.mu.RUnlock()
	if !stillThere {
		t.Fatal("client should still be registered after a successful retry")
	}
}

// A client that cannot drain its queue for the whole retry window (really gone
// or stuck) must still be disconnected, or slow clients would hold server
// resources forever.
func TestDeliverSlowClientDisconnectsAfterRetryWindow(t *testing.T) {
	defer withRetryTiming(200*time.Millisecond, 10*time.Millisecond)()

	h := New(time.Minute)
	c := newTestClient(t, h, 1)
	c.send <- []byte("first") // fill the buffer and never drain it

	h.broadcast([]byte("second"))

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		h.mu.RLock()
		_, stillThere := h.clients[c]
		h.mu.RUnlock()
		if !stillThere {
			return // pass: client disconnected after the retry window
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("client stuck with a permanently full send buffer should eventually be disconnected")
}

func TestDeviceIDFromKey(t *testing.T) {
	key := strings.Repeat("ab", 32)
	id := DeviceID(key)
	if _, err := uuid.Parse(id); err != nil {
		t.Fatalf("not a uuid: %q", id)
	}
	if DeviceID(key) != id || DeviceID(strings.ToUpper(key)) != id {
		t.Fatal("same key must map to the same device ID")
	}
	// Using the public device ID as a key must not yield the same ID
	if DeviceID(strings.ReplaceAll(id, "-", "")) == id {
		t.Fatal("device ID must not be usable as its own key")
	}
	for _, bad := range []string{"", "xyz", id, strings.Repeat("a", 63)} {
		if a, b := DeviceID(bad), DeviceID(bad); a == b {
			t.Fatalf("invalid key %q should get a fresh random ID", bad)
		}
	}
}
