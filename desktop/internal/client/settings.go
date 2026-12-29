package client

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo"
)

// Single-window inline views (matching Iridium's mainWin home pane): there is
// no separate floating settings window any more.
var preferenceTheme = mygo.NewEvent[bool]("appearance")

func (d *desktop) showHome(view string) {
	if d.quitting || d.home == nil {
		return
	}
	d.cancel()
	if view != "local" {
		view = "add"
		d.recording = false
	} else {
		d.status.Error = ""
	}
	d.homeView = view
	d.syncWindowTheme()
	// Avoid focusing the outgoing WebView right before switching to home (IME reactivation churn).
	d.reveal(d.shown == d.home)
	dark := d.currentDark()
	if d.shown != d.home && d.homeReady && (!d.homeDarkSet || d.homeDark != dark) {
		d.homeDark = dark
		d.homeDarkSet = true
		p := d.home.Page()
		_ = preferenceTheme.EmitPage(p, dark)
		// Apply root dark attribute immediately without stalling on rAF inside a hidden WebView.
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
			defer cancel()
			_, _ = p.EvalContext(ctx, fmt.Sprintf(`(() => {
				const dark = %t;
				document.documentElement.dataset.dark = String(dark);
				const meta = document.querySelector('meta[name="color-scheme"]');
				if (meta) meta.content = dark ? "dark" : "light";
			})()`, dark))
			mygo.RunOnMain(func() {
				if !d.quitting && d.home != nil && d.shown != d.home {
					d.display(d.home)
					d.publish()
				}
			})
		}()
		return
	}
	d.display(d.home)
	d.publish()
}

func (d *desktop) openSettings() {
	d.showHome("local")
}

func (d *desktop) toggleLocal() {
	if d.shown == d.home && d.homeView == "local" && d.pending == nil && d.returnToServer() {
		return
	}
	d.showHome("local")
}

func (d *desktop) returnToServer() bool {
	if d.current != "" {
		if v := d.pages[d.current]; v != nil && !v.IsDestroyed() {
			d.recording = false
			d.display(v)
			return true
		}
	}
	if d.homeView == "local" && len(d.rail.order) == 0 {
		d.showHome("add")
		return true
	}
	return false
}

func (d *desktop) settingsPage(page *mygo.Page) bool {
	return !d.quitting && d.home != nil && d.home.Page() == page
}

func (d *desktop) currentDark() bool {
	if card := d.rail.cards[d.current]; card != nil && card.page.Theme != "" {
		return card.page.Theme == "dark"
	}
	return d.rail.dark
}

func (d *desktop) syncWindowTheme() {
	if d.win == nil || d.quitting {
		return
	}
	dark := d.currentDark()
	bg := "#fdfdfd"
	theme := mygo.ThemeLight
	if dark {
		bg = "#121212"
		theme = mygo.ThemeDark
	}
	_ = d.win.SetBackgroundColor(bg)
	d.win.SetWindowButtonsTheme(theme)
	if d.home != nil && !d.home.IsDestroyed() {
		_ = d.home.SetBackgroundColor(bg)
	}
}

func (d *desktop) syncPreferenceTheme() {
	if d.quitting {
		return
	}
	d.syncWindowTheme()
	dark := d.currentDark()
	if d.home != nil && d.homeReady && (!d.homeDarkSet || d.homeDark != dark) {
		d.homeDark = dark
		d.homeDarkSet = true
		_ = preferenceTheme.EmitPage(d.home.Page(), dark)
	}
}
