package client

import (
	"context"
	_ "embed"
	"fmt"
	"runtime"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// Keep a titled NSWindow on macOS with native traffic lights in their standard
// title-bar geometry (matching Iridium's lit window). On Windows and Linux,
// MyGo handles the resize border of a frameless window.
func bare(o mygo.WindowOptions) mygo.WindowOptions {
	if runtime.GOOS == "darwin" {
		o.TitleBarStyle = mygo.TitleBarHidden
		o.HideWindowButtons = false
	} else {
		o.AutoHideMenuBar = true
		o.Frameless = true
	}
	return o
}

type frameState struct {
	Mac     bool    `json:"mac"`
	Lights  bool    `json:"lights"`
	Max     bool    `json:"max"`
	Inset   float32 `json:"inset"`
	Dark    bool    `json:"dark"`
	NetMode string  `json:"netMode"`
}

func (d *desktop) stateOf(w *mygo.Window) frameState {
	dark := d.currentDark()
	mode := d.netModeFor(d.current)
	if runtime.GOOS == "darwin" {
		return frameState{Mac: true, Lights: true, Max: w.IsFullScreen(), Inset: d.lastInset, Dark: dark, NetMode: mode}
	}
	return frameState{Max: w.IsMaximized(), Dark: dark, NetMode: mode}
}

var frameChange = mygo.NewEvent[frameState]("window-frame")

//go:embed chrome.js
var frameJS string

func (d *desktop) preload(w *mygo.Window, remote bool) string {
	var state frameState
	if w != nil {
		state = d.stateOf(w)
	} else {
		state.Dark = d.currentDark()
		state.NetMode = d.netModeFor(d.current)
		if runtime.GOOS == "darwin" {
			state.Mac = true
			state.Lights = true
		}
	}
	script := "installFrame(key => mygo.call('Launcher.WindowKey',key));"
	if remote {
		script = remoteScript
	}
	return fmt.Sprintf("((mac, max, lights, inset, dark, netMode) => {\n%s\n%s\n})(%t, %t, %t, %g, %t, %q);",
		frameJS, script, state.Mac, state.Max, state.Lights, state.Inset, state.Dark, state.NetMode)
}

func (d *desktop) syncPageFrame(p *mygo.Page) {
	if p != nil && d.win != nil && !d.win.IsDestroyed() {
		_ = frameChange.EmitPage(p, d.stateOf(d.win))
	}
}

func followMax(w *mygo.Window, tell func()) {
	// GTK dispatches a window-state event before gtk_window_is_maximized
	// reflects it. Read the new state on the next turn of the UI loop.
	changed := func() {
		w.Update(func() {
			if !w.IsDestroyed() {
				tell()
			}
		})
	}
	w.OnMaximize(changed)
	w.OnUnmaximize(changed)
	w.OnRestore(changed)
	w.OnEnterFullScreen(changed)
	w.OnLeaveFullScreen(changed)
}

// Only notify the visible WebView; waking a suspended hidden WebView on macOS
// blocks the main thread on RunningBoardServices process assertions.
func (d *desktop) syncFrame() {
	if d.quitting || d.win == nil {
		return
	}
	if d.shown != nil && !d.shown.IsDestroyed() {
		d.syncPageFrame(d.shown.Page())
	}
	d.win.Invalidate()
}

func windowKey(w *mygo.Window, key string) {
	if w == nil || w.IsDestroyed() {
		return
	}
	switch key {
	case "min":
		w.Minimize()
	case "max":
		w.ToggleMaximize()
	case "full":
		w.ToggleFullScreen()
	case "close":
		w.Close()
	}
}

// Local pages have a binding. Remote views stay untrusted and pass only a
// key for their own visible window through the existing per-view observer.
func (l *launcher) WindowKey(ctx context.Context, key string) {
	d := l.d
	p := mygo.CallerPage(ctx)
	mygo.RunOnMain(func() {
		if d.quitting {
			return
		}
		if d.shown == d.home && d.home != nil && p == d.home.Page() {
			windowKey(d.win, key)
		}
	})
}

type dragArea struct {
	Width float32
	Rects [][4]float32
}

// PageOptions.Untrusted intentionally disables CSS window dragging. Place
// native hit regions over the measured gaps, with the OS still responsible
// for the drag threshold, snapping, DPI changes and title bar double clicks.
func (d *desktop) dragRegions(c *ui.Context) {
	if runtime.GOOS == "linux" && !d.win.IsMaximized() && !d.win.IsFullScreen() {
		ui.Box(c).Absolute().Top(0).Left(0).Right(0).Height(5).Cursor(ui.CursorResizeNS).Hovered()
		ui.Box(c).Absolute().Bottom(0).Left(0).Right(0).Height(5).Cursor(ui.CursorResizeNS).Hovered()
		ui.Box(c).Absolute().Right(0).Top(0).Bottom(0).Width(5).Cursor(ui.CursorResizeEW).Hovered()
	}
	if d.shown == d.home {
		if runtime.GOOS == "linux" {
			ui.Box(c).Absolute().Left(0).Right(112).Top(0).Height(48).DragWindow()
		}
		return
	}
	card := d.rail.cards[d.current]
	if card == nil {
		return
	}
	area := card.page.Drag
	width, _ := c.Size()
	if d.railShown() {
		width -= railW() + 1
	}
	if area.Width <= 0 || width <= 0 || len(area.Rects) > 32 {
		return
	}
	scale := width / area.Width
	for _, rect := range area.Rects {
		x, y, w, h := rect[0]*scale, rect[1]*scale, rect[2]*scale, rect[3]*scale
		if x < 0 || w <= 0 || y < 0 || h <= 0 || y+h > 144 || x+w > width+1 {
			continue
		}
		ui.Box(c).Absolute().Left(x).Top(y).Size(w, h).DragWindow()
	}
}
