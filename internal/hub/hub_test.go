package hub_test

import (
	"encoding/json"
	"testing"
	"testing/synctest"
	"time"

	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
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
		state := h.State(u)
		logs, err := h.Logs(u, "one")
		if err != nil || len(state.Members) != 0 || len(logs) != 2 || logs[1].Kind != "leave" {
			t.Fatalf("disconnect state: %+v %v", state, err)
		}
	})
}

func TestRTTSharedAcrossTabs(t *testing.T) {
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
		u := store.User{ID: "u_shared", All: true}
		connect := func() *hub.Peer {
			t.Helper()
			p, err := h.Connect(u)
			if err != nil {
				t.Fatal(err)
			}
			<-p.Events // initial snapshot
			return p
		}
		a, b := connect(), connect()
		expect := func(ms int) {
			t.Helper()
			for _, peer := range []*hub.Peer{a, b} {
				select {
				case msg := <-peer.Events:
					var event struct {
						Op   string
						Data hub.Presence
					}
					if err := json.Unmarshal(msg, &event); err != nil || event.Op != "presence.updated" || event.Data.ID != u.ID || event.Data.MS != ms {
						t.Fatalf("unexpected update: %s", msg)
					}
				default:
					if ms >= 0 {
						t.Fatalf("missing update at %d ms", ms)
					}
				}
			}
		}
		h.RTT(a, 0)
		expect(0)
		<-time.After(9 * time.Second)
		h.RTT(b, 25)
		expect(-1)
		<-time.After(time.Second)
		h.RTT(b, 4)
		expect(-1)
		h.RTT(b, 5)
		expect(5)
		<-time.After(10 * time.Second)
		h.RTT(a, 0)
		expect(0)
	})
}

type slowHistory struct {
	store.Store
	started, resume chan struct{}
}

func (s slowHistory) Logs(id string) ([]store.RoomLog, error) {
	logs, err := s.Store.Logs(id)
	close(s.started)
	<-s.resume
	return logs, err
}

func TestLeaveWhileReadingLockedHistory(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		room := store.Channel{ID: "locked", Type: store.Voice, MaxUsers: 3, PasswordHash: "set"}
		if err = db.Apply(store.Change{Channels: []store.Channel{room}}); err != nil {
			t.Fatal(err)
		}
		slow := slowHistory{db, make(chan struct{}), make(chan struct{})}
		h, err := hub.New(t.Context(), slow, media.DisabledMedia{})
		if err != nil {
			t.Fatal(err)
		}
		defer h.Close()
		u := store.User{ID: "u_test", Admin: true, All: true}
		if _, err = h.Join(u, hub.JoinRequest{ChannelID: room.ID}, "", ""); err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			logs, err := h.Logs(u, room.ID)
			if err != nil || logs == nil || len(logs) != 0 {
				t.Errorf("after leaving: %+v %v", logs, err)
			}
		}()
		<-slow.started
		left := make(chan error, 1)
		go func() { left <- h.Leave(u, "") }()
		synctest.Wait()
		select {
		case err := <-left:
			if err != nil {
				t.Error(err)
			}
		default:
			t.Error("history query blocked leaving")
		}
		close(slow.resume)
		<-done
	})
}
