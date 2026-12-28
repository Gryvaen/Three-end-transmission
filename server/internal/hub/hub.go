package hub

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

const (
	writeWait = 10 * time.Second
	// Phones open the system file picker on top of the browser tab. The tab is
	// frozen and cannot answer a ping, so a short deadline dropped the device
	// while the user was still choosing a file. Ten minutes covers a slow
	// browse of the gallery; a tab that actually died still leaves once this
	// elapses.
	pongWait = 10 * time.Minute
	// Keep mobile NAT mappings alive independently of the longer pong deadline.
	pingPeriod     = 30 * time.Second
	MaxMessageSize = 512 * 1024
	// MaxRecipients is the maximum number of recipients of a direct message.
	MaxRecipients = 16
	// sendBuffer is the capacity of each client's outgoing queue. Messages are
	// small, so a larger buffer costs little and absorbs bursts of presence and
	// chat broadcasts.
	sendBuffer = 256
	// deviceKeyBytes is the size of a browser device key (64 hex characters).
	deviceKeyBytes = 32
)

// slowClientRetryWindow and slowClientRetryDelay control retries when a client's
// send queue is momentarily full. Phones usually have higher latency and lower
// throughput than computers on the same LAN, and dropping them as soon as the
// buffer fills makes them disconnect and reconnect constantly. A client is only
// treated as gone if delivery keeps failing for the whole window.
// These are vars rather than consts so tests can use a shorter window.
var (
	slowClientRetryWindow = 3 * time.Second
	slowClientRetryDelay  = 150 * time.Millisecond
)

type Platform string

const (
	PlatformAndroid Platform = "android"
	PlatformWindows Platform = "windows"
	PlatformLinux   Platform = "linux"
	PlatformIOS     Platform = "ios"
	PlatformMacOS   Platform = "macos"
	PlatformUnknown Platform = "unknown"
)

type Device struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Platform Platform `json:"platform"`
	IP       string   `json:"ip"`
}

type MessagePayload struct {
	Kind    string    `json:"kind"`
	Content string    `json:"content,omitempty"`
	FileID  string    `json:"fileId,omitempty"`
	Meta    *FileMeta `json:"meta,omitempty"`
}

type FileMeta struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	Mime string `json:"mime"`
}

// ChatMessage is a chat message. An empty To means broadcast; otherwise it is
// delivered only to the devices in To and to the sender. The server fills in
// Recipients from To, so clients can show names even when a recipient is offline.
type ChatMessage struct {
	Type       string         `json:"type"`
	From       *Device        `json:"from,omitempty"`
	To         []string       `json:"to,omitempty"`
	Recipients []Device       `json:"recipients,omitempty"`
	Payload    MessagePayload `json:"payload,omitempty"`
	Timestamp  int64          `json:"timestamp,omitempty"`
}

// visibleTo reports whether the message belongs in deviceID's chat history.
func (m ChatMessage) visibleTo(deviceID string) bool {
	if len(m.To) == 0 || (m.From != nil && m.From.ID == deviceID) {
		return true
	}
	for _, id := range m.To {
		if id == deviceID {
			return true
		}
	}
	return false
}

type Client struct {
	hub    *Hub
	conn   *websocket.Conn
	send   chan []byte
	device Device
}

type Hub struct {
	mu         sync.RWMutex
	clients    map[*Client]bool
	history    []ChatMessage
	historyTTL time.Duration
	// known records every device seen, by ID, to fill in recipient names on
	// direct messages. LANs have few devices, so entries are never evicted.
	known map[string]Device
}

func New(historyTTL time.Duration) *Hub {
	return &Hub{
		clients:    make(map[*Client]bool),
		history:    make([]ChatMessage, 0, 64),
		historyTTL: historyTTL,
		known:      make(map[string]Device),
	}
}

// Register adds a new connection. Tabs in the same browser share a device ID and
// may be online at the same time, all receiving messages. Older connections with
// the same ID must not be kicked, or two tabs would keep kicking each other and
// reconnecting forever. The browser closes connections left over by a reload;
// abnormal disconnects are cleaned up by the ping/pong timeout.
func (h *Hub) Register(client *Client) {
	h.mu.Lock()
	h.clients[client] = true
	h.known[client.device.ID] = client.device
	h.mu.Unlock()

	h.sendWelcome(client)
	h.sendHistory(client)
	h.broadcastPresence()
	slog.Info("client joined", "name", client.device.Name, "ip", client.device.IP, "id", client.device.ID)
}

func (h *Hub) sendWelcome(client *Client) {
	client.enqueueJSON(welcomeMessage{
		Type:   "welcome",
		Device: client.device,
	})
}

func (h *Hub) sendHistory(client *Client) {
	cutoff := time.Now().Add(-h.historyTTL).Unix()
	var msgs []ChatMessage
	h.mu.RLock()
	for _, m := range h.history {
		if m.Timestamp >= cutoff && m.visibleTo(client.device.ID) {
			msgs = append(msgs, m)
		}
	}
	h.mu.RUnlock()

	if len(msgs) == 0 {
		return
	}

	client.enqueueJSON(historyMessage{
		Type:     "history",
		Messages: msgs,
	})
}

func (h *Hub) addToHistory(msg ChatMessage) {
	h.mu.Lock()
	defer h.mu.Unlock()

	cutoff := time.Now().Add(-h.historyTTL).Unix()
	kept := h.history[:0]
	for _, m := range h.history {
		if m.Timestamp >= cutoff {
			kept = append(kept, m)
		}
	}
	h.history = append(kept, msg)
}

func (h *Hub) Unregister(client *Client) {
	h.mu.Lock()
	_, ok := h.clients[client]
	if ok {
		delete(h.clients, client)
		close(client.send)
	}
	h.mu.Unlock()
	if !ok {
		return // already replaced by Register or unregistered
	}

	h.broadcastPresence()
	slog.Info("client left", "name", client.device.Name, "id", client.device.ID)
}

// ClientCount returns the number of online devices. Several tabs on one device
// count once.
func (h *Hub) ClientCount() int {
	return len(h.devices())
}

// devices returns the online devices, deduplicated by device ID so several
// tabs on one device count once.
func (h *Hub) devices() []Device {
	h.mu.RLock()
	defer h.mu.RUnlock()

	seen := make(map[string]struct{}, len(h.clients))
	list := make([]Device, 0, len(h.clients))
	for c := range h.clients {
		if _, dup := seen[c.device.ID]; dup {
			continue
		}
		seen[c.device.ID] = struct{}{}
		list = append(list, c.device)
	}
	return list
}

func (h *Hub) broadcastPresence() {
	body, err := json.Marshal(presenceMessage{
		Type:  "presence",
		Users: h.devices(),
	})
	if err != nil {
		return
	}
	h.broadcast(body)
}

// SendMessage broadcasts payload when to is empty, or delivers it only to the
// devices in to and to the sender.
func (h *Hub) SendMessage(from Device, to []string, payload MessagePayload) {
	msg := ChatMessage{
		Type:      "message",
		From:      &from,
		To:        to,
		Payload:   payload,
		Timestamp: time.Now().Unix(),
	}
	if len(to) > 0 {
		h.mu.RLock()
		for _, id := range to {
			if d, ok := h.known[id]; ok {
				msg.Recipients = append(msg.Recipients, d)
			} else {
				msg.Recipients = append(msg.Recipients, Device{ID: id})
			}
		}
		h.mu.RUnlock()
	}

	body, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.addToHistory(msg)
	h.deliver(body, func(c *Client) bool { return msg.visibleTo(c.device.ID) })
}

func (h *Hub) broadcast(message []byte) {
	h.deliver(message, nil)
}

// deliver sends message to every client for which filter returns true (all
// clients if filter is nil). Clients whose send queue is momentarily full are
// retried for a while and disconnected only if delivery still fails.
func (h *Hub) deliver(message []byte, filter func(*Client) bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	for client := range h.clients {
		if filter != nil && !filter(client) {
			continue
		}
		select {
		case client.send <- message:
		default:
			go h.deliverSlow(client, message)
		}
	}
}

// deliverSlow handles a client whose send queue is momentarily full. It retries
// delivery within slowClientRetryWindow, checking and sending under RLock each
// time so it cannot race with Unregister or Register closing the send channel.
// If the window expires without delivery, the client is treated as gone and
// disconnected.
func (h *Hub) deliverSlow(c *Client, message []byte) {
	deadline := time.Now().Add(slowClientRetryWindow)
	for time.Now().Before(deadline) {
		h.mu.RLock()
		if !h.clients[c] {
			h.mu.RUnlock()
			return // already went offline for another reason
		}
		select {
		case c.send <- message:
			h.mu.RUnlock()
			return
		default:
		}
		h.mu.RUnlock()
		time.Sleep(slowClientRetryDelay)
	}

	h.mu.RLock()
	stillThere := h.clients[c]
	h.mu.RUnlock()
	if stillThere {
		h.Unregister(c)
		_ = c.conn.Close()
	}
}

// DeviceID derives a device ID from the device key stored by the browser
// (64 hex characters), or returns a random ID if the key is invalid.
// Device IDs are broadcast to everyone in presence updates, while the key is
// known only to its device. Trusting a client-reported ID directly would let
// anyone impersonate another device and read its direct messages.
func DeviceID(key string) string {
	raw, err := hex.DecodeString(key)
	if err != nil || len(raw) != deviceKeyBytes {
		return uuid.New().String()
	}
	sum := sha256.Sum256(append([]byte("lanroom-device:"), raw...))
	id, _ := uuid.FromBytes(sum[:16])
	return id.String()
}

// NewClient creates a client. key is the device key persisted by the browser;
// the device ID is derived from it.
func NewClient(h *Hub, conn *websocket.Conn, key, name string, platform Platform, ip string) *Client {
	id := DeviceID(key)
	if name == "" {
		name = "匿名设备"
	}
	if ip == "" {
		ip = "未知"
	}
	return &Client{
		hub:  h,
		conn: conn,
		send: make(chan []byte, sendBuffer),
		device: Device{
			ID:       id,
			Name:     name,
			Platform: platform,
			IP:       ip,
		},
	}
}

// enqueueJSON sends v to this client only. It holds the read lock to confirm
// the client is still online, so it never writes to a closed send channel.
func (c *Client) enqueueJSON(v any) {
	body, err := json.Marshal(v)
	if err != nil {
		return
	}
	c.hub.mu.RLock()
	defer c.hub.mu.RUnlock()
	if !c.hub.clients[c] {
		return
	}
	select {
	case c.send <- body:
	default:
	}
}

func (c *Client) ReadPump() {
	defer func() {
		c.hub.Unregister(c)
		_ = c.conn.Close()
	}()

	c.conn.SetReadLimit(MaxMessageSize)
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			break
		}

		var incoming ChatMessage
		if err := json.Unmarshal(data, &incoming); err != nil {
			continue
		}
		if incoming.Type != "message" {
			continue
		}
		if incoming.Payload.Kind == "" {
			continue
		}

		to, ok := sanitizeRecipients(incoming.To, c.device.ID)
		if !ok {
			continue // recipients given but none valid: drop rather than broadcast
		}
		c.hub.SendMessage(c.device, to, incoming.Payload)
	}
}

func (c *Client) WritePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		_ = c.conn.Close()
	}()

	for {
		select {
		case message, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				_ = c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}

			w, err := c.conn.NextWriter(websocket.TextMessage)
			if err != nil {
				return
			}
			if _, err := w.Write(message); err != nil {
				return
			}
			if err := w.Close(); err != nil {
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

// sanitizeRecipients normalizes recipient IDs: it removes duplicates and self,
// validates UUIDs and limits the count. The second result is false when a
// direct message was requested but no recipient is valid.
func sanitizeRecipients(raw []string, self string) ([]string, bool) {
	if len(raw) == 0 {
		return nil, true
	}
	seen := make(map[string]struct{}, len(raw))
	var out []string
	for _, id := range raw {
		parsed, err := uuid.Parse(id)
		if err != nil {
			continue
		}
		id = parsed.String()
		if id == self {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
		if len(out) == MaxRecipients {
			break
		}
	}
	return out, len(out) > 0
}
