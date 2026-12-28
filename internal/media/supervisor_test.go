package media

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"tsuguspeak/internal/config"
	"tsuguspeak/internal/fault"
)

// Run the test binary as a small RoomService subprocess, without a release download.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "--config" && os.Getenv("TSUGUSPEAK_TEST_ROOM_SERVICE") == "1" {
		var cfg struct{ Port int }
		b, err := os.ReadFile(os.Args[2])
		if err != nil || json.Unmarshal(b, &cfg) != nil {
			os.Exit(2)
		}
		dir := filepath.Dir(os.Args[2])
		http.HandleFunc("POST /twirp/livekit.RoomService/ListRooms", func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				w.WriteHeader(401)
				return
			}
			n := 0
			if _, err := os.Stat(filepath.Join(dir, "occupied")); err == nil {
				n = 1
			}
			fmt.Fprintf(w, `{"rooms":[{"name":"ch_one","numParticipants":%d}]}`, n)
		})
		if err = http.ListenAndServe(fmt.Sprintf("127.0.0.1:%d", cfg.Port), nil); err != nil {
			os.Exit(3)
		}
		return
	}
	os.Exit(m.Run())
}

func TestEngineHandover(t *testing.T) {
	t.Setenv("TSUGUSPEAK_TEST_ROOM_SERVICE", "1")
	dir := t.TempDir()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	port, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{DataDir: dir, Bin: bin, Port: port.Addr().(*net.TCPAddr).Port, TCP: 7881, UDP: 7882, Listen: ":8090"}
	port.Close()
	var pending, occupied atomic.Bool
	var running *EmbeddedLiveKit
	stateFile := filepath.Join(dir, "livekit.state.json")
	state := func() engineState {
		t.Helper()
		var st engineState
		raw, err := os.ReadFile(stateFile)
		if err != nil || json.Unmarshal(raw, &st) != nil || st.PID <= 0 || st.ConfigHash == "" || st.Version == "" {
			t.Fatal("invalid engine state")
		}
		return st
	}
	start := func() int {
		t.Helper()
		if running != nil {
			running.Preserve()
			running.Close()
		}
		next := &EmbeddedLiveKit{Config: cfg}
		if err := next.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
		running = next
		next.WatchEngine(occupied.Load, pending.Store)
		return state().PID
	}
	defer func() {
		if running != nil {
			running.Close()
		}
	}()
	pid := start()
	if group, err := syscall.Getpgid(pid); err != nil || group != pid {
		t.Fatal("engine must have its own process group")
	}
	if start() != pid || pending.Load() {
		t.Fatal("same version must be adopted")
	}
	if err := running.RestartEngine(t.Context()); !errors.Is(err, fault.NoEngineRestart) {
		t.Fatal("unexpected forced restart without an upgrade")
	}

	// A changed version waits for both the business slot and the actual audio connection.
	st := state()
	st.Version = "older-version"
	raw, _ := json.Marshal(st)
	if err = os.WriteFile(stateFile, raw, 0600); err != nil {
		t.Fatal(err)
	}
	occupied.Store(true)
	if start() != pid || !pending.Load() {
		t.Fatal("did not defer version change")
	}
	if err = running.inspect(t.Context()); err != nil || state().PID != pid {
		t.Fatal("interrupted active slot")
	}
	marker := filepath.Join(dir, "occupied")
	if err = os.WriteFile(marker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	occupied.Store(false)
	if err = running.inspect(t.Context()); err != nil || state().PID != pid {
		t.Fatal("interrupted active participant")
	}
	if err = os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err = running.inspect(t.Context()); err != nil || state().PID == pid || pending.Load() {
		t.Fatalf("idle switch: %v", err)
	}
	pid = state().PID
	occupied.Store(true)
	cfg.UDP++
	if start() != pid || !pending.Load() {
		t.Fatal("configuration change did not wait")
	}
	if err = running.RestartEngine(t.Context()); err != nil || state().PID == pid || pending.Load() {
		t.Fatalf("forced switch: %v", err)
	}
	// The adopted engine must remain supervised.
	pid = start()
	if err = syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if _, err = syscall.Wait4(pid, nil, 0, nil); err != nil && !errors.Is(err, syscall.ECHILD) {
		t.Fatal(err)
	}
	if err = running.inspect(t.Context()); err != nil || state().PID == pid {
		t.Fatalf("crash recovery: %v", err)
	}
	pid = state().PID
	running.Close()
	running = nil
	if !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
		t.Fatal("orphaned engine after normal shutdown")
	}
	if _, err = os.Stat(stateFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("state outlived process")
	}
}
