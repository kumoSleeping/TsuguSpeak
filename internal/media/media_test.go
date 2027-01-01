package media

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"tsuguspeak/internal/config"
	"tsuguspeak/internal/store"
)

func claims(t *testing.T, token, secret string) map[string]any {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatal("expected a JWT")
	}
	raw := base64.RawURLEncoding
	sig, err := raw.DecodeString(parts[2])
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(parts[0] + "." + parts[1]))
	if err != nil || !hmac.Equal(sig, mac.Sum(nil)) {
		t.Fatal("invalid HS256 signature")
	}
	body, err := raw.DecodeString(parts[1])
	var out map[string]any
	if err != nil || json.Unmarshal(body, &out) != nil {
		t.Fatal("malformed JWT payload")
	}
	return out
}

func TestMicrophoneGrant(t *testing.T) {
	l := ExternalLiveKit{Key: "test", Secret: rand.Text()}
	u := store.User{ID: "u_member", Name: "tester"}
	ticket := l.Ticket(u, "ch_one", "", "wss://voice.example", Publish)
	c := claims(t, ticket.Token, l.Secret)
	if ticket.URL != "wss://voice.example/livekit" || c["iss"] != l.Key || c["sub"] != u.ID || c["name"] != u.Name || c["exp"].(float64)-c["nbf"].(float64) != 60 {
		t.Fatal("invalid room ticket")
	}
	grant := c["video"].(map[string]any)
	if grant["room"] != "ch_one" || grant["roomJoin"] != true || grant["roomAdmin"] == true || grant["canPublish"] != true || grant["canSubscribe"] != true || grant["canPublishData"] != false || !reflect.DeepEqual(grant["canPublishSources"], []any{"microphone"}) {
		t.Fatalf("unexpected grant %+v", grant)
	}
	muted := l.Ticket(u, "ch_one", "wss://route.example", "wss://voice.example", Listen)
	if muted.URL != "wss://route.example" || claims(t, muted.Token, l.Secret)["video"].(map[string]any)["canPublish"] != false {
		t.Fatal("gag lost on refresh")
	}
}

func TestManagedConfig(t *testing.T) {
	p := filepath.Join(t.TempDir(), "livekit.yaml")
	c := config.Config{Listen: ":8090", Port: 7800, TCP: 7801, UDP: 7802}
	a := EmbeddedLiveKit{Config: c}
	if err := a.configure(p); err != nil {
		t.Fatal(err)
	}
	c.Port = 7900
	b := EmbeddedLiveKit{Config: c}
	if err := b.configure(p); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(p)
	if err != nil || st.Mode().Perm() != 0600 {
		t.Fatal("insecure configuration permissions")
	}
	var cfg struct {
		Port    int
		Bind    []string `json:"bind_addresses"`
		Keys    map[string]string
		RTC     map[string]any
		Webhook struct {
			URLs   []string
			APIKey string `json:"api_key"`
		}
	}
	if err = json.Unmarshal(data, &cfg); err != nil {
		t.Fatal(err)
	}
	if a.Key != b.Key || a.Secret != b.Secret || len(b.Secret) < 32 || cfg.Keys[b.Key] != a.Secret || cfg.Webhook.APIKey != a.Key {
		t.Fatal("managed key changed")
	}
	if cfg.Port != 7900 || cfg.RTC["tcp_port"] != float64(c.TCP) || cfg.RTC["udp_port"] != float64(c.UDP) || cfg.Bind[0] != "127.0.0.1" || cfg.Webhook.URLs[0] != "http://127.0.0.1:8090"+HookPath {
		t.Fatal("incorrect LiveKit endpoints")
	}
}

type testObserver struct {
	lookup   func(room, id string) Permission
	joined   []string
	left     []string
	snapshot map[string]map[string]bool
}

func (o *testObserver) Permission(room, id string) Permission { return o.lookup(room, id) }
func (o *testObserver) MediaJoined(room, id string)         { o.joined = append(o.joined, room+"/"+id) }
func (o *testObserver) MediaLeft(room, id string)           { o.left = append(o.left, room+"/"+id) }
func (o *testObserver) MediaSnapshot(active map[string]map[string]bool) {
	o.snapshot = active
}

func TestReconcileStrayAndMutedParticipants(t *testing.T) {
	type command struct {
		path    string
		payload map[string]any
		token   string
	}
	requests := make(chan command, 10)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q map[string]any
		if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&q) != nil {
			w.WriteHeader(400)
			return
		}
		method := strings.TrimPrefix(r.URL.Path, "/twirp/livekit.RoomService/")
		requests <- command{method, q, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")}
		switch method {
		case "ListRooms":
			w.Write([]byte(`{"rooms":[{"name":"other"},{"name":"ch_one"}]}`))
		case "ListParticipants":
			w.Write([]byte(`{"participants":[{"identity":"gone"},{"identity":"muted","permission":{"canPublish":true}},{"identity":"ok","permission":{"canPublish":true}}]}`))
		default:
			w.Write([]byte("{}"))
		}
	}))
	defer srv.Close()
	l := ExternalLiveKit{Key: "test", Secret: rand.Text(), API: srv.URL}
	obs := &testObserver{lookup: func(room, id string) Permission {
		if room != "ch_one" {
			t.Fatalf("unexpected room %q", room)
		}
		return map[string]Permission{"muted": Listen, "ok": Publish}[id]
	}}
	if err := l.Reconcile(context.Background(), obs); err != nil {
		t.Fatal(err)
	}
	if len(requests) != 4 {
		t.Fatalf("unexpected request count %d", len(requests))
	}
	for _, method := range []string{"ListRooms", "ListParticipants", "RemoveParticipant", "UpdateParticipant"} {
		q := <-requests
		if q.path != method {
			t.Fatalf("got %s, want %s", q.path, method)
		}
		grant := claims(t, q.token, l.Secret)["video"].(map[string]any)
		if method == "ListRooms" && grant["roomList"] != true {
			t.Fatal("missing room list grant")
		}
		if method != "ListRooms" && (grant["roomAdmin"] != true || grant["room"] != "ch_one" || q.payload["room"] != "ch_one") {
			t.Fatal("admin grant must be bound to the room")
		}
		if method == "RemoveParticipant" && q.payload["identity"] != "gone" {
			t.Fatal("wrong member removed")
		}
		if method == "UpdateParticipant" && (q.payload["identity"] != "muted" || q.payload["permission"].(map[string]any)["canPublish"] != false) {
			t.Fatal("mute was not enforced")
		}
	}
	wantSnap := map[string]map[string]bool{"ch_one": {"muted": true, "ok": true}}
	if !reflect.DeepEqual(obs.snapshot, wantSnap) {
		t.Fatalf("snapshot=%#v, want %#v", obs.snapshot, wantSnap)
	}
}

func TestWebhookParticipantJoinedAndLeft(t *testing.T) {
	l := ExternalLiveKit{Key: "test", Secret: rand.Text()}
	obs := &testObserver{lookup: func(room, id string) Permission {
		if room == "ch_one" && id == "u_a" {
			return Publish
		}
		return Absent
	}}
	send := func(body string) error {
		sum := sha256.Sum256([]byte(body))
		raw := base64.RawURLEncoding
		head := raw.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
		payload, _ := json.Marshal(map[string]any{
			"iss": l.Key, "nbf": 0, "exp": 4102444800,
			"sha256": base64.StdEncoding.EncodeToString(sum[:]),
		})
		unsigned := head + "." + raw.EncodeToString(payload)
		tok := unsigned + "." + raw.EncodeToString(l.mac(unsigned))
		req := httptest.NewRequest("POST", HookPath, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tok)
		return l.Webhook(req, obs)
	}
	if err := send(`{"event":"participant_joined","room":{"name":"ch_one"},"participant":{"identity":"u_a","permission":{"canPublish":true}}}`); err != nil {
		t.Fatal(err)
	}
	if err := send(`{"event":"participant_left","room":{"name":"ch_one"},"participant":{"identity":"u_a"}}`); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(obs.joined, []string{"ch_one/u_a"}) || !reflect.DeepEqual(obs.left, []string{"ch_one/u_a"}) {
		t.Fatalf("joined=%v left=%v", obs.joined, obs.left)
	}
}

func TestEmbeddedNodeIPConfig(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "livekit.yaml")
	l := &EmbeddedLiveKit{Config: config.Config{Listen: "127.0.0.1:8090", Port: 7880, TCP: 7881, UDP: 7882, NodeIP: "203.0.113.10"}}
	if err := l.configure(path); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		RTC map[string]any `json:"rtc"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.RTC["node_ip"] != "203.0.113.10" || cfg.RTC["use_external_ip"] != false || !reflect.DeepEqual(cfg.RTC["stun_servers"], []any{}) {
		t.Fatalf("unexpected rtc config: %#v", cfg.RTC)
	}
	bad := &EmbeddedLiveKit{Config: config.Config{Listen: "127.0.0.1:8090", Port: 7880, TCP: 7881, UDP: 7882, NodeIP: "not-an-ip"}}
	if err := bad.configure(filepath.Join(dir, "bad.yaml")); err == nil {
		t.Fatal("expected invalid node ip error")
	}
}
