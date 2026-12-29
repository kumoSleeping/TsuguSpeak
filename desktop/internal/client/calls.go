package client

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"tsuguspeak/desktop/internal/hotkey"
)

type pageState struct {
	Key                     string
	Drag                    dragArea
	Name, Face, Theme, Call string
	Step                    int
}

// Await a DOM change instead of polling every hidden WebView. A new document
// (including a reload of the same URL) supersedes its predecessor.
func (d *desktop) watch(origin string, v *mygo.WebView) {
	card := d.rail.cards[origin]
	if card == nil || d.pages[origin] != v {
		return
	}
	card.stopWatch()
	ctx, cancel := context.WithCancel(context.Background())
	card.ctx, card.cancel = ctx, cancel
	go func() {
		for ctx.Err() == nil {
			value, err := v.Page().EvalContext(ctx, "window.tsuguNext()")
			payload, ok := value.(string)
			var next pageState
			if err != nil || !ok || len(payload) > 4096 || json.Unmarshal([]byte(payload), &next) != nil {
				return
			}
			mygo.RunOnMain(func() {
				if ctx.Err() != nil || d.quitting || card.ctx != ctx || d.pages[origin] != v {
					return
				}
				if next.Key != "" && d.shown == v && d.win.IsFocused() {
					windowKey(d.win, next.Key)
				}
				next.Name = strings.Join(strings.Fields(next.Name), " ")
				if next.Name != "" && next.Name != card.label {
					card.label = next.Name
					d.saveRail()
				}
				if card.page.Theme != next.Theme {
					card.page.Theme = next.Theme
					if d.current == origin {
						d.syncPreferenceTheme()
					}
				}
				if next.Face != card.page.Face && (card.page.Name != "" || next.Face != "") {
					d.fetchFace(origin, card)
				}
				previous := card.page.Call
				card.page = next
				if previous != "open" && next.Call == "open" {
					d.claimMic(origin)
				}
				d.title()
				d.win.Invalidate()
				if (next.Step == 1 || next.Step == -1) && d.shown == v && d.win.IsFocused() {
					d.step(next.Step)
				}
			})
			// A broken server page must not spin the bridge.
			select {
			case <-ctx.Done():
				return
			case <-time.After(16 * time.Millisecond):
			}
		}
	}()
}

func (s *serverCard) stopWatch() {
	if s.cancel != nil {
		s.cancel()
		s.cancel = nil
	}
	s.page = pageState{}
}

// Only a new foreground call may take over an already open microphone.
// "mute" is idempotent and rechecks the actual control inside the page.
func (d *desktop) claimMic(origin string) {
	for _, other := range d.rail.order {
		if other == origin || d.rail.cards[other].page.Call != "open" {
			continue
		}
		mute := other
		if d.current != origin {
			mute = origin
		}
		if v := d.pages[mute]; v != nil && !v.IsDestroyed() {
			_ = mic.EmitPage(v.Page(), hotkey.Action("mute"))
		}
	}
}

// An open microphone takes priority over a muted call. The selected page
// breaks ties only if it owns a call. An idle page is never a fallback.
func (r *serverRail) target(current string) string {
	for _, state := range []string{"open", "muted"} {
		if c := r.cards[current]; c != nil && c.page.Call == state {
			return current
		}
		if c := r.cards[r.owner]; c != nil && c.page.Call == state {
			return r.owner
		}
		for _, origin := range r.order {
			if r.cards[origin].page.Call == state {
				return origin
			}
		}
	}
	return ""
}

func (d *desktop) title() {
	if d.win == nil || d.quitting {
		return
	}
	title := name
	if d.shown != d.home && d.current != "" {
		title = d.current + " — " + name
	}
	d.rail.owner = d.rail.target(d.current)
	if owner := d.rail.owner; owner != "" && (d.shown == d.home || d.current != owner) {
		c := d.rail.cards[owner]
		title = c.displayName(owner) + " " + callLabel(c.page.Call) + "   " + title
	}
	d.win.SetTitle(title)
}

func callLabel(state string) string {
	switch state {
	case "muted":
		return "已闭麦"
	case "open":
		return "通话中  开麦"
	}
	return ""
}
