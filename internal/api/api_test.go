package api_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"tsuguspeak/internal/agent"
	"tsuguspeak/internal/api"
	"tsuguspeak/internal/auth"
	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/sounds"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/update"
)

type fixture struct {
	url, key, dir string
	t             *testing.T
}

func setup(t *testing.T) fixture { return setupWithMedia(t, media.DisabledMedia{}) }

func setupWithMedia(t *testing.T, b media.Backend) fixture {
	t.Helper()
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	dir := t.TempDir()
	h, err := hub.New(t.Context(), db, b)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.Close)
	key := rand.Text()
	updates, err := update.New(update.Options{Publish: h.UpdateChanged, RestartEngine: b.RestartEngine})
	if err != nil {
		t.Fatal(err)
	}
	provider, err := auth.New(db, dir, key)
	if err != nil {
		t.Fatal(err)
	}
	s := api.Server{Updates: updates, Auth: provider, Hub: h, Media: b, Agents: agent.NullProvider{}, Sounds: &sounds.Shelf{Dir: filepath.Join(dir, "sounds", "packs")}}
	server := httptest.NewServer(s.Handler(fstest.MapFS{"index.html": {Data: []byte("TsuguSpeak")}}))
	t.Cleanup(server.Close)
	return fixture{server.URL, key, dir, t}
}

type client struct {
	fixture
	http *http.Client
	user store.User
}

func (f fixture) browser() *client {
	jar, _ := cookiejar.New(nil)
	return &client{fixture: f, http: &http.Client{Jar: jar}}
}

func proof() (string, string) {
	var raw [32]byte
	rand.Read(raw[:])
	secret := base64.RawURLEncoding.EncodeToString(raw[:])
	sum := sha256.Sum256([]byte(secret))
	return secret, base64.RawURLEncoding.EncodeToString(sum[:])
}

func (c *client) apply(name string) (string, string) {
	c.t.Helper()
	secret, verifier := proof()
	var a store.Application
	decode(c.t, c.call("internal/auth.apply", obj{"name": name, "verifier": verifier}, "", 200), &a)
	if a.Status != "pending" || a.ID == "" {
		c.t.Fatal("missing pending application")
	}
	return a.ID, secret
}

func (c *client) collect(id, secret string) {
	c.t.Helper()
	var result struct {
		Status string
		User   store.User
	}
	decode(c.t, c.call("internal/auth.poll", obj{"id": id, "secret": secret}, "", 200), &result)
	if result.Status != "approved" || result.User.ID == "" {
		c.t.Fatalf("approval: %s", result.Status)
	}
	c.user = result.User
}

func (f fixture) login(name string, admin bool) *client {
	f.t.Helper()
	c := f.browser()
	if admin {
		var session struct{ User store.User }
		decode(f.t, c.call("internal/session", obj{"name": name}, f.key, 200), &session)
		c.user = session.User
	} else {
		id, secret := c.apply(name)
		f.login("reviewer", true).call("internal/auth.approve", obj{"id": id, "allow": true}, "", 200)
		c.collect(id, secret)
	}
	if c.user.ID == "" || c.user.Admin != admin || !c.user.All {
		f.t.Fatalf("unexpected session %+v", c.user)
	}
	return c
}

func decode(t *testing.T, b []byte, dest any) {
	t.Helper()
	if err := json.Unmarshal(b, dest); err != nil {
		t.Fatalf("decode: %v", err)
	}
}

type obj = map[string]any

func (c *client) call(path string, q obj, token string, status int) []byte {
	c.t.Helper()
	method := "POST"
	if q == nil {
		method = "GET"
	}
	data, _ := json.Marshal(q)
	req, err := http.NewRequest(method, c.url+"/v1/"+path, bytes.NewReader(data))
	if err != nil {
		c.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	if resp.StatusCode != status {
		c.t.Fatalf("%s: %d, want %d: %.200s", path, resp.StatusCode, status, b)
	}
	return b
}

func (c *client) voice(name string, q obj) []byte {
	c.t.Helper()
	return c.call("internal/voice."+name, q, "", 200)
}

func (c *client) failure(path string, q obj, status int, code string) {
	c.t.Helper()
	var result struct{ Error, Message string }
	decode(c.t, c.call(path, q, "", status), &result)
	if result.Error != code || result.Message == "" {
		c.t.Fatalf("%s error: %+v", path, result)
	}
}

func (c *client) history(id string) []store.RoomLog {
	c.t.Helper()
	var result struct {
		ID   string          `json:"channel_id"`
		Logs []store.RoomLog `json:"logs"`
	}
	decode(c.t, c.voice("logs", obj{"channel_id": id}), &result)
	if result.ID != id || result.Logs == nil {
		c.t.Fatal("expected channel_id and a non-null log array")
	}
	for _, e := range result.Logs {
		if e.ChannelID != id {
			c.t.Fatalf("unexpected channel %s in %s history", e.ChannelID, id)
		}
	}
	return result.Logs
}

func TestDesktopDiscovery(t *testing.T) {
	f := setup(t)
	c := &client{fixture: f, http: http.DefaultClient}
	if b := c.call("internal/face", nil, "", http.StatusNotFound); json.Valid(b) {
		t.Fatal("missing face must not return JSON metadata")
	}
	var links []json.RawMessage
	decode(t, c.call("internal/serverlinks", nil, "", http.StatusOK), &links)
	if links == nil || len(links) != 0 {
		t.Fatal("expected an empty server link array")
	}
}

func TestSessionAndChannelPermissions(t *testing.T) {
	f := setup(t)
	member := f.login("member", false)
	admin := f.login("admin", true)
	member.call("internal/session", obj{"name": "new"}, "", 200)
	var me store.User
	decode(t, member.call("internal/me", nil, "", 200), &me)
	if me.ID != member.user.ID || me.Name != "new" || me.Admin {
		t.Fatalf("rename: %+v", me)
	}
	var group, room store.Channel
	decode(t, member.call("channel.create", obj{"guild_id": "default", "data": obj{"type": 2, "name": "group"}}, "", 200), &group)
	decode(t, member.call("channel.create", obj{"guild_id": "default", "data": obj{"type": 3, "parent_id": group.ID, "name": "room"}}, "", 200), &room)
	if room.ParentID != group.ID || room.ID == "" {
		t.Fatal("wrong parent")
	}
	update := func(data obj) obj { return obj{"channel_id": room.ID, "data": data} }
	member.failure("channel.update", update(obj{"password": "something"}), 403, "no_permission")
	member.failure("channel.update", update(obj{"parent_id": room.ID}), 400, "bad_input")
	member.call("channel.update", update(obj{"position": 1, "name": "first"}), "", 200)
	var list struct{ Data []store.Channel }
	decode(t, member.call("channel.list", obj{"guild_id": "default"}, "", 200), &list)
	if list.Data[0].ID != room.ID || list.Data[0].Name != "first" {
		t.Fatal("order or rename lost")
	}
	member.voice("join", obj{"channel_id": room.ID})
	member.failure("channel.delete", obj{"channel_id": room.ID}, 403, "no_permission")
	admin.call("channel.delete", obj{"channel_id": group.ID}, "", 200)
	admin.call("channel.delete", obj{"channel_id": room.ID}, "", 200)
	member.failure("internal/voice.token.refresh", obj{}, 409, "not_joined")
	member.failure("internal/voice.join", obj{"channel_id": room.ID}, 404, "not_found")
	member.failure("internal/voice.settings.update", obj{"bitrate_cap_kbps": 24}, 403, "no_permission")
	admin.voice("settings.update", obj{"bitrate_cap_kbps": 24})
	var ticket hub.Joined
	decode(t, member.voice("join", obj{"channel_id": "one"}), &ticket)
	if ticket.Kbps != 24 || ticket.Room != "ch_one" || ticket.Token != "" {
		t.Fatalf("ticket: %+v", ticket)
	}
	member.call("internal/session.logout", obj{}, "", 200)
	member.failure("internal/me", nil, 401, "unauthorized")
}

func TestLockedRoomCapacityRememberAndRotate(t *testing.T) {
	f := setup(t)
	a, b, c := f.login("admin", true), f.login("member", false), f.login("other", false)
	password := rand.Text()
	set := func(p string) {
		t.Helper()
		out := a.call("channel.update", obj{"channel_id": "one", "data": obj{"max_users": 1, "password": p}}, "", 200)
		if bytes.Contains(out, []byte(p)) || bytes.Contains(out, []byte("password")) || !bytes.Contains(out, []byte(`"locked":true`)) {
			t.Fatal("incorrect public lock state")
		}
	}
	set(password)
	room := obj{"channel_id": "one"}
	a.voice("join", room)
	b.failure("internal/voice.join", room, 403, "wrong_password")
	b.failure("internal/voice.join", obj{"channel_id": "one", "password": "wrong"}, 403, "wrong_password")
	b.failure("internal/voice.join", obj{"channel_id": "one", "password": password}, 409, "channel_full")
	a.voice("leave", obj{})
	b.voice("join", obj{"channel_id": "one", "password": password})
	b.voice("chat.send", obj{"channel_id": "one", "text": "room-only"})
	var snapshot hub.Snapshot
	decode(t, b.voice("state", obj{}), &snapshot)
	if snapshot.Logs == nil || len(snapshot.Logs) != 0 {
		t.Fatal("initial state must carry an empty logs object")
	}
	history := b.history("one")
	if len(history) == 0 || history[len(history)-1].Text != "room-only" {
		t.Fatal("joined member lost locked room history")
	}
	if len(c.history("one")) != 0 {
		t.Fatal("locked room history visible to a non-member")
	}
	b.voice("leave", obj{})
	if len(b.history("one")) != 0 {
		t.Fatal("remembered password must not authorize history after leaving")
	}
	b.voice("join", room)
	set(rand.Text())
	b.voice("token.refresh", room)
	b.voice("leave", obj{})
	b.failure("internal/voice.join", room, 403, "wrong_password")
	a.call("channel.update", obj{"channel_id": "one", "data": obj{"clear_password": true, "max_users": 0}}, "", 200)
	b.voice("join", room)
	a.voice("join", room)
	var created store.Channel
	decode(t, a.call("channel.create", obj{"guild_id": "default", "data": obj{"name": "open", "type": store.Voice}}, "", 200), &created)
	if created.MaxUsers != 0 {
		t.Fatalf("new voice channel max_users=%d, want 0", created.MaxUsers)
	}
}

func TestTrailAndAudit(t *testing.T) {
	f := setup(t)
	a, b := f.login("A", false), f.login("B", false)
	for _, c := range []*client{a, b} {
		c.voice("join", obj{"channel_id": "one"})
	}
	toggle := obj{"channel_id": "one", "toggle_user_id": b.user.ID}
	var room store.Channel
	decode(t, a.voice("trail.set", toggle), &room)
	if room.Trail.Records(b.user.ID) || !room.Trail.Records(a.user.ID) {
		t.Fatal("exception not applied")
	}
	decode(t, a.voice("trail.set", obj{"channel_id": "one", "on": false}), &room)
	if room.Trail.Records(b.user.ID) || room.Trail.Records("new") {
		t.Fatal("master switch did not reset exceptions")
	}
	a.voice("trail.set", toggle)
	logs := b.history("one")
	if len(logs) == 0 {
		t.Fatal("missing trail history")
	}
	last := logs[len(logs)-1]
	if last.Kind != "trail" || last.UserID != a.user.ID || last.Meta["target_id"] != b.user.ID || last.Meta["on"] != true {
		t.Fatalf("audit: %+v", last)
	}
	b.failure("internal/voice.chat.send", obj{"channel_id": "one", "text": strings.Repeat("字", 1001)}, 400, "bad_input")
	b.voice("chat.send", obj{"channel_id": "one", "text": strings.Repeat("字", 1000)})
}

func (c *client) connect(ctx context.Context) *websocket.Conn {
	c.t.Helper()
	conn, _, err := websocket.Dial(ctx, c.url+"/v1/internal/voice.ws", &websocket.DialOptions{HTTPClient: c.http})
	if err != nil {
		c.t.Fatal(err)
	}
	c.t.Cleanup(func() { conn.CloseNow() })
	return conn
}

func TestRealtime(t *testing.T) {
	f := setup(t)
	a, b := f.login("A", true), f.login("B", false)
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	a.voice("join", obj{"channel_id": "one"})
	conn := b.connect(ctx)
	read := func(op string, dest any) {
		t.Helper()
		for {
			var ev struct {
				Op   string
				TS   int
				Data json.RawMessage
			}
			if err := wsjson.Read(ctx, conn, &ev); err != nil {
				t.Fatal(err)
			}
			if op != ev.Op {
				continue
			}
			if op == "pong" {
				if ev.TS != 123 {
					t.Fatal("incorrect pong")
				}
				return
			}
			decode(t, ev.Data, dest)
			return
		}
	}
	var state hub.Snapshot
	read("snapshot", &state)
	if state.Me.ID != b.user.ID || state.Logs == nil || len(state.Logs) != 0 {
		t.Fatal("unexpected snapshot")
	}
	if err := wsjson.Write(ctx, conn, obj{"op": "ping", "ts": 123}); err != nil {
		t.Fatal(err)
	}
	read("pong", nil)
	if err := wsjson.Write(ctx, conn, obj{"op": "rtt", "ms": 23}); err != nil {
		t.Fatal(err)
	}
	var changed hub.Presence
	read("presence.updated", &changed)
	if changed.ID != b.user.ID || changed.MS != 23 {
		t.Fatalf("rtt: %+v", changed)
	}
	b.voice("join", obj{"channel_id": "one"})
	read("presence.updated", &changed)
	if changed.ID != b.user.ID || changed.ChannelID != "one" {
		t.Fatalf("join: %+v", changed)
	}
	a.voice("chat.send", obj{"channel_id": "one", "text": "hello"})
	var e store.RoomLog
	for e.Kind != "chat" {
		read("log.appended", &e)
	}
	if e.Text != "hello" || e.UserID != a.user.ID || e.ID == 0 {
		t.Fatalf("broadcast: %+v", e)
	}
	a.voice("move", obj{"user_id": b.user.ID, "target_channel_id": "two"})
	var move map[string]string
	read("force.move", &move)
	if move["channel_id"] != "two" || move["by_name"] != "A" {
		t.Fatalf("move: %+v", move)
	}
	b.voice("token.refresh", obj{"channel_id": "two"})
	a.voice("gag", obj{"user_id": b.user.ID, "gagged": true})
	b.failure("internal/voice.chat.send", obj{"channel_id": "two", "text": "hello"}, 403, "no_permission")
	read("presence.updated", &changed)
	if !changed.Gagged {
		t.Fatal("missing gag update")
	}
	a.voice("kick", obj{"user_id": b.user.ID})
	read("presence.updated", &changed)
	if changed.ChannelID != "" {
		t.Fatal("missing kick update")
	}
	b.failure("internal/voice.token.refresh", obj{}, 409, "not_joined")
	// Only a full disconnect replaces the entire roster.
	a.call("internal/session.logout", obj{}, "", 200)
	var remaining []hub.Presence
	read("presence.updated", &remaining)
	if len(remaining) != 1 || remaining[0].ID != b.user.ID {
		t.Fatalf("roster: %+v", remaining)
	}
}

func TestTemporaryMicClearedAcrossRooms(t *testing.T) {
	c := setup(t).login("A", false)
	join := func(id string) { c.voice("join", obj{"channel_id": id}) }
	check := func(room string, mic, temp bool) {
		t.Helper()
		var snapshot hub.Snapshot
		decode(t, c.voice("state", obj{}), &snapshot)
		if len(snapshot.Members) != 1 {
			t.Fatal("lost member")
		}
		m := snapshot.Members[0]
		if m.ChannelID != room || m.Mic != mic || m.Temp != temp {
			t.Fatalf("unexpected mic state %+v", m)
		}
	}
	join("one")
	c.voice("mute", obj{"mic": true, "temp": true})
	check("one", true, true)
	c.voice("leave", obj{})
	check("", false, false)
	join("one")
	check("one", false, false)
	c.voice("mute", obj{"mic": true, "temp": true})
	join("two")
	check("two", false, false)
	c.voice("mute", obj{"mic": true, "temp": false})
	c.voice("leave", obj{})
	check("", true, false)
}

func TestUpdateAccessAndBuildIdentity(t *testing.T) {
	f := setup(t)
	guest := &client{fixture: f, http: http.DefaultClient}
	guest.failure("internal/update", nil, 401, "unauthorized")
	member := f.login("member", false)
	for _, path := range []string{"internal/update", "internal/update/check", "internal/media.restart"} {
		member.failure(path, obj{}, 403, "no_permission")
	}
	var state update.State
	decode(t, member.call("internal/update", nil, "", 200), &state)
	var snap hub.Snapshot
	decode(t, member.voice("state", obj{}), &snap)
	if state.BuildID == "" || state.BuildID != snap.BuildID || state.Current == "" || state.Source || state.Phase != "idle" {
		t.Fatalf("unexpected state: %+v", state)
	}
	admin := f.login("admin", true)
	admin.failure("internal/media.restart", obj{}, 409, "no_engine_restart")
	admin.failure("internal/update/check", obj{}, 409, "no_update_source")
}
