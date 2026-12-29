package client

import (
	"log"
	"strings"

	"github.com/egoist/mygo"
)

// Only the packaged child window owns settings. Opening or closing it never
// changes the server selected in the main window or its WebView hierarchy.
func (d *desktop) openSettings() {
	if d.quitting {
		return
	}
	if w := d.prefs; w != nil {
		if w.IsMinimized() {
			w.Restore()
		}
		w.Show()
		w.Focus()
		return
	}
	d.show()
	w := mygo.NewWindow(bare(mygo.WindowOptions{
		Title: "桌面设置", Parent: d.win, Width: 380, Height: 454, MinWidth: 344, MinHeight: 320,
		UseContentSize: true, Hidden: true, BackgroundColor: paper, SkipTaskbar: true,
		Page: mygo.PageOptions{PreloadScript: preload(nil, false)},
	}))
	d.prefs = w
	p := w.Page()
	followMax(w, func() { syncFrame(w, p) })
	p.SetPermissionHandler(func(mygo.PermissionRequest) bool { return false })
	p.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if !strings.HasPrefix(e.URL, "mygo://localhost/") {
			e.PreventDefault()
		}
	})
	w.OnClosed(func() {
		if d.prefs == w {
			d.prefs = nil
			d.recording = false
			if !d.quitting {
				d.win.Invalidate()
			}
		}
	})
	p.OnDOMReady(func() {
		if d.prefs != w || d.quitting {
			return
		}
		syncFrame(w, p)
		d.publish()
		d.syncPreferenceTheme(d.currentTheme())
		_ = updateState.EmitPage(p, d.update.view)
		w.Show()
		w.Focus()
		d.win.Invalidate()
	})
	if err := p.LoadURL("/settings.html"); err != nil {
		log.Printf("open settings: %v", err)
		w.Destroy()
	}
}

func (d *desktop) settingsPage(page *mygo.Page) bool {
	return !d.quitting && d.prefs != nil && d.prefs.Page() == page
}

var preferenceTheme = mygo.NewEvent[bool]("appearance")

func (d *desktop) currentTheme() string {
	if card := d.rail.cards[d.current]; card != nil && d.shown != d.home {
		return card.page.Theme
	}
	return ""
}
func (d *desktop) syncPreferenceTheme(theme string) {
	if d.prefs != nil {
		_ = preferenceTheme.EmitPage(d.prefs.Page(), theme == "dark" || theme == "" && d.rail.dark)
	}
}
