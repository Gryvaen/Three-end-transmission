package server

import (
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"
)

const (
	sessionCookie  = "lanroom_session"
	sessionTTL     = 30 * 24 * time.Hour
	authFailLimit  = 5
	authFailWindow = time.Minute
)

// authState implements the room PIN (LANROOM_PIN). An empty pin disables it and
// lets every request through. Sessions live only in memory, so devices must
// enter the PIN again after the hub restarts.
type authState struct {
	pin     string
	proxies proxyTrust

	mu       sync.Mutex
	sessions map[string]time.Time // token -> expiry
	fails    map[string]failWindow
}

type failWindow struct {
	count int
	start time.Time
}

func newAuthState(pin string, proxies proxyTrust) *authState {
	return &authState{
		pin:      pin,
		proxies:  proxies,
		sessions: make(map[string]time.Time),
		fails:    make(map[string]failWindow),
	}
}

func (a *authState) enabled() bool {
	return a.pin != ""
}

func (a *authState) authorized(r *http.Request) bool {
	if !a.enabled() {
		return true
	}
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	exp, ok := a.sessions[c.Value]
	return ok && time.Now().Before(exp)
}

// requireAuth rejects unauthenticated requests when a PIN is set.
func (a *authState) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			http.Error(w, "pin required", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

// handleAuth handles POST /api/auth {pin} and issues a session cookie when the
// PIN is correct.
func (a *authState) handleAuth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !a.enabled() {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	// Rate-limit by the real client address. Behind a reverse proxy every TCP peer
	// is the proxy, so only forwarding headers from trusted proxies count;
	// headers forged by the client are ignored.
	peer := a.proxies.rawClientIP(r)
	if a.tooManyFails(peer) {
		http.Error(w, "too many attempts, retry later", http.StatusTooManyRequests)
		return
	}

	var req struct {
		PIN string `json:"pin"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if subtle.ConstantTimeCompare([]byte(req.PIN), []byte(a.pin)) != 1 {
		a.recordFail(peer)
		http.Error(w, "wrong pin", http.StatusUnauthorized)
		return
	}

	token, err := randomID()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	a.mu.Lock()
	a.sessions[token] = time.Now().Add(sessionTTL)
	delete(a.fails, peer)
	a.mu.Unlock()

	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true,
		Secure:   a.proxies.isHTTPS(r),
		SameSite: http.SameSiteLaxMode,
	})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *authState) tooManyFails(peer string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	f, ok := a.fails[peer]
	if !ok {
		return false
	}
	if time.Since(f.start) > authFailWindow {
		delete(a.fails, peer)
		return false
	}
	return f.count >= authFailLimit
}

func (a *authState) recordFail(peer string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	f := a.fails[peer]
	if f.count == 0 || time.Since(f.start) > authFailWindow {
		f = failWindow{start: time.Now()}
	}
	f.count++
	a.fails[peer] = f
}

// prune drops expired sessions and failure records. It is called by the
// periodic cleanup task.
func (a *authState) prune() {
	now := time.Now()
	a.mu.Lock()
	defer a.mu.Unlock()
	for token, exp := range a.sessions {
		if now.After(exp) {
			delete(a.sessions, token)
		}
	}
	for peer, f := range a.fails {
		if now.Sub(f.start) > authFailWindow {
			delete(a.fails, peer)
		}
	}
}
