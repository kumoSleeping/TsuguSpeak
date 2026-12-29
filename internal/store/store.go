package store

import (
	"slices"

	"tsuguspeak/internal/timeline"
)

const (
	Category          = 2
	Voice             = 3
	DefaultBitrate    = 48
	GuildID           = "default"
	DefaultServerName = "TsuguSpeak"
	Admin             = "admin"
	Member            = "member"
)

type User struct {
	Master    bool   `json:"master"`
	SessionID string `json:"-"`

	Admin  bool `json:"admin"`
	All    bool `json:"all"`
	Gagged bool `json:"gagged"`

	ID     string `json:"id"`
	Name   string `json:"name"`
	Seed   string `json:"seed"`
	Avatar string `json:"avatar"`
	Role   string `json:"role"`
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
	Avatar       string `json:"avatar,omitempty"`
	Trail        Trail  `json:"voice_trail"`
	PassVersion  int    `json:"-"`
	PasswordHash string `json:"-"`
}

type RoomLog struct {
	ID          int64          `json:"id"`
	ChannelID   string         `json:"channel_id"`
	Kind        string         `json:"kind"`
	UserID      string         `json:"user_id"`
	UserName    string         `json:"user_name"`
	UserAvatar  string         `json:"user_avatar,omitempty"`
	Text        string         `json:"text"`
	ImageURL    string         `json:"image_url,omitempty"`
	ImageWidth  int            `json:"image_width,omitempty"`
	ImageHeight int            `json:"image_height,omitempty"`
	ReplyTo     int64          `json:"reply_to,omitempty"`
	Meta        map[string]any `json:"meta"`
	CreatedAt   int64          `json:"created_at"`
}

type Route struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	LiveKitURL string `json:"livekit_url"`
	Enabled    bool   `json:"enabled"`
}

type Settings struct {
	TimelineRetentionHours int     `json:"timeline_retention_hours"`
	ServerName             string  `json:"server_name"`
	Face                   string  `json:"face"`
	BitrateCap             int     `json:"bitrate_cap_kbps"`
	DefaultRoute           string  `json:"default_route_id"`
	Routes                 []Route `json:"routes"`
	VoiceAgentEnabled      bool    `json:"voice_agent_enabled"`
	// The sound pack in use and the address of each of its sounds, by event.
	SoundPack string            `json:"sound_pack,omitempty"`
	Sounds    map[string]string `json:"sounds,omitempty"`
}

type Pass struct {
	ChannelID, UserID string
	Version           int
}

// A change and its audit records commit together. Apply assigns log IDs in order.
type Change struct {
	ClearTimeline      *TrailScope
	TrimTimelineBefore int64
	Avatar             *Avatar
	Pass               *Pass
	Gag                *User
	Channels           []Channel
	DeleteID           string
	Settings           *Settings
	Logs               []RoomLog
}

type Store interface {
	Timeline
	Images
	RemoveChat(channelID string, id int64, actor string, admin bool) error
	MasterID() (string, error)
	ActiveSession(userID, sessionID string) (bool, error)
	Load() ([]Channel, Settings, error)
	Logs(channelID string) ([]RoomLog, error)
	Apply(Change) error
	Remembered(Pass) (bool, error)
}

func seed() Change {
	settings := Settings{TimelineRetentionHours: timeline.DefaultHours, ServerName: DefaultServerName, BitrateCap: DefaultBitrate, DefaultRoute: "hk", Routes: []Route{
		{"hk", "香港直连", "", true}, {"sf", "经 starfx 中继", "", false},
	}}
	channels := []Channel{
		{ID: "hall", Name: "大厅", Type: Voice, MaxUsers: 30, Bitrate: DefaultBitrate, Desc: "进来先到这里"},
		{ID: "play", Name: "开黑", Type: Category},
		{ID: "one", ParentID: "play", Name: "一队", Type: Voice, MaxUsers: 8, Bitrate: DefaultBitrate, Desc: "五排优先，缺队友从大厅拉"},
		{ID: "two", ParentID: "play", Name: "二队", Type: Voice, MaxUsers: 8, Bitrate: DefaultBitrate},
		{ID: "work", Name: "干活", Type: Category},
		{ID: "dev", ParentID: "work", Name: "TsuguSpeak 联调", Type: Voice, MaxUsers: 12, Bitrate: DefaultBitrate, Desc: "测延迟、断线重连、换线路"},
		{ID: "quiet", ParentID: "work", Name: "自习室", Type: Voice, MaxUsers: 12, Bitrate: DefaultBitrate},
		{ID: "rest", Name: "其他", Type: Category},
		{ID: "afk", ParentID: "rest", Name: "挂机", Type: Voice, MaxUsers: 30, Bitrate: DefaultBitrate, AFK: true},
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
