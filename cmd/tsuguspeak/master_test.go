package main

import (
	"crypto/sha256"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tsuguspeak/internal/auth"
	"tsuguspeak/internal/config"
	"tsuguspeak/internal/store"
)

func TestLocalMasterApproval(t *testing.T) {
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "tsuguspeak.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = auth.New(db, dir, ""); err != nil {
		t.Fatal(err)
	}
	approve := func(name string, byName bool) store.User {
		t.Helper()
		verifier := sha256.Sum256([]byte(name))
		a, _, err := db.Request(name, "127.0.0.1", "test", verifier[:])
		if err != nil {
			t.Fatal(err)
		}
		query := a.ID
		if byName {
			query = name
		}
		if err = masterCommand(config.Config{DataDir: dir, Command: []string{"master", "approve", query}}); err != nil {
			t.Fatal(err)
		}
		status, user, err := db.Poll(a.ID, verifier[:], store.Session{ID: name, Hash: "test-" + name, Created: time.Now().UnixMilli(), Expires: time.Now().Add(time.Hour).Unix()})
		if err != nil || status != "approved" {
			t.Fatalf("collect local approval: %s %v", status, err)
		}
		return user
	}
	first := approve("first", true)
	other := approve("second", false)
	if !first.Master || !first.Admin || other.Master || other.Admin {
		t.Fatal("unexpected owner after local approval")
	}
	if _, err = os.Stat(filepath.Join(dir, "master-claim")); !os.IsNotExist(err) {
		t.Fatal("bootstrap claim still present")
	}
	if err = masterCommand(config.Config{DataDir: dir, Command: []string{"master", "set", other.ID}}); err != nil {
		t.Fatal(err)
	}
	old, err := db.Lookup("test-first")
	if err != nil || old.Master || old.Admin {
		t.Fatal("old owner retained privileges")
	}
	next, err := db.Lookup("test-second")
	if err != nil || !next.Master || !next.Admin {
		t.Fatal("new owner has no privileges")
	}
}
