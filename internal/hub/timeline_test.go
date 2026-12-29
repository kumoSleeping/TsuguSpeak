package hub_test

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/timeline"
)

func TestTimelineOwnerAndIdleExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		u, err := db.Login("Owner", true, store.Session{ID: "call", Hash: "session", Created: time.Now().UnixMilli(), Expires: time.Now().Add(4 * time.Hour).Unix()})
		if err != nil {
			t.Fatal(err)
		}
		h, err := hub.New(t.Context(), db, media.DisabledMedia{})
		if err != nil {
			t.Fatal(err)
		}
		defer h.Close()
		hours := 1
		if _, err := h.Configure(u, hub.SettingsPatch{TimelineRetentionHours: &hours}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.Join(u, hub.JoinRequest{ChannelID: "one"}, "", ""); err != nil {
			t.Fatal(err)
		}
		start := time.Now().UnixMilli()
		other := u
		other.SessionID = "observer"
		if err := h.ReportTimeline(t.Context(), other, "one", start, []byte{32}); !errors.Is(err, fault.NotJoined) {
			t.Fatalf("non-owner sent peaks: %v", err)
		}
		if err := h.ReportTimeline(t.Context(), u, "one", start, []byte{32}); err != nil {
			t.Fatal(err)
		}
		check := func(want int) {
			t.Helper()
			synctest.Wait()
			// Bypass the read cutoff to check physical expiry in an idle room.
			page, err := db.ReadPeaks(t.Context(), "one", timeline.Window{From: start, To: start + 100, Bins: 1}, 0, "", 1)
			if err != nil || len(page.Tracks) != want {
				t.Fatalf("tracks %v, want %d: %v", page.Tracks, want, err)
			}
		}
		check(1)
		<-time.After(59 * time.Minute)
		check(1)
		<-time.After(3 * time.Minute)
		check(0)
	})
}
