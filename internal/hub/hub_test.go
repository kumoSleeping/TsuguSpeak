package hub_test

import (
	"testing"
	"testing/synctest"
	"time"

	"irspeak/internal/hub"
	"irspeak/internal/media"
	"irspeak/internal/store"
)

func TestLastSocketGraceAndReconnect(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		h, err := hub.New(t.Context(), db, media.DisabledMedia{})
		if err != nil {
			t.Fatal(err)
		}
		defer h.Close()
		u := store.User{ID: "u_one", All: true}
		connect := func() *hub.Peer {
			t.Helper()
			p, err := h.Connect(u)
			if err != nil {
				t.Fatal(err)
			}
			return p
		}
		first, second := connect(), connect()
		if _, err = h.Join(u, hub.JoinRequest{ChannelID: "one"}, "", ""); err != nil {
			t.Fatal(err)
		}
		check := func(duration time.Duration, want media.Permission) {
			t.Helper()
			<-time.After(duration)
			synctest.Wait()
			if got := h.Permission("ch_one", u.ID); got != want {
				t.Fatalf("permission=%v, want %v", got, want)
			}
		}
		h.Disconnect(first)
		check(11*time.Second, media.Publish)
		h.Disconnect(second)
		check(9*time.Second, media.Publish)
		third := connect()
		check(2*time.Second, media.Publish)
		h.Disconnect(third)
		check(10*time.Second, media.Absent)
		state, err := h.State(u)
		if err != nil || len(state.Members) != 0 || len(state.Logs["one"]) != 2 || state.Logs["one"][1].Kind != "leave" {
			t.Fatalf("disconnect state: %+v %v", state, err)
		}
	})
}
