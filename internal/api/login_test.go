package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"tsuguspeak/internal/store"
)

func (c *client) issue(q obj) string {
	c.t.Helper()
	var out struct {
		Token   string `json:"token"`
		Expires int64  `json:"expires_at"`
	}
	decode(c.t, c.call("internal/auth.link.issue", q, "", 200), &out)
	if len(out.Token) != 43 || out.Expires == 0 {
		c.t.Fatal("no link")
	}
	return out.Token
}

func (c *client) signIn(path string, q obj) {
	c.t.Helper()
	var out struct{ User store.User }
	decode(c.t, c.call(path, q, "", 200), &out)
	c.user = out.User
}

func TestLoginLinks(t *testing.T) {
	f := setup(t)
	master := f.claim()
	member := f.login("guest", false)
	f.browser().failure("internal/auth.link.issue", obj{"user_id": member.user.ID}, 401, "unauthorized")
	member.failure("internal/auth.link.issue", obj{"user_id": master.user.ID}, 403, "no_permission")
	member.failure("internal/auth.link.issue", obj{"invite": true}, 403, "no_permission")
	member.failure("internal/auth.link.issue", obj{}, 400, "bad_input")

	// An administrator is not the Master: no links for others.
	master.call("internal/members.role", obj{"user_id": member.user.ID, "admin": true}, "", 200)
	member.failure("internal/auth.link.issue", obj{"user_id": master.user.ID}, 403, "no_permission")

	// One's own, used once, lands on the same account.
	old := member.issue(obj{"user_id": member.user.ID})
	token := member.issue(obj{"user_id": member.user.ID})
	device := f.browser()
	device.failure("internal/auth.link", obj{"token": old}, 410, "link_expired")
	if !bytes.Contains(device.call("internal/auth.link", obj{"token": token}, "", 200), []byte(`"id":"`+member.user.ID+`","name":"guest"`)) {
		t.Fatal("link does not say whom it signs in")
	}
	device.signIn("internal/auth.redeem", obj{"token": token})
	if device.user.ID != member.user.ID {
		t.Fatal("wrong account")
	}
	f.browser().failure("internal/auth.redeem", obj{"token": token}, 410, "link_expired")

	// The Master's, for another member; the browser's earlier session ends.
	token = master.issue(obj{"user_id": member.user.ID})
	other := f.login("second", false)
	other.signIn("internal/auth.redeem", obj{"token": token})
	if other.user.ID != member.user.ID {
		t.Fatal("wrong account")
	}
	var list struct{ Members []store.MemberInfo }
	decode(t, master.call("internal/members", nil, "", 200), &list)
	for _, m := range list.Members {
		if m.Name == "second" && len(m.Sessions) != 0 {
			t.Fatal("replaced session survived")
		}
	}

	// An invitation makes a new plain member.
	token = master.issue(obj{"invite": true})
	invited := f.browser()
	invited.failure("internal/auth.redeem", obj{"token": token}, 400, "bad_input")
	invited.signIn("internal/auth.redeem", obj{"token": token, "name": "friend"})
	if invited.user.ID == "" || invited.user.Admin || invited.user.Master || invited.user.Name != "friend" {
		t.Fatalf("invitation: %+v", invited.user)
	}

	// Removing a device also removes the links it had issued.
	spare := f.browser()
	spare.signIn("internal/auth.redeem", obj{"token": master.issue(obj{"user_id": member.user.ID})})
	token = spare.issue(obj{"user_id": member.user.ID})
	decode(t, master.call("internal/members", nil, "", 200), &list)
	for _, m := range list.Members {
		if m.ID == member.user.ID {
			for _, session := range m.Sessions {
				master.call("internal/members.revoke", obj{"user_id": m.ID, "session_id": session.ID}, "", 200)
			}
		}
	}
	f.browser().failure("internal/auth.redeem", obj{"token": token}, 410, "link_expired")
}

func TestPasswordLogin(t *testing.T) {
	f := setup(t)
	master := f.claim()
	member := f.login("guest", false)
	login := obj{"name": "guest", "password": "room1234"}
	f.browser().failure("internal/auth.login", login, 403, "wrong_login")
	member.failure("internal/auth.password", obj{"password": "abc"}, 400, "weak_password")
	member.failure("internal/auth.password", obj{}, 400, "bad_input")
	member.call("internal/auth.password", obj{"password": "room1234"}, "", 200)
	if !bytes.Contains(member.call("internal/auth.password", nil, "", 200), []byte("true")) {
		t.Fatal("password not reported")
	}
	device := f.browser()
	device.failure("internal/auth.login", obj{"name": "guest", "password": "room12345"}, 403, "wrong_login")
	device.signIn("internal/auth.login", login)
	if device.user.ID != member.user.ID {
		t.Fatal("wrong account")
	}

	// A name with a password stays one member's.
	twin := f.login("guest", false)
	twin.failure("internal/auth.password", obj{"password": "other123"}, 409, "name_taken")
	master.call("internal/auth.password", obj{"password": "boss1234"}, "", 200)
	master.failure("internal/me.update", obj{"name": "guest"}, 409, "name_taken")
	member.call("internal/me.update", obj{"name": "renamed"}, "", 200)
	f.browser().failure("internal/auth.login", login, 403, "wrong_login")
	f.browser().signIn("internal/auth.login", obj{"name": "renamed", "password": "room1234"})

	member.call("internal/auth.password", obj{"password": ""}, "", 200)
	f.browser().failure("internal/auth.login", obj{"name": "renamed", "password": "room1234"}, 403, "wrong_login")

	// Guessing is cut off, the right password included.
	member.call("internal/auth.password", obj{"password": "room1234"}, "", 200)
	guess := f.browser()
	blocked := false
	for range 21 {
		req := obj{"name": "owner", "password": "nope"}
		if !blocked {
			var result struct{ Error string }
			resp, err := guess.http.Post(guess.url+"/v1/internal/auth.login", "application/json", jsonBody(req))
			if err != nil {
				t.Fatal(err)
			}
			json.NewDecoder(resp.Body).Decode(&result)
			resp.Body.Close()
			blocked = result.Error == "too_many"
		}
	}
	if !blocked {
		t.Fatal("guessing was never cut off")
	}
	guess.failure("internal/auth.login", obj{"name": "renamed", "password": "room1234"}, 429, "too_many")
}

func jsonBody(q obj) io.Reader {
	data, _ := json.Marshal(q)
	return bytes.NewReader(data)
}

// A page just opened goes on with a call unless another device of the account is there with it.
func TestCallFree(t *testing.T) {
	f := setup(t)
	f.claim()
	phone := f.login("guest", false)
	laptop := f.browser()
	laptop.signIn("internal/auth.redeem", obj{"token": phone.issue(obj{"user_id": phone.user.ID})})
	free := func(c *client, want bool) *websocket.Conn {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		conn := c.connect(ctx)
		var first struct {
			Data struct {
				Free bool `json:"call_free"`
			} `json:"data"`
		}
		if err := wsjson.Read(ctx, conn, &first); err != nil || first.Data.Free != want {
			t.Fatalf("call_free=%v, want %v (%v)", first.Data.Free, want, err)
		}
		return conn
	}
	free(phone, false).CloseNow()
	phone.voice("join", obj{"channel_id": "one"})
	held := free(phone, true)
	free(laptop, false).CloseNow()
	if err := held.Close(websocket.StatusNormalClosure, ""); err != nil {
		t.Fatal(err)
	}
	// The server notices the closed connection a moment later.
	time.Sleep(200 * time.Millisecond)
	free(laptop, true)
}
