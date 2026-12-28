package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
)

func (f fixture) claim() *client {
	f.t.Helper()
	path := filepath.Join(f.dir, "master-claim")
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		f.t.Fatal("missing or public bootstrap file")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		f.t.Fatal(err)
	}
	c := f.browser()
	q := obj{"token": strings.TrimSpace(string(raw)), "name": "owner"}
	var claimed struct{ User store.User }
	decode(f.t, c.call("internal/auth.claim", q, "", 200), &claimed)
	c.user = claimed.User
	if !c.user.Master || !c.user.Admin {
		f.t.Fatal("claim did not grant ownership")
	}
	if _, err = os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		f.t.Fatal("bootstrap file survived claim")
	}
	f.browser().failure("internal/auth.claim", q, 409, "already_claimed")
	return c
}

func TestLoginRequiredAndOneTimeApproval(t *testing.T) {
	f := setup(t)
	c := f.browser()
	for _, endpoint := range []string{"guild.list", "channel.list", "channel.create", "channel.update", "channel.delete", "internal/voice.state", "internal/voice.logs", "internal/voice.join", "internal/voice.settings.get", "internal/session"} {
		c.failure(endpoint, obj{"name": "visitor"}, 401, "unauthorized")
	}
	for _, endpoint := range []string{"internal/me", "internal/members", "internal/auth.requests", "internal/voice.ws"} {
		c.failure(endpoint, nil, 401, "unauthorized")
	}
	owner := f.claim()
	secret, verifier := proof()
	q := obj{"name": "owner", "verifier": verifier}
	var a, b store.Application
	decode(t, c.call("internal/auth.apply", q, "", 200), &a)
	decode(t, c.call("internal/auth.apply", q, "", 200), &b)
	if a.ID == "" || a.ID != b.ID || a.Status != "pending" || a.IP != "" {
		t.Fatal("requests not deduplicated")
	}
	raw := owner.call("internal/auth.requests", nil, "", 200)
	var list store.Queue
	decode(t, raw, &list)
	if list.Open || len(list.Requests) != 1 || list.Requests[0].Device == "" || list.Requests[0].IP == "" || bytes.Contains(raw, []byte(verifier)) {
		t.Fatal("unexpected queue")
	}
	poll := obj{"id": a.ID, "secret": secret}
	if !bytes.Contains(c.call("internal/auth.poll", poll, "", 200), []byte("pending")) {
		t.Fatal("application did not wait")
	}
	owner.call("internal/auth.approve", obj{"id": a.ID, "allow": true}, "", 200)
	wrong, _ := proof()
	f.browser().failure("internal/auth.poll", obj{"id": a.ID, "secret": wrong}, 403, "no_permission")
	c.collect(a.ID, secret)
	if c.user.ID == owner.user.ID || c.user.Admin || c.user.Master {
		t.Fatal("name alone inherited privileged identity")
	}
	replay := f.browser()
	if !bytes.Contains(replay.call("internal/auth.poll", poll, "", 200), []byte("expired")) {
		t.Fatal("ticket could be claimed twice")
	}
	replay.failure("internal/me", nil, 401, "unauthorized")
	c.failure("internal/auth.requests", nil, 403, "no_permission")
	c.failure("internal/members", nil, 403, "no_permission")
	c.failure("internal/auth.gate", obj{"open": false}, 403, "no_permission")
}

func TestMasterAndAdminBoundaries(t *testing.T) {
	f := setup(t)
	master := f.claim()
	other := f.login("member", false)
	master.call("internal/members.role", obj{"user_id": other.user.ID, "admin": true}, "", 200)
	var u store.User
	decode(t, other.call("internal/me", nil, "", 200), &u)
	if !u.Admin || u.Master {
		t.Fatal("management grant not applied")
	}
	master.voice("join", obj{"channel_id": "one"})
	target := obj{"user_id": master.user.ID}
	other.failure("internal/voice.kick", target, 403, "no_permission")
	other.failure("internal/voice.gag", obj{"user_id": master.user.ID, "gagged": true}, 403, "no_permission")
	other.failure("internal/members.role", obj{"user_id": master.user.ID, "admin": false}, 403, "no_permission")
	other.failure("internal/members.revoke", target, 403, "no_permission")
	master.failure("internal/members.role", obj{"user_id": master.user.ID, "admin": false}, 403, "no_permission")
	id, _ := f.browser().apply("new browser")
	other.failure("internal/auth.approve", obj{"id": id, "allow": true, "user_id": master.user.ID}, 403, "no_permission")
	master.call("internal/members.role", obj{"user_id": other.user.ID, "admin": false}, "", 200)
	other.failure("internal/members", nil, 403, "no_permission")
}

func TestPromptsDoNotGateOrResetApplications(t *testing.T) {
	f := setup(t)
	master := f.claim()
	for i, open := range []bool{false, true, false} {
		if i > 0 {
			master.call("internal/auth.gate", obj{"open": open}, "", 200)
		}
		c := f.browser()
		id, secret := c.apply("test")
		var queue store.Queue
		decode(t, master.call("internal/auth.requests", nil, "", 200), &queue)
		if queue.Open != open || len(queue.Requests) != 1 || queue.Requests[0].ID != id {
			t.Fatalf("prompts=%v: unexpected queue %+v", open, queue)
		}
		master.call("internal/auth.approve", obj{"id": id, "allow": false}, "", 200)
		if !bytes.Contains(c.call("internal/auth.poll", obj{"id": id, "secret": secret}, "", 200), []byte("rejected")) {
			t.Fatal("rejection not returned")
		}
	}
	_, v := proof()
	f.browser().failure("internal/auth.apply", obj{"name": "test", "verifier": v}, 429, "too_many")
}

type removalProbe struct {
	media.DisabledMedia
	removed chan string
}

func (p removalProbe) Set(_ context.Context, room, id string, perm media.Permission) error {
	if perm == media.Absent {
		p.removed <- room + "/" + id
	}
	return nil
}

func TestDeviceRevocation(t *testing.T) {
	probe := removalProbe{removed: make(chan string, 2)}
	f := setupWithMedia(t, probe)
	owner := f.claim()
	a, b := f.login("chat device", false), f.browser()
	devices := func() []store.Device {
		t.Helper()
		var accounts struct{ Members []store.MemberInfo }
		decode(t, owner.call("internal/members", nil, "", 200), &accounts)
		for _, m := range accounts.Members {
			if m.ID == a.user.ID {
				return m.Sessions
			}
		}
		t.Fatal("missing member")
		return nil
	}
	first := devices()
	if len(first) != 1 {
		t.Fatal("missing initial device")
	}
	id, secret := b.apply("call device")
	owner.call("internal/auth.approve", obj{"id": id, "allow": true, "user_id": a.user.ID}, "", 200)
	b.collect(id, secret)
	if a.user.ID != b.user.ID {
		t.Fatal("new device was not linked")
	}
	sessions := devices()
	if len(sessions) != 2 {
		t.Fatal("missing linked device")
	}
	var live string
	for _, s := range sessions {
		if s.ID == "" || s.Created == 0 || s.LastSeen == 0 {
			t.Fatal("incomplete device metadata")
		}
		if s.ID != first[0].ID {
			live = s.ID
		}
	}
	if live == "" {
		t.Fatal("device IDs must be unique")
	}
	b.failure("internal/members.revoke", obj{"user_id": b.user.ID, "session_id": live}, 403, "no_permission")
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	chat, call := a.connect(ctx), b.connect(ctx)
	for _, ws := range []*websocket.Conn{chat, call} {
		if _, _, err := ws.Read(ctx); err != nil {
			t.Fatal(err)
		}
	}
	b.voice("join", obj{"channel_id": "one"})
	a.call("internal/members.revoke", obj{"user_id": a.user.ID, "session_id": live}, "", 200)
	for {
		if _, _, err := call.Read(ctx); err != nil {
			if ctx.Err() != nil {
				t.Fatal("revoked WebSocket did not close")
			}
			break
		}
	}
	select {
	case v := <-probe.removed:
		if v != "ch_one/"+a.user.ID {
			t.Fatal("wrong media removal")
		}
	case <-ctx.Done():
		t.Fatal("no immediate media removal")
	}
	b.failure("internal/me", nil, 401, "unauthorized")
	a.call("internal/me", nil, "", 200)
	if err := wsjson.Write(ctx, chat, obj{"op": "ping", "ts": 42}); err != nil {
		t.Fatal(err)
	}
	for {
		var e struct{ Op string }
		if err := wsjson.Read(ctx, chat, &e); err != nil {
			t.Fatal(err)
		}
		if e.Op == "pong" {
			break
		}
	}
}

func TestHTTPSDeviceCookie(t *testing.T) {
	f := setup(t)
	req, err := http.NewRequest("POST", f.url+"/v1/internal/session", strings.NewReader(`{"name":"automation"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+f.key)
	req.Header.Set("X-Forwarded-Proto", "https")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	cookies := res.Cookies()
	if len(cookies) != 1 {
		t.Fatal("expected a single cookie")
	}
	c := cookies[0]
	if c.Name != "__Host-tsuguspeak" || !c.HttpOnly || !c.Secure || c.Domain != "" || c.Path != "/" || c.SameSite != http.SameSiteLaxMode || c.MaxAge != 180*86400 {
		t.Fatal("incorrect device cookie scope or expiration")
	}
	var user struct{ User store.User }
	if err = json.NewDecoder(res.Body).Decode(&user); err != nil || user.User.ID == "" {
		t.Fatal("missing session user")
	}
}
