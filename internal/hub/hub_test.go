package hub_test

import (
	"bytes"
	"context"
	"encoding/json"
	"sync"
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
		check(hub.Grace+time.Second, media.Publish)
		h.Disconnect(second)
		check(hub.Grace-time.Second, media.Publish)
		third := connect()
		check(2*time.Second, media.Publish)
		h.Disconnect(third)
		check(hub.Grace, media.Absent)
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

func TestHotRestartRestoresSlotsBeforeFirstSnapshot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		newHub := func() *hub.Hub {
			t.Helper()
			h, err := hub.New(t.Context(), db, media.DisabledMedia{})
			if err != nil {
				t.Fatal(err)
			}
			return h
		}
		login := func(name string) store.User {
			t.Helper()
			u, err := db.Login(name, false, store.Session{ID: name, Hash: "test-" + name, Created: time.Now().UnixMilli(), Expires: time.Now().Add(time.Hour).Unix()})
			if err != nil {
				t.Fatal(err)
			}
			return u
		}
		a, b := login("a"), login("b")
		if a.ID > b.ID {
			a, b = b, a
		}
		before := newHub()
		for _, u := range []store.User{a, b} {
			if _, err = before.Connect(u); err != nil {
				t.Fatal(err)
			}
			if _, err = before.Join(u, hub.JoinRequest{ChannelID: "one"}, "", ""); err != nil {
				t.Fatal(err)
			}
		}
		off := false
		if err = before.Mute(a, hub.Mute{Mic: &off, Snd: &off}); err != nil {
			t.Fatal(err)
		}
		file := t.TempDir() + "/handoff.json"
		if err = before.SaveSlots(file); err != nil {
			t.Fatal(err)
		}
		before.Close()
		<-time.After(time.Second)
		after := newHub()
		defer after.Close()
		if err = after.RestoreSlots(file); err != nil {
			t.Fatal(err)
		}
		if !after.Occupied() || after.Permission("ch_one", b.ID) != media.Publish {
			t.Fatal("not restored before first request")
		}
		peer, err := after.Connect(a)
		if err != nil {
			t.Fatal(err)
		}
		var ev struct {
			Op   string
			Data hub.Snapshot
		}
		if err = json.Unmarshal(<-peer.Events, &ev); err != nil || ev.Op != "snapshot" || ev.Data.BuildID == "" || len(ev.Data.Members) != 2 {
			t.Fatalf("snapshot: %+v %v", ev, err)
		}
		m := ev.Data.Members[0]
		if m.ID != a.ID || m.ChannelID != "one" || m.Mic || m.Snd || m.RouteID != "hk" {
			t.Fatalf("restored slot: %+v", m)
		}
		<-time.After(hub.Grace - time.Second)
		synctest.Wait()
		if after.Permission("ch_one", b.ID) != media.Absent || after.Permission("ch_one", a.ID) != media.Publish {
			t.Fatal("grace did not expire exactly once for the absent peer")
		}
		logs, err := after.Logs(a, "one")
		if err != nil || len(logs) != 3 || logs[2].Kind != "leave" || logs[2].UserID != b.ID {
			t.Fatalf("unexpected audit events: %+v", logs)
		}
	})
}

func TestReconnectingOnSocketAndMediaDrop(t *testing.T) {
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

		a := store.User{ID: "u_a", All: true}
		b := store.User{ID: "u_b", All: true}
		pa, err := h.Connect(a)
		if err != nil {
			t.Fatal(err)
		}
		pb, err := h.Connect(b)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = h.Join(a, hub.JoinRequest{ChannelID: "one"}, "", ""); err != nil {
			t.Fatal(err)
		}
		if _, err = h.Join(b, hub.JoinRequest{ChannelID: "one"}, "", ""); err != nil {
			t.Fatal(err)
		}
		reconnecting := func(id string) bool {
			for _, m := range h.State(b).Members {
				if m.ID == id {
					return m.Reconnecting
				}
			}
			return false
		}

		// Brief reload (< ReconnectDelay) must not mark reconnecting.
		h.Disconnect(pa)
		<-time.After(hub.ReconnectDelay / 2)
		synctest.Wait()
		if reconnecting(a.ID) {
			t.Fatal("brief reload should not mark reconnecting")
		}
		pa, err = h.Connect(a)
		if err != nil {
			t.Fatal(err)
		}
		<-time.After(hub.ReconnectDelay)
		synctest.Wait()
		if reconnecting(a.ID) {
			t.Fatal("reconnected peer should not be marked reconnecting")
		}

		// Sustained WS drop marks reconnecting and clears on reconnect.
		h.Disconnect(pa)
		<-time.After(hub.ReconnectDelay)
		synctest.Wait()
		if !reconnecting(a.ID) {
			t.Fatal("expected reconnecting after WS drop")
		}
		if _, err = h.Connect(a); err != nil {
			t.Fatal(err)
		}
		if reconnecting(a.ID) {
			t.Fatal("expected reconnecting cleared on WS reconnect")
		}
		// Pages merge this update: a cleared flag has to be in it.
		if raw, err := json.Marshal(hub.Presence{}); err != nil || !bytes.Contains(raw, []byte(`"reconnecting":false`)) {
			t.Fatalf("cleared flag left out of %s (%v)", raw, err)
		}

		// LiveKit participant_left marks reconnecting even while WS stays open.
		h.MediaJoined("ch_one", a.ID)
		h.MediaLeft("ch_one", a.ID)
		<-time.After(hub.ReconnectDelay / 2)
		synctest.Wait()
		if reconnecting(a.ID) {
			t.Fatal("brief media blip should not flicker")
		}
		<-time.After(hub.ReconnectDelay)
		synctest.Wait()
		if !reconnecting(a.ID) {
			t.Fatal("expected reconnecting after media leave")
		}
		h.MediaJoined("ch_one", a.ID)
		if reconnecting(a.ID) {
			t.Fatal("expected reconnecting cleared on media join")
		}

		// Moving channels ignores stale participant_left from the previous room.
		if _, err = h.Join(a, hub.JoinRequest{ChannelID: "two"}, "", ""); err != nil {
			t.Fatal(err)
		}
		h.MediaLeft("ch_one", a.ID)
		<-time.After(hub.ReconnectDelay)
		synctest.Wait()
		if reconnecting(a.ID) {
			t.Fatal("stale media leave from old room must be ignored")
		}

		// Reconciliation detects missing media after MediaConnectGrace and clears when seen.
		<-time.After(hub.MediaConnectGrace)
		synctest.Wait()
		h.MediaSnapshot(map[string]map[string]bool{"ch_one": {b.ID: true}})
		if !reconnecting(a.ID) || reconnecting(b.ID) {
			t.Fatalf("unexpected snapshot state: a=%v b=%v", reconnecting(a.ID), reconnecting(b.ID))
		}
		h.MediaSnapshot(map[string]map[string]bool{"ch_one": {b.ID: true}, "ch_two": {a.ID: true}})
		if reconnecting(a.ID) {
			t.Fatal("expected media snapshot to clear reconnecting")
		}
		_ = pb
	})
}

type blockingMedia struct {
	media.DisabledMedia
	mu      sync.Mutex
	started chan media.Permission
	release chan struct{}
	calls   []media.Permission
	inFlight int
	maxConc int
}

func (b *blockingMedia) Set(ctx context.Context, room, id string, perm media.Permission) error {
	b.mu.Lock()
	b.inFlight++
	if b.inFlight > b.maxConc {
		b.maxConc = b.inFlight
	}
	b.mu.Unlock()
	b.started <- perm
	select {
	case <-b.release:
	case <-ctx.Done():
	}
	b.mu.Lock()
	b.calls = append(b.calls, perm)
	b.inFlight--
	b.mu.Unlock()
	return nil
}

func TestUpdateMediaSerializedAndCoalesced(t *testing.T) {
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	bm := &blockingMedia{
		started: make(chan media.Permission, 8),
		release: make(chan struct{}),
	}
	h, err := hub.New(t.Context(), db, bm)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()

	admin := store.User{ID: "u_admin", Name: "admin", Admin: true, All: true}
	member := store.User{ID: "u_member", Name: "member", All: true}
	if _, err = h.Connect(admin); err != nil {
		t.Fatal(err)
	}
	if _, err = h.Connect(member); err != nil {
		t.Fatal(err)
	}
	if _, err = h.Join(member, hub.JoinRequest{ChannelID: "one"}, "", ""); err != nil {
		t.Fatal(err)
	}
	// Rapidly gag -> ungag -> gag -> ungag while the first LiveKit Set is blocked.
	if err = h.Gag(admin, member.ID, true); err != nil {
		t.Fatal(err)
	}
	if got := <-bm.started; got != media.Listen {
		t.Fatalf("first call=%v, want Listen", got)
	}
	if err = h.Gag(admin, member.ID, false); err != nil {
		t.Fatal(err)
	}
	if err = h.Gag(admin, member.ID, true); err != nil {
		t.Fatal(err)
	}
	if err = h.Gag(admin, member.ID, false); err != nil {
		t.Fatal(err)
	}
	// Intermediate flips must coalesce and never run concurrently.
	bm.release <- struct{}{}
	if got := <-bm.started; got != media.Publish {
		t.Fatalf("coalesced final call=%v, want Publish", got)
	}
	bm.release <- struct{}{}
	deadline := time.Now().Add(2 * time.Second)
	for {
		bm.mu.Lock()
		n, maxC, calls := len(bm.calls), bm.maxConc, append([]media.Permission(nil), bm.calls...)
		bm.mu.Unlock()
		if n >= 2 {
			if maxC != 1 {
				t.Fatalf("max concurrent Set=%d, want 1", maxC)
			}
			if calls[0] != media.Listen || calls[1] != media.Publish {
				t.Fatalf("calls=%v, want [Listen Publish]", calls)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for Set calls: got %d", n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}
