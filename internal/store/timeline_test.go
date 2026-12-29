package store_test

import (
	"bytes"
	"path/filepath"
	"testing"

	"tsuguspeak/internal/store"
	"tsuguspeak/internal/timeline"
)

func TestTimelineStorage(t *testing.T) {
	path := filepath.Join(t.TempDir(), "call.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { db.Close() }()
	user, err := db.Login("Host", true, store.Session{ID: "session", Hash: "hash"})
	if err != nil {
		t.Fatal(err)
	}
	scope := store.TrailScope{ChannelID: "one", UserID: user.ID}
	const start int64 = 600000
	// Include a packet crossing a minute boundary, an overlapping update,
	// and a higher peak just outside either end of the viewport.
	samples := map[int64][]byte{start - 100: {255, 11, 23}, start + 59800: {3, 190, 220, 4}, start + 59900: {6, 77}, start + 120000: {91}, start + 180000: {13}, start + 239900: {99, 254}}
	for at, peaks := range samples {
		if err := db.AddPeaks(t.Context(), scope, at, peaks); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	read := func(bins int, cutoff int64) []byte {
		t.Helper()
		page, err := db.ReadPeaks(t.Context(), "one", timeline.Window{From: start, To: start + 240000, Bins: bins}, cutoff, "", 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Tracks) == 0 {
			return nil
		}
		if len(page.Tracks) != 1 || page.Tracks[0].UserID != user.ID {
			t.Fatal("unexpected track")
		}
		return page.Tracks[0].Peaks
	}
	for _, bins := range []int{1, 2, 3, 4, 5, 15, 280, 600} {
		want := make([]byte, bins)
		for at, peaks := range samples {
			for i, v := range peaks {
				dt := at + int64(i)*100 - start
				if dt < 0 || dt >= 240000 {
					continue
				}
				k := int(dt) * bins / 240000
				want[k] = max(want[k], v)
			}
		}
		if got := read(bins, 0); !bytes.Equal(got, want) {
			t.Fatalf("%d bins: got %v, want %v", bins, got, want)
		}
	}
	cutoff := start + 60100
	if got := read(4, cutoff); !bytes.Equal(got, []byte{0, 4, 91, 99}) {
		t.Fatalf("partial cutoff: %v", got)
	}
	if err := db.Apply(store.Change{TrimTimelineBefore: cutoff}); err != nil {
		t.Fatal(err)
	}
	if got := read(4, 0); !bytes.Equal(got, []byte{0, 4, 91, 99}) {
		t.Fatalf("expired values restored: %v", got)
	}
	if err := db.ExpirePeaks(t.Context(), start+180000); err != nil {
		t.Fatal(err)
	}
	if got := read(4, 0); !bytes.Equal(got, []byte{0, 0, 0, 99}) {
		t.Fatalf("expired minutes: %v", got)
	}
	if err := db.Apply(store.Change{DeleteID: "one"}); err != nil {
		t.Fatal(err)
	}
	if got := read(4, 0); got != nil {
		t.Fatal("channel deletion left a track")
	}
}
