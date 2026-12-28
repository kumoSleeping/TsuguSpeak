package store

import (
	"encoding/json"
	"slices"
	"time"
)

const (
	Category = 2
	Voice    = 3
	GuildID  = "default"
	Admin    = "admin"
	Member   = "member"
)

type User struct {
	Admin  bool `json:"admin"`
	All    bool `json:"all"`
	Gagged bool `json:"gagged"`

	ID   string `json:"id"`
	Name string `json:"name"`
	Seed string `json:"seed"`
	Role string `json:"role"`
}

type Trail struct {
	On     bool     `json:"on"`
	Except []string `json:"except"`
}

func (t Trail) Records(id string) bool { return t.On != slices.Contains(t.Except, id) }

type Channel struct {
	ID           string `json:"id"`
	GuildID      string `json:"guild_id"`
	ParentID     string `json:"parent_id"`
	Name         string `json:"name"`
	Type         int    `json:"type"`
	Position     int    `json:"position"`
	MaxUsers     int    `json:"max_users"`
	Bitrate      int    `json:"bitrate_kbps"`
	RouteID      string `json:"route_id"`
	Locked       bool   `json:"locked"`
	AFK          bool   `json:"afk"`
	Desc         string `json:"desc"`
	Trail        Trail  `json:"voice_trail"`
	PassVersion  int    `json:"-"`
	PasswordHash string `json:"-"`
}

type RoomLog struct {
	ID        int64          `json:"id"`
	ChannelID string         `json:"channel_id"`
	Kind      string         `json:"kind"`
	UserID    string         `json:"user_id"`
	UserName  string         `json:"user_name"`
	Text      string         `json:"text"`
	Meta      map[string]any `json:"meta"`
	CreatedAt int64          `json:"created_at"`
}

type Route struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	LiveKitURL string `json:"livekit_url"`
	Enabled    bool   `json:"enabled"`
}

type Settings struct {
	BitrateCap        int               `json:"bitrate_cap_kbps"`
	DefaultRoute      string            `json:"default_route_id"`
	Routes            []Route           `json:"routes"`
	VoiceAgentEnabled bool              `json:"voice_agent_enabled"`
	IRLinks           []json.RawMessage `json:"ir_links"`
}

type Sessions interface {
	Lookup(tokenHash string) (User, error)
	SaveSession(tokenHash, name string, admin bool, expires time.Time) (User, error)
	Revoke(tokenHash string) error
}

type Pass struct {
	ChannelID, UserID string
	Version           int
}

// A change and its audit records commit together. Apply assigns log IDs in order.
type Change struct {
	Pass     *Pass
	Gag      *User
	Channels []Channel
	DeleteID string
	Settings *Settings
	Logs     []RoomLog
}

type Store interface {
	Sessions
	Load() ([]Channel, Settings, error)
	Logs(channelID string) ([]RoomLog, error)
	Apply(Change) error
	Remembered(Pass) (bool, error)
}

func seed() Change {
	settings := Settings{32, "hk", []Route{
		{"hk", "香港直连", "", true}, {"sf", "经 starfx 中继", "", false},
	}, false, []json.RawMessage{}}
	channels := []Channel{
		{ID: "hall", Name: "大厅", Type: Voice, MaxUsers: 30, Bitrate: 32, Desc: "进来先到这里"},
		{ID: "play", Name: "开黑", Type: Category},
		{ID: "one", ParentID: "play", Name: "一队", Type: Voice, MaxUsers: 8, Bitrate: 40, Desc: "五排优先，缺队友从大厅拉"},
		{ID: "two", ParentID: "play", Name: "二队", Type: Voice, MaxUsers: 8, Bitrate: 40},
		{ID: "work", Name: "干活", Type: Category},
		{ID: "dev", ParentID: "work", Name: "IrSpeak 联调", Type: Voice, MaxUsers: 12, Bitrate: 40, Desc: "测延迟、断线重连、换线路"},
		{ID: "quiet", ParentID: "work", Name: "自习室", Type: Voice, MaxUsers: 12, Bitrate: 32},
		{ID: "rest", Name: "其他", Type: Category},
		{ID: "afk", ParentID: "rest", Name: "挂机", Type: Voice, MaxUsers: 30, Bitrate: 32, AFK: true},
	}
	for i := range channels {
		c := &channels[i]
		c.GuildID = GuildID
		c.Position = (i + 1) * 10
		c.Trail = Trail{true, []string{}}
		c.RouteID = settings.DefaultRoute
	}
	return Change{Channels: channels, Settings: &settings}
}
