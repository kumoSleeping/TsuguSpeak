package hub

import (
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
)

type JoinRequest struct {
	ChannelID string `json:"channel_id"`
	Password  string `json:"password"`
	RouteID   string `json:"route_id"`
}

type Joined struct {
	media.Ticket
	Room    string        `json:"room_name"`
	Kbps    int           `json:"effective_kbps"`
	Channel store.Channel `json:"channel"`
}

func (h *Hub) route(preferred, requested string) (store.Route, error) {
	find := func(id string) (store.Route, bool) {
		for _, r := range h.settings.Routes {
			if r.ID == id && r.Enabled {
				return r, true
			}
		}
		return store.Route{}, false
	}
	if requested != "" {
		if r, ok := find(requested); ok {
			return r, nil
		}
		return store.Route{}, fault.RouteUnavailable
	}
	if r, ok := find(preferred); ok {
		return r, nil
	}
	if r, ok := find(h.settings.DefaultRoute); ok {
		return r, nil
	}
	return store.Route{}, fault.RouteUnavailable
}

func (h *Hub) ticket(m *member, c store.Channel, r store.Route, origin string) Joined {
	room := "ch_" + c.ID
	return Joined{h.backend.Ticket(m.User, room, r.LiveKitURL, origin, permission(m)), room, min(c.Bitrate, h.settings.BitrateCap), c}
}

func (h *Hub) Refresh(u store.User, channel, origin string) (Joined, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[u.ID]
	if m == nil || m.ChannelID == "" || channel != "" && channel != m.ChannelID {
		return Joined{}, fault.NotJoined
	}
	if err := access.Check(m.User, access.Channel, m.ChannelID); err != nil {
		return Joined{}, err
	}
	r, err := h.route(m.RouteID, "")
	if err != nil {
		return Joined{}, err
	}
	if err = h.active(u); err != nil {
		return Joined{}, err
	}
	m.owner = u.SessionID
	return h.ticket(m, h.channels[m.ChannelID], r, origin), nil
}

func (h *Hub) Join(u store.User, q JoinRequest, remote, origin string) (Joined, error) {
	if len(q.Password) > 1024 {
		return Joined{}, fault.BadInput
	}
	if err := access.Check(u, access.Channel, q.ChannelID); err != nil {
		return Joined{}, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.channels[q.ChannelID]
	if !ok || c.Type != store.Voice {
		return Joined{}, fault.NotFound
	}
	m := h.members[u.ID]
	var save *store.Pass
	if c.Locked && (m == nil || m.ChannelID != c.ID) && access.Check(u, access.Admin, c.ID) != nil {
		pass := store.Pass{ChannelID: c.ID, UserID: u.ID, Version: c.PassVersion}
		known, err := h.db.Remembered(pass)
		if err != nil {
			return Joined{}, err
		}
		if !known {
			h.mu.Unlock()
			err = h.limiter.Verify(u.ID, remote, q.Password, func(password string) bool { return access.Matches(c.PasswordHash, password) })
			h.mu.Lock()
			if err != nil {
				return Joined{}, err
			}
			// The channel may have changed during PBKDF2.
			c, ok = h.channels[q.ChannelID]
			if !ok || c.PassVersion != pass.Version {
				return Joined{}, fault.WrongPassword
			}
			save = &pass
		}
	}
	r, err := h.route(c.RouteID, q.RouteID)
	if err != nil {
		return Joined{}, err
	}
	if err = h.active(u); err != nil {
		return Joined{}, err
	}
	_, online := h.members[u.ID]
	m = h.ensure(u)
	if err = h.transfer(m, c, r.ID, u, save); err != nil {
		if !online {
			delete(h.members, u.ID)
		}
		return Joined{}, err
	}
	m.owner = u.SessionID
	h.expireLater(m)
	return h.ticket(m, c, r, origin), nil
}

func (h *Hub) Move(actor store.User, id, target string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[id]
	if m == nil || m.ChannelID == "" {
		return fault.NotJoined
	}
	if actor.ID != id {
		if err := h.protectMaster(id); err != nil {
			return err
		}
	}
	c, ok := h.channels[target]
	if !ok || c.Type != store.Voice {
		return fault.NotFound
	}
	need := access.Member
	if c.Locked {
		need = access.Admin
	}
	if err := access.Check(actor, need, target); err != nil {
		return err
	}
	if err := access.Check(m.User, access.Channel, target); err != nil {
		return err
	}
	if m.ChannelID == target {
		return nil
	}
	r, err := h.route(c.RouteID, "")
	if err != nil {
		return err
	}
	if err = h.transfer(m, c, r.ID, actor, nil); err != nil {
		return err
	}
	h.force(m, actor)
	return nil
}

func (h *Hub) force(m *member, actor store.User) {
	h.send(m, event("force.move", map[string]string{"channel_id": m.ChannelID, "by_name": actor.Name}))
}

func (h *Hub) transfer(m *member, c store.Channel, route string, actor store.User, save *store.Pass) error {
	old := m.ChannelID
	if old == c.ID {
		if m.RouteID != route {
			m.RouteID = route
			h.presence(m)
		}
		return nil
	}
	count := 0
	for _, other := range h.members {
		if other.ChannelID == c.ID {
			count++
		}
	}
	if c.MaxUsers > 0 && count >= c.MaxUsers {
		return fault.ChannelFull
	}
	var logs []store.RoomLog
	if old != "" {
		move := entry(m.User, old, "move", "移至 "+c.Name)
		move.Meta = map[string]any{"by_id": actor.ID, "by_name": actor.Name, "target_channel_id": c.ID}
		logs = append(logs, move)
	}
	join := entry(m.User, c.ID, "join", "加入了频道")
	if old != "" {
		join.Meta = map[string]any{"from": old, "by_name": actor.Name}
		join.Text = "来自 " + h.channels[old].Name
	}
	logs = append(logs, join)
	if err := h.db.Apply(store.Change{Pass: save, Logs: logs}); err != nil {
		return err
	}
	m.endTemporary()
	stopTimer(&m.mediaTimer)
	m.mediaSeen, m.mediaLost = false, false
	m.joinedAt = time.Now()
	m.ChannelID, m.RouteID, m.Away = c.ID, route, c.AFK
	m.Reconnecting = m.wsLost
	if old != "" {
		h.updateMedia(old, m.ID)
	}
	h.presence(m)
	h.logEvents(logs)
	return nil
}

func (h *Hub) Leave(u store.User, id string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if id != "" {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return err
		}
		if err := h.protectMaster(id); err != nil {
			return err
		}
	} else {
		id = u.ID
	}
	m := h.members[id]
	if m == nil || m.ChannelID == "" {
		return nil
	}
	e := entry(m.User, m.ChannelID, "leave", "离开了频道")
	if u.ID != id {
		e.Text = "被 " + u.Name + " 移出频道"
		e.Meta["by_id"] = u.ID
	}
	logs := []store.RoomLog{e}
	if err := h.db.Apply(store.Change{Logs: logs}); err != nil {
		return err
	}
	h.logEvents(logs)
	h.detach(m)
	if u.ID != id {
		h.force(m, u)
	}
	h.presence(m)
	return nil
}

func (h *Hub) detach(m *member) {
	h.updateMedia(m.ChannelID, m.ID)
	m.endTemporary()
	stopTimer(&m.mediaTimer)
	m.mediaSeen, m.mediaLost = false, false
	m.joinedAt = time.Time{}
	m.owner = ""
	m.ChannelID, m.Away = "", false
	m.Reconnecting = m.wsLost
}

func (m *member) endTemporary() {
	if m.Temp {
		m.Mic, m.Temp = false, false
	}
}

type Mute struct {
	Mic  *bool `json:"mic"`
	Snd  *bool `json:"snd"`
	Temp *bool `json:"temp"`
}

func (h *Hub) Mute(u store.User, q Mute) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[u.ID]
	if m == nil {
		return fault.NotJoined
	}
	before := m.Presence
	if q.Mic != nil {
		m.Mic = *q.Mic
	}
	if q.Snd != nil {
		m.Snd = *q.Snd
	}
	if q.Temp != nil {
		m.Temp = *q.Temp
	}
	if permission(m) == media.Listen {
		m.Mic, m.Temp = false, false
	}
	if m.ChannelID == "" {
		m.endTemporary()
	}
	if before != m.Presence {
		h.presence(m)
	}
	return nil
}

func (h *Hub) Gag(actor store.User, id string, gagged bool) error {
	if err := access.Check(actor, access.Admin, ""); err != nil {
		return err
	}
	if actor.ID == id {
		return fault.Forbidden
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[id]
	if m == nil {
		return fault.NotFound
	}
	if err := h.protectMaster(id); err != nil {
		return err
	}
	next := m.User
	next.Gagged = gagged
	change := store.Change{Gag: &next}
	if m.ChannelID != "" {
		text := "解除了 " + m.Name + " 的禁言"
		if gagged {
			text = "禁言了 " + m.Name
		}
		e := entry(actor, m.ChannelID, "trail", text)
		e.Meta = map[string]any{"target_id": id, "gagged": gagged}
		change.Logs = []store.RoomLog{e}
	}
	if err := h.db.Apply(change); err != nil {
		return err
	}
	m.User = next
	if gagged {
		m.Mic, m.Temp = false, false
	}
	if m.ChannelID != "" {
		h.updateMedia(m.ChannelID, m.ID)
	}
	h.logEvents(change.Logs)
	h.presence(m)
	return nil
}

func (h *Hub) speaker(u store.User, id string) (store.User, error) {
	m := h.members[u.ID]
	if m == nil || id == "" || m.ChannelID != id {
		return store.User{}, fault.NotJoined
	}
	if err := access.Check(m.User, access.Speak, id); err != nil {
		return store.User{}, err
	}
	return m.User, nil
}

// writer checks who may post chat messages or upload images in a channel.
// Unlocked channels accept posts even while the caller is talking elsewhere (or idle).
func (h *Hub) writer(u store.User, id string) (store.User, error) {
	m := h.members[u.ID]
	if m == nil || id == "" {
		return store.User{}, fault.NotJoined
	}
	c, ok := h.channels[id]
	if !ok || c.Type != store.Voice {
		return store.User{}, fault.NotFound
	}
	if c.PasswordHash != "" && m.ChannelID != id {
		return store.User{}, fault.NotJoined
	}
	if err := access.Check(m.User, access.Speak, id); err != nil {
		return store.User{}, err
	}
	return m.User, nil
}

type Message struct {
	ChannelID string `json:"channel_id"`
	Text      string `json:"text"`
	ImageURL  string `json:"image_url,omitempty"`
	ReplyTo   int64  `json:"reply_to,omitempty"`
}

func (h *Hub) Chat(u store.User, msg Message) (store.RoomLog, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	author, err := h.writer(u, msg.ChannelID)
	if err != nil {
		return store.RoomLog{}, err
	}
	if (strings.TrimSpace(msg.Text) == "" && msg.ImageURL == "") || utf8.RuneCountInString(msg.Text) > 1000 || msg.ReplyTo < 0 {
		return store.RoomLog{}, fault.BadInput
	}
	e := entry(author, msg.ChannelID, "chat", msg.Text)
	e.ImageURL, e.ReplyTo = msg.ImageURL, msg.ReplyTo
	logs := []store.RoomLog{e}
	if err = h.db.Apply(store.Change{Logs: logs}); err != nil {
		return store.RoomLog{}, err
	}
	h.logEvents(logs)
	return logs[0], nil
}

type Deletion struct {
	ChannelID string `json:"channel_id"`
	ID        int64  `json:"id"`
}

func (h *Hub) DeleteChat(u store.User, q Deletion) error {
	if q.ID <= 0 || q.ChannelID == "" {
		return fault.BadInput
	}
	if err := access.Check(u, access.Channel, q.ChannelID); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.canRead(u.ID, q.ChannelID) {
		return fault.Forbidden
	}
	admin := access.Check(u, access.Admin, q.ChannelID) == nil
	if err := h.db.RemoveChat(q.ChannelID, q.ID, u.ID, admin); err != nil {
		return err
	}
	h.roomEvent(q.ChannelID, "log.deleted", q)
	return nil
}

func (h *Hub) Trail(u store.User, id string, on *bool, toggle string) (store.Channel, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.channels[id]
	if !ok || c.Type != store.Voice {
		return store.Channel{}, fault.NotFound
	}
	if (on == nil) == (toggle == "") {
		return store.Channel{}, fault.BadInput
	}
	if err := access.Check(u, access.Member, id); err != nil {
		return store.Channel{}, err
	}
	if !h.canRead(u.ID, id) {
		return store.Channel{}, fault.NotJoined
	}
	e := entry(u, id, "trail", "")
	target := "全体成员"
	if on != nil {
		c.Trail = store.Trail{On: *on, Except: []string{}}
	} else {
		m := h.members[toggle]
		if m == nil || m.ChannelID != id {
			return store.Channel{}, fault.NotFound
		}
		target = m.Name
		except := slices.Clone(c.Trail.Except)
		if i := slices.Index(except, toggle); i >= 0 {
			except = slices.Delete(except, i, i+1)
		} else {
			except = append(except, toggle)
		}
		c.Trail.Except = except
	}
	enabled := c.Trail.Records(toggle)
	verb := "关闭了"
	if enabled {
		verb = "开启了"
	}
	e.Text = verb + " " + target + " 的声轨记录"
	e.Meta = map[string]any{"target_id": toggle, "on": enabled}
	change := store.Change{Logs: []store.RoomLog{e}}
	if !enabled {
		change.ClearTimeline = &store.TrailScope{ChannelID: id, UserID: toggle}
	}
	return h.saveChannel(c, change)
}
