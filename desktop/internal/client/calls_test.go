package client

import "testing"

// A hotkey may start publishing audio, so a visible server without a local
// call must never receive it. Muting the background call must not redirect
// the next press to an unrelated muted room.
func TestCallShortcutDestination(t *testing.T) {
	r := serverRail{order: []string{"a", "b", "idle"}, cards: map[string]*serverCard{
		"a": {}, "b": {}, "idle": {},
	}}
	check := func(current, want string) {
		t.Helper()
		if got := r.target(current); got != want {
			t.Fatalf("selected %q: shortcut goes to %q, want %q", current, got, want)
		}
	}
	check("idle", "")
	r.cards["b"].page.Call = "muted"
	check("idle", "b")
	r.cards["a"].page.Call = "muted"
	r.cards["b"].page.Call = "open"
	check("a", "b")
	r.owner = "b"
	r.cards["b"].page.Call = "muted"
	check("idle", "b")
	check("a", "a")
	r.cards["b"].page.Call = ""
	check("idle", "a")
}
