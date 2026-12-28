package store_test

import (
	"fmt"
	"path/filepath"
	"testing"

	"tsuguspeak/internal/store"
)

func TestReopenAndRoomHistory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	cs, cfg, err := db.Load()
	if err != nil || len(cs) != 9 || cfg.BitrateCap != 48 || cfg.DefaultRoute != "hk" || cfg.Routes[1].Enabled {
		t.Fatalf("seed: %v %+v %v", cs, cfg, err)
	}
	want := map[string]string{"hall": "", "one": "play", "two": "play", "dev": "work", "quiet": "work", "afk": "rest"}
	for _, c := range cs {
		if c.Type != store.Voice {
			continue
		}
		if parent, ok := want[c.ID]; !ok || parent != c.ParentID || c.Bitrate != 48 || c.AFK != (c.ID == "afk") {
			t.Fatalf("unexpected room: %+v", c)
		}
		delete(want, c.ID)
	}
	if len(want) > 0 {
		t.Fatalf("missing rooms: %v", want)
	}
	cfg.BitrateCap = 24
	change := store.Change{Settings: &cfg, DeleteID: "quiet"}
	for i := range 205 {
		change.Logs = append(change.Logs, store.RoomLog{ChannelID: "one", Kind: "chat", Text: fmt.Sprint(i)})
	}
	change.Logs = append(change.Logs, store.RoomLog{ChannelID: "hall", Kind: "chat", Text: "kept"})
	if err = db.Apply(change); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cs, cfg, err = db.Load()
	if err != nil || len(cs) != 8 || cfg.BitrateCap != 24 {
		t.Fatalf("reopen: %v %v %v", len(cs), cfg, err)
	}
	hall, err := db.Logs("hall")
	if err != nil || len(hall) != 1 || hall[0].Text != "kept" {
		t.Fatalf("hall history: %+v %v", hall, err)
	}
	one, err := db.Logs("one")
	if err != nil || len(one) != 200 || one[0].Text != "5" || one[199].Text != "204" {
		t.Fatalf("room history: %d %v", len(one), err)
	}
}
