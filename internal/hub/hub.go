package hub

import (
	"cmp"
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"sync"
	"time"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/version"
)

// Keep voice membership across brief background pauses, sleep and network blips.
const Grace = 5 * time.Minute

// Brief delay before marking a dropped member as reconnecting so normal page
// reloads, hot restarts, and device takeovers do not flicker.
const ReconnectDelay = 3 * time.Second

// Allow a newly joined member time to establish their media connection before
// reconciliation treats missing LiveKit presence as disconnected.
const MediaConnectGrace = 15 * time.Second

// No field is left out when empty: pages merge updates into what they have, so a
// flag that is missing would stay set there.
type Presence struct {
	store.User
	ChannelID    string `json:"channel_id"`
	Mic          bool   `json:"mic"`
	Snd          bool   `json:"snd"`
	Temp         bool   `json:"temp"`
	Away         bool   `json:"away"`
	Reconnecting bool   `json:"reconnecting"`
	MS           int    `json:"ms"`
	RouteID      string `json:"route_id"`
}

type Snapshot struct {
	BuildID  string                     `json:"build_id"`
	Me       store.User                 `json:"me"`
	Channels []store.Channel            `json:"channels"`
	Members  []Presence                 `json:"members"`
	Settings store.Settings             `json:"settings"`
	Logs     map[string][]store.RoomLog `json:"logs"`
	// The call one is in is on no other device that is still connected: a page just opened may go on with it.
	CallFree bool `json:"call_free"`
}

type Peer struct {
	sessionID string
	Events    chan []byte
	Done      chan struct{}
	userID    string
}

type member struct {
	owner string
	Presence
	peers        map[*Peer]bool
	timer        *time.Timer
	wsTimer      *time.Timer
	mediaTimer   *time.Timer
	wsLost       bool
	mediaSeen    bool
	mediaLost    bool
	joinedAt     time.Time
	lastRTT      time.Time
	lastTimeline time.Time
	expires      time.Time
}

func stopTimer(t **time.Timer) {
	if *t != nil {
		(*t).Stop()
		*t = nil
	}
}

type mediaKey struct {
	room, id string
}

// The mutex orders commits, membership changes, snapshots and event delivery.
// A slow connection must never block other members.
type Hub struct {
	mu               sync.Mutex
	db               store.Store
	backend          media.Backend
	ctx              context.Context
	cancel           context.CancelFunc
	members          map[string]*member
	channels         map[string]store.Channel
	settings         store.Settings
	limiter          access.Limiter
	timelineRevision uint64
	mediaPending     map[mediaKey]bool
	mediaRunning     map[mediaKey]bool
}

func New(parent context.Context, db store.Store, backend media.Backend) (*Hub, error) {
	channels, settings, err := db.Load()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	h := &Hub{
		db: db, backend: backend, ctx: ctx, cancel: cancel,
		members: map[string]*member{}, channels: map[string]store.Channel{}, settings: settings,
		mediaPending: map[mediaKey]bool{}, mediaRunning: map[mediaKey]bool{},
	}
	for _, c := range channels {
		h.channels[c.ID] = c
	}
	go h.reconcile()
	go h.expireTimeline()
	return h, nil
}

func (h *Hub) Close() {
	h.cancel()
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, m := range h.members {
		stopTimer(&m.timer)
		stopTimer(&m.wsTimer)
		stopTimer(&m.mediaTimer)
		for p := range m.peers {
			close(p.Done)
		}
	}
	clear(h.members)
}

func (h *Hub) Channels() []store.Channel {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.tree()
}

func (h *Hub) tree() []store.Channel {
	cs := make([]store.Channel, 0, len(h.channels))
	for _, c := range h.channels {
		cs = append(cs, c)
	}
	slices.SortFunc(cs, func(a, b store.Channel) int {
		if a.Position == b.Position {
			return cmp.Compare(a.ID, b.ID)
		}
		return cmp.Compare(a.Position, b.Position)
	})
	return cs
}

func (h *Hub) list() []Presence {
	ps := make([]Presence, 0, len(h.members))
	for _, m := range h.members {
		ps = append(ps, m.Presence)
	}
	slices.SortFunc(ps, func(a, b Presence) int { return cmp.Compare(a.ID, b.ID) })
	return ps
}

func (h *Hub) State(u store.User) Snapshot {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.snapshot(u)
}

func (h *Hub) snapshot(u store.User) Snapshot {
	return Snapshot{BuildID: version.BuildID, Me: u, Channels: h.tree(), Members: h.list(), Settings: h.settings, Logs: map[string][]store.RoomLog{}}
}

func (h *Hub) canRead(userID, id string) bool {
	c, ok := h.channels[id]
	m := h.members[userID]
	return ok && (!c.Locked || m != nil && m.ChannelID == id)
}

func (h *Hub) readableRoom(u store.User, id string) (bool, error) {
	if err := access.Check(u, access.Channel, id); err != nil {
		return false, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.channels[id].Type != store.Voice {
		return false, fault.NotFound
	}
	return h.canRead(u.ID, id), nil
}

func (h *Hub) Logs(u store.User, id string) ([]store.RoomLog, error) {
	allowed, err := h.readableRoom(u, id)
	if err != nil || !allowed {
		return []store.RoomLog{}, err
	}
	logs, err := h.db.Logs(id)
	if err != nil {
		return nil, err
	}
	// A member may leave or a room may be locked while SQLite is reading.
	if allowed, err = h.readableRoom(u, id); err != nil || !allowed {
		return []store.RoomLog{}, err
	}
	return logs, nil
}

func (h *Hub) ensure(u store.User) *member {
	u.SessionID = ""
	m := h.members[u.ID]
	if m == nil {
		m = &member{Presence: Presence{User: u, Mic: true, Snd: true, RouteID: h.settings.DefaultRoute}, peers: map[*Peer]bool{}}
		h.members[u.ID] = m
	}
	return m
}

func (h *Hub) Connect(u store.User) (*Peer, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ctx.Err() != nil {
		return nil, fault.Unavailable
	}
	if err := access.Check(u, access.Channel, ""); err != nil {
		return nil, err
	}
	if err := h.active(u); err != nil {
		return nil, err
	}
	_, online := h.members[u.ID]
	m := h.ensure(u)
	stopTimer(&m.timer)
	m.expires = time.Time{}
	stopTimer(&m.wsTimer)
	wsCleared := m.wsLost
	m.wsLost = false
	m.Reconnecting = m.ChannelID != "" && m.mediaLost
	p := &Peer{sessionID: u.SessionID, Events: make(chan []byte, 64), Done: make(chan struct{}), userID: u.ID}
	state := h.snapshot(m.User)
	state.CallFree = m.free(u.SessionID)
	p.Events <- event("snapshot", state)
	if !online || wsCleared {
		h.presence(m)
	}
	m.peers[p] = true
	return p, nil
}

// free says whether session may go on with the call without taking it from another device.
// Pages of one session settle it among themselves.
func (m *member) free(session string) bool {
	if m.ChannelID == "" {
		return false
	}
	if m.owner != session {
		for p := range m.peers {
			if p.sessionID == m.owner {
				return false
			}
		}
	}
	return true
}

func (h *Hub) Disconnect(p *Peer) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if m := h.members[p.userID]; m != nil && m.peers[p] {
		h.drop(m, p)
	}
}

func (h *Hub) drop(m *member, p *Peer) {
	delete(m.peers, p)
	close(p.Done)
	h.expireLater(m)
}

func (h *Hub) syncReconnecting(m *member) {
	next := m.wsLost || (m.ChannelID != "" && m.mediaLost)
	if m.Reconnecting == next {
		return
	}
	m.Reconnecting = next
	h.presence(m)
}

func (h *Hub) expireLater(m *member) {
	if len(m.peers) != 0 {
		return
	}
	if m.timer == nil {
		var timer *time.Timer
		if m.expires.IsZero() {
			m.expires = time.Now().Add(Grace)
		}
		timer = time.AfterFunc(time.Until(m.expires), func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.members[m.ID] == m && m.timer == timer {
				h.offline(m)
			}
		})
		m.timer = timer
	}
	if !m.wsLost && m.wsTimer == nil {
		var wt *time.Timer
		wt = time.AfterFunc(ReconnectDelay, func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.members[m.ID] == m && m.wsTimer == wt && len(m.peers) == 0 {
				m.wsTimer = nil
				m.wsLost = true
				h.syncReconnecting(m)
			}
		})
		m.wsTimer = wt
	}
}

func (h *Hub) offline(m *member) {
	delete(h.members, m.ID)
	stopTimer(&m.timer)
	stopTimer(&m.wsTimer)
	stopTimer(&m.mediaTimer)
	for p := range m.peers {
		close(p.Done)
	}
	if m.ChannelID != "" {
		logs := []store.RoomLog{entry(m.User, m.ChannelID, "leave", "离开了频道")}
		if err := h.db.Apply(store.Change{Logs: logs}); err != nil {
			slog.Error("record disconnect", "error", err)
		} else {
			h.logEvents(logs)
		}
		h.detach(m)
	}
	h.broadcast("presence.updated", h.list())
}

func (h *Hub) RTT(p *Peer, ms int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[p.userID]
	if m == nil || !m.peers[p] || ms < 0 || ms > 60000 {
		return
	}
	// Compare against the last published sample, shared across tabs.
	now := time.Now()
	if !m.lastRTT.IsZero() && (now.Sub(m.lastRTT) < 10*time.Second || max(ms-m.MS, m.MS-ms) < 5) {
		return
	}
	m.MS, m.lastRTT = ms, now
	h.presence(m)
}

func event(op string, data any) []byte {
	b, _ := json.Marshal(map[string]any{"op": op, "data": data})
	return b
}

func (h *Hub) send(m *member, b []byte) {
	for p := range m.peers {
		select {
		case p.Events <- b:
		default:
			h.drop(m, p)
		}
	}
}

func (h *Hub) broadcast(op string, data any) {
	b := event(op, data)
	for _, m := range h.members {
		h.send(m, b)
	}
}

func (h *Hub) presence(m *member) { h.broadcast("presence.updated", m.Presence) }

func entry(u store.User, id, kind, text string) store.RoomLog {
	return store.RoomLog{ChannelID: id, Kind: kind, Text: text, UserID: u.ID, UserName: u.Name, UserAvatar: u.Avatar, CreatedAt: time.Now().Unix(), Meta: map[string]any{}}
}

func (h *Hub) roomEvent(id, op string, data any) {
	b := event(op, data)
	for _, m := range h.members {
		if h.canRead(m.ID, id) {
			h.send(m, b)
		}
	}
}

func (h *Hub) logEvents(logs []store.RoomLog) {
	for _, e := range logs {
		h.roomEvent(e.ChannelID, "log.appended", e)
	}
}

func (h *Hub) Permission(room, id string) media.Permission {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.permissionLocked(room, id)
}

func (h *Hub) permissionLocked(room, id string) media.Permission {
	m := h.members[id]
	if m == nil || m.ChannelID == "" || room != "ch_"+m.ChannelID || access.Check(m.User, access.Channel, m.ChannelID) != nil {
		return media.Absent
	}
	return permission(m)
}

func permission(m *member) media.Permission {
	if access.Check(m.User, access.Speak, m.ChannelID) != nil {
		return media.Listen
	}
	return media.Publish
}

// Serialize media updates per (room, member) and coalesce intermediate changes
// so rapid channel switches or gag toggles cannot arrive out of order at LiveKit.
func (h *Hub) updateMedia(channel, id string) {
	key := mediaKey{room: "ch_" + channel, id: id}
	h.mediaPending[key] = true
	if h.mediaRunning[key] {
		return
	}
	h.mediaRunning[key] = true
	go h.drainMedia(key)
}

func (h *Hub) drainMedia(key mediaKey) {
	for {
		h.mu.Lock()
		if !h.mediaPending[key] || h.ctx.Err() != nil {
			delete(h.mediaPending, key)
			delete(h.mediaRunning, key)
			h.mu.Unlock()
			return
		}
		delete(h.mediaPending, key)
		perm := h.permissionLocked(key.room, key.id)
		h.mu.Unlock()
		if err := h.backend.Set(h.ctx, key.room, key.id, perm); err != nil && h.ctx.Err() == nil {
			slog.Warn("update LiveKit member", "error", err)
		}
	}
}

func (h *Hub) MediaJoined(room, id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[id]
	if m == nil || m.ChannelID == "" || room != "ch_"+m.ChannelID {
		return
	}
	stopTimer(&m.mediaTimer)
	m.mediaSeen = true
	m.mediaLost = false
	h.syncReconnecting(m)
}

func (h *Hub) MediaLeft(room, id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[id]
	if m == nil || m.ChannelID == "" || room != "ch_"+m.ChannelID {
		return
	}
	if m.mediaLost || m.mediaTimer != nil {
		return
	}
	channel := m.ChannelID
	var mt *time.Timer
	mt = time.AfterFunc(ReconnectDelay, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.members[m.ID] == m && m.mediaTimer == mt && m.ChannelID == channel {
			m.mediaTimer = nil
			m.mediaLost = true
			h.syncReconnecting(m)
		}
	})
	m.mediaTimer = mt
}

func (h *Hub) MediaSnapshot(active map[string]map[string]bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	for _, m := range h.members {
		if m.ChannelID == "" {
			continue
		}
		if active["ch_"+m.ChannelID][m.ID] {
			stopTimer(&m.mediaTimer)
			m.mediaSeen = true
			m.mediaLost = false
			h.syncReconnecting(m)
			continue
		}
		if m.mediaSeen || (!m.joinedAt.IsZero() && now.Sub(m.joinedAt) >= MediaConnectGrace) {
			stopTimer(&m.mediaTimer)
			m.mediaLost = true
			h.syncReconnecting(m)
		}
	}
}

func (h *Hub) reconcile() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-h.ctx.Done():
			return
		case <-ticker.C:
			if err := h.backend.Reconcile(h.ctx, h); err != nil && h.ctx.Err() == nil {
				slog.Warn("reconcile LiveKit", "error", err)
			}
		}
	}
}
