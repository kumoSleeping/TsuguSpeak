package media

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"time"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

type Permission int

const (
	Absent Permission = iota
	Listen
	Publish
)

type Lookup func(room, identity string) Permission

type Observer interface {
	Permission(room, identity string) Permission
	MediaJoined(room, identity string)
	MediaLeft(room, identity string)
	MediaSnapshot(active map[string]map[string]bool)
}

type Backend interface {
	WatchEngine(occupied func() bool, changed func(bool))
	RestartEngine(context.Context) error
	Preserve()
	Start(context.Context) error
	Close()
	http.Handler
	Ticket(user store.User, room, routeURL, origin string, perm Permission) Ticket
	Set(ctx context.Context, room, identity string, perm Permission) error
	Reconcile(context.Context, Observer) error
	Webhook(*http.Request, Observer) error
}

type Ticket struct {
	URL   string `json:"livekit_url"`
	Token string `json:"token"`
}

type Unmanaged struct{}

func (Unmanaged) WatchEngine(func() bool, func(bool)) {}
func (Unmanaged) RestartEngine(context.Context) error { return fault.NoEngineRestart }
func (Unmanaged) Preserve()                           {}

type DisabledMedia struct{ Unmanaged }

func (DisabledMedia) Start(context.Context) error { return nil }
func (DisabledMedia) Close()                      {}
func (DisabledMedia) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	fault.Write(w, fault.Unavailable)
}

func (DisabledMedia) Ticket(store.User, string, string, string, Permission) Ticket { return Ticket{} }
func (DisabledMedia) Set(context.Context, string, string, Permission) error        { return nil }
func (DisabledMedia) Reconcile(context.Context, Observer) error                      { return nil }
func (DisabledMedia) Webhook(*http.Request, Observer) error                          { return fault.Unavailable }

type ExternalLiveKit struct {
	Unmanaged
	URL, API, Key, Secret string
}

func (ExternalLiveKit) Start(context.Context) error { return nil }
func (ExternalLiveKit) Close()                      {}
func (ExternalLiveKit) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	fault.Write(w, fault.Unavailable)
}

func ValidURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "ws" || u.Scheme == "wss") && u.Hostname() != "" && u.User == nil && u.Fragment == "" && u.RawQuery == ""
}

func (l ExternalLiveKit) Ticket(u store.User, room, routeURL, origin string, perm Permission) Ticket {
	endpoint := routeURL
	if endpoint == "" {
		endpoint = l.URL
	}
	if endpoint == "" {
		endpoint = origin + "/livekit"
	}
	grant := map[string]any{
		"roomJoin": true, "room": room,
		"canSubscribe": true, "canPublish": perm == Publish, "canPublishData": false,
		"canPublishSources": []string{"microphone"},
	}
	return Ticket{endpoint, l.sign(u, grant)}
}

func (l ExternalLiveKit) sign(u store.User, grant map[string]any) string {
	now := time.Now()
	claims, _ := json.Marshal(map[string]any{
		"iss": l.Key, "sub": u.ID, "name": u.Name,
		"nbf": now.Unix(), "exp": now.Add(time.Minute).Unix(), "video": grant,
	})
	enc := base64.RawURLEncoding.EncodeToString
	unsigned := enc([]byte(`{"alg":"HS256","typ":"JWT"}`)) + "." + enc(claims)
	return unsigned + "." + enc(l.mac(unsigned))
}

func (l ExternalLiveKit) mac(data string) []byte {
	mac := hmac.New(sha256.New, []byte(l.Secret))
	mac.Write([]byte(data))
	return mac.Sum(nil)
}
