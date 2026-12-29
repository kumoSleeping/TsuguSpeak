package hub

import (
	"crypto/rand"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/timeline"
)

type Edit struct {
	Name     *string `json:"name"`
	Parent   *string `json:"parent_id"`
	Type     *int    `json:"type"`
	Position *int    `json:"position"`
	Max      *int    `json:"max_users"`
	Bitrate  *int    `json:"bitrate_kbps"`
	Route    *string `json:"route_id"`
	AFK      *bool   `json:"afk"`
	Desc     *string `json:"desc"`
	Password *string `json:"password"`
	Clear    bool    `json:"clear_password"`
}

func set[T any](dst *T, src *T) {
	if src != nil {
		*dst = *src
	}
}

func (h *Hub) Edit(u store.User, id string, q Edit) (store.Channel, error) {
	create := id == ""
	need := access.Member
	password := q.Password != nil && *q.Password != ""
	if q.Clear || password || q.Max != nil || q.Bitrate != nil || q.Route != nil || q.AFK != nil {
		need = access.Admin
	}
	if err := access.Check(u, need, id); err != nil {
		return store.Channel{}, err
	}
	var hash string
	if password {
		if q.Clear || len(*q.Password) > 1024 {
			return store.Channel{}, fault.BadInput
		}
		hash = access.Hash(*q.Password)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.channels[id]
	if create {
		if q.Type == nil || (*q.Type != store.Category && *q.Type != store.Voice) {
			return store.Channel{}, fault.BadInput
		}
		c = store.Channel{ID: "c_" + rand.Text(), GuildID: store.GuildID, Type: *q.Type, RouteID: h.settings.DefaultRoute, Trail: store.Trail{On: true, Except: []string{}}}
		if c.Type == store.Voice {
			c.MaxUsers, c.Bitrate = 12, store.DefaultBitrate
		}
		for _, ch := range h.channels {
			c.Position = max(c.Position, ch.Position)
		}
		c.Position += 10
	} else if !ok {
		return store.Channel{}, fault.NotFound
	} else if q.Type != nil && *q.Type != c.Type {
		return store.Channel{}, fault.BadInput
	}
	set(&c.Name, q.Name)
	set(&c.ParentID, q.Parent)
	set(&c.Position, q.Position)
	set(&c.MaxUsers, q.Max)
	set(&c.Bitrate, q.Bitrate)
	set(&c.Desc, q.Desc)
	set(&c.RouteID, q.Route)
	set(&c.AFK, q.AFK)
	c.Name = strings.TrimSpace(c.Name)
	if c.Name == "" || utf8.RuneCountInString(c.Name) > 80 || utf8.RuneCountInString(c.Desc) > 1000 {
		return store.Channel{}, fault.BadInput
	}
	if c.ParentID != "" && (c.Type != store.Voice || h.channels[c.ParentID].Type != store.Category) {
		return store.Channel{}, fault.BadInput
	}
	if c.Type == store.Category {
		if q.Clear || password || q.Max != nil || q.Bitrate != nil || c.AFK {
			return store.Channel{}, fault.BadInput
		}
	} else {
		if c.MaxUsers < 1 || c.MaxUsers > 1000 || !bitrateOK(c.Bitrate) {
			return store.Channel{}, fault.BadInput
		}
		if q.Route != nil {
			if _, err := h.route("", *q.Route); err != nil {
				return store.Channel{}, err
			}
		}
	}
	var logs []store.RoomLog
	if q.Clear || password {
		c.PasswordHash = hash
		c.Locked = password
		c.PassVersion++
		text := "清除了频道密码"
		if password {
			text = "设置了频道密码"
		}
		e := entry(u, c.ID, "trail", text)
		e.Meta["action"] = "password"
		logs = []store.RoomLog{e}
	}
	return h.saveChannel(c, store.Change{Logs: logs})
}

func (h *Hub) saveChannel(c store.Channel, change store.Change) (store.Channel, error) {
	change.Channels = []store.Channel{c}
	err := h.db.Apply(change)
	if err != nil {
		return store.Channel{}, err
	}
	h.channels[c.ID] = c
	h.broadcast("channels.updated", h.tree())
	if change.ClearTimeline != nil {
		h.timelineRevision++
	}
	h.logEvents(change.Logs)
	return c, nil
}

func (h *Hub) Delete(u store.User, id string) error {
	if err := access.Check(u, access.Admin, id); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	target, ok := h.channels[id]
	if !ok {
		return fault.NotFound
	}
	if target.Type == store.Voice {
		voices := 0
		for _, ch := range h.channels {
			if ch.Type == store.Voice {
				voices++
			}
		}
		if voices <= 1 {
			return fault.Forbidden
		}
	}
	master, err := h.db.MasterID()
	if err != nil {
		return err
	}
	if m := h.members[master]; m != nil && m.ChannelID == id && m.ID != u.ID {
		return fault.Forbidden
	}
	change := store.Change{DeleteID: id}
	for _, c := range h.channels {
		if c.ParentID == id {
			c.ParentID = ""
			change.Channels = append(change.Channels, c)
		}
	}
	if err := h.db.Apply(change); err != nil {
		return err
	}
	for _, c := range change.Channels {
		h.channels[c.ID] = c
	}
	delete(h.channels, id)
	for _, m := range h.members {
		if m.ChannelID == id {
			h.detach(m)
			h.presence(m)
			h.force(m, u)
		}
	}
	h.broadcast("channels.updated", h.tree())
	return nil
}

type SettingsPatch struct {
	TimelineRetentionHours *int           `json:"timeline_retention_hours"`
	ServerName             *string        `json:"server_name"`
	Face                   *string        `json:"face"`
	BitrateCap             *int           `json:"bitrate_cap_kbps"`
	DefaultRoute           *string        `json:"default_route_id"`
	Routes                 *[]store.Route `json:"routes"`
	VoiceAgentEnabled      *bool          `json:"voice_agent_enabled"`
}

func bitrateOK(kbps int) bool { return kbps >= 6 && kbps <= 510 }
func (h *Hub) Settings() store.Settings {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.settings
}

func (h *Hub) Configure(u store.User, q SettingsPatch) (store.Settings, error) {
	if err := access.Check(u, access.Admin, ""); err != nil {
		return store.Settings{}, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	cfg := h.settings
	if q.Face != nil && *q.Face != cfg.Face {
		return store.Settings{}, fault.BadInput
	}
	if q.ServerName != nil {
		name := strings.TrimSpace(*q.ServerName)
		if name == "" || utf8.RuneCountInString(name) > 64 || strings.ContainsFunc(name, unicode.IsControl) {
			return store.Settings{}, fault.BadInput
		}
		cfg.ServerName = name
	}
	set(&cfg.TimelineRetentionHours, q.TimelineRetentionHours)
	if !timeline.ValidHours(cfg.TimelineRetentionHours) {
		return store.Settings{}, fault.BadInput
	}
	set(&cfg.BitrateCap, q.BitrateCap)
	set(&cfg.DefaultRoute, q.DefaultRoute)
	set(&cfg.Routes, q.Routes)
	set(&cfg.VoiceAgentEnabled, q.VoiceAgentEnabled)
	seen := map[string]bool{}
	enabled := false
	for _, r := range cfg.Routes {
		if seen[r.ID] || r.ID == "" || strings.TrimSpace(r.Name) == "" || r.LiveKitURL != "" && !media.ValidURL(r.LiveKitURL) {
			return store.Settings{}, fault.BadInput
		}
		seen[r.ID] = true
		if r.Enabled && r.ID == cfg.DefaultRoute {
			enabled = true
		}
	}
	if !enabled || !bitrateOK(cfg.BitrateCap) {
		return store.Settings{}, fault.BadInput
	}
	return h.saveSettings(cfg, nil)
}

func (h *Hub) saveSettings(cfg store.Settings, face *store.Avatar) (store.Settings, error) {
	change := store.Change{Settings: &cfg, Avatar: face}
	if cfg.TimelineRetentionHours != h.settings.TimelineRetentionHours {
		// Apply the stricter cutoff even on expansion. Expired blocks may
		// still be awaiting the next sweep.
		hours := min(cfg.TimelineRetentionHours, h.settings.TimelineRetentionHours)
		if hours == 0 {
			change.ClearTimeline = &store.TrailScope{}
		} else {
			change.TrimTimelineBefore = timeline.Cutoff(time.Now(), hours)
		}
	}
	if err := h.db.Apply(change); err != nil {
		return store.Settings{}, err
	}
	if cfg.TimelineRetentionHours != h.settings.TimelineRetentionHours {
		h.timelineRevision++
	}
	h.settings = cfg
	h.broadcast("settings.updated", cfg)
	return cfg, nil
}
