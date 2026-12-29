package hotkey

import (
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/egoist/mygo"
)

type fakeRegistry map[string]func()

func (r fakeRegistry) RegisterWith(key string, _ mygo.GlobalShortcutOptions, fn func()) error {
	if _, inUse := r[key]; inUse {
		return errors.New("in use")
	}
	r[key] = fn
	return nil
}

func (r fakeRegistry) Unregister(key string) { delete(r, key) }

func TestShortcutsAreOptIn(t *testing.T) {
	r := fakeRegistry{}
	watches := 0
	s := &shortcuts{registry: r, watch: func([]string) (func() bool, func()) {
		watches++
		return func() bool { return false }, func() { watches-- }
	}}
	var actions []Action
	s.Start(func(a Action) { actions = append(actions, a) }, func(Action, string) {})
	defer s.Close()
	if len(r) != 0 || watches != 0 {
		t.Fatal("startup claimed keys")
	}
	if err := s.Bind(Toggle, "F8", nil); err != nil {
		t.Fatal(err)
	}
	r["F9"] = nil // another application's binding
	if err := s.Bind(Toggle, "F9", nil); err == nil {
		t.Fatal("conflict accepted")
	}
	if err := s.Bind(Toggle, "Alt+G", func() error { return errors.New("disk full") }); err == nil {
		t.Fatal("save failure ignored")
	}
	if r["F8"] == nil || r["Alt+G"] != nil || watches != 1 {
		t.Fatal("failed change did not preserve original binding")
	}
	r["F8"]()
	if err := s.Bind(Toggle, "", nil); err != nil {
		t.Fatal(err)
	}
	if _, reserved := r["F9"]; !reserved || len(r) != 1 || watches != 0 || !slices.Equal(actions, []Action{Toggle}) {
		t.Fatal("clear did not release only the chosen binding", actions)
	}
}

func TestClearWhileTalking(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := fakeRegistry{}
		s := &shortcuts{registry: r, watch: func([]string) (func() bool, func()) {
			return func() bool { return true }, nil
		}}
		var sent []Action
		s.Start(func(a Action) { sent = append(sent, a) }, func(Action, string) {})
		defer s.Close()
		if err := s.Bind(Down, "Ctrl+F9", nil); err != nil {
			t.Fatal(err)
		}
		fire := r["Ctrl+F9"]
		fire()
		fire()
		if err := s.Bind(Down, "", nil); err != nil {
			t.Fatal(err)
		}
		fire()
		if !slices.Equal(sent, []Action{Down, Up}) || len(r) != 0 {
			t.Fatal("unbinding must close the microphone once", sent)
		}
	})
}

func TestSoloOptionHoldAndClear(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var held, freed atomic.Bool
		var sent []Action
		s := &shortcuts{
			registry: fakeRegistry{},
			watch:    keyState,
			run:      func(fn func()) { fn() },
			solo: func(acc string) soloProbe {
				if acc != "RAlt" && acc != "LAlt" {
					t.Fatalf("unexpected solo key %q", acc)
				}
				return soloProbe{
					pressed: held.Load,
					release: func() { freed.Store(true) },
				}
			},
		}
		s.Start(func(a Action) { sent = append(sent, a) }, func(Action, string) {})
		if err := s.Bind(Down, "RAlt", nil); err != nil {
			t.Fatal(err)
		}
		if err := s.Bind(Toggle, "Alt", nil); err == nil {
			t.Fatal("overlapping Alt and RAlt must conflict")
		}
		if err := s.Bind(Toggle, "Alt+M", nil); err != nil {
			t.Fatalf("Alt+M should coexist with RAlt: %v", err)
		}
		if err := s.Bind(Toggle, "Ctrl+Alt+K", nil); err != nil {
			t.Fatalf("Ctrl+Alt+K should coexist with RAlt: %v", err)
		}
		if err := s.Bind(Toggle, "Alt+M", nil); err != nil {
			t.Fatal(err)
		}
		if err := s.Bind(Toggle, "LAlt", nil); err != nil {
			t.Fatalf("replacing Toggle Alt+M with LAlt must not self-conflict: %v", err)
		}
		if err := s.Bind(Toggle, "Alt+M", nil); err != nil {
			t.Fatalf("replacing Toggle LAlt with Alt+M must not self-conflict: %v", err)
		}
		// Existing saved config {Toggle: Alt+M, Hold: LAlt} must restore both keys.
		if err := s.Bind(Down, "LAlt", nil); err != nil {
			t.Fatalf("existing Hold=LAlt with Toggle=Alt+M must bind: %v", err)
		}
		if err := s.Bind(Toggle, "", nil); err != nil {
			t.Fatal(err)
		}
		held.Store(true)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		if !slices.Equal(sent, []Action{Down}) {
			t.Fatalf("expected Down on press, got %v", sent)
		}
		held.Store(false)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		if !slices.Equal(sent, []Action{Down, Up}) {
			t.Fatalf("expected Up on release, got %v", sent)
		}
		// Clearing while held closes the microphone once and releases the probe.
		held.Store(true)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		if err := s.Bind(Down, "", nil); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if !slices.Equal(sent, []Action{Down, Up, Down, Up}) || !freed.Load() {
			t.Fatalf("expected Up and probe release, sent=%v freed=%v", sent, freed.Load())
		}
	})
}

func TestSoloOptionToggleTapVsChord(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var down, chorded atomic.Bool
		var preHeld atomic.Bool
		var sent []Action
		s := &shortcuts{
			registry: fakeRegistry{},
			watch:    keyState,
			run:      func(fn func()) { fn() },
			solo: func(acc string) soloProbe {
				return soloProbe{
					pressed: down.Load,
					markDown: func() {
						chorded.Store(false)
					},
					hadChord: func() bool {
						return chorded.Load()
					},
				}
			},
		}
		s.Start(func(a Action) { sent = append(sent, a) }, func(Action, string) {})
		defer s.Close()
		if err := s.Bind(Toggle, "LAlt", nil); err != nil {
			t.Fatal(err)
		}
		// Clean short tap triggers Toggle.
		down.Store(true)
		time.Sleep(60 * time.Millisecond)
		synctest.Wait()
		down.Store(false)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		if !slices.Equal(sent, []Action{Toggle}) {
			t.Fatalf("clean tap should toggle, got %v", sent)
		}
		// Pressing Option while W/mouse is already held (chorded stays false) must still Toggle.
		preHeld.Store(true)
		down.Store(true)
		time.Sleep(60 * time.Millisecond)
		synctest.Wait()
		down.Store(false)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		preHeld.Store(false)
		if !slices.Equal(sent, []Action{Toggle, Toggle}) {
			t.Fatalf("tap while another key was already held should toggle, got %v", sent)
		}
		// Pressing a new key/button/wheel after Option went down must NOT toggle.
		down.Store(true)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		chorded.Store(true)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		down.Store(false)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		// Holding longer than 800ms must NOT toggle.
		down.Store(true)
		time.Sleep(850 * time.Millisecond)
		synctest.Wait()
		down.Store(false)
		time.Sleep(30 * time.Millisecond)
		synctest.Wait()
		if !slices.Equal(sent, []Action{Toggle, Toggle}) {
			t.Fatalf("chord or long hold must not toggle, got %v", sent)
		}
	})
}
