package client

import (
	"context"
	"embed"
	"errors"
	"io/fs"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"tsuguspeak/desktop/internal/hotkey"
)

//go:embed home
var assets embed.FS

//go:embed remote.js
var remoteScript string

const (
	name  = "TsuguSpeak"
	paper = "light-dark(#fdfdfd, #121212)"
)

// The launcher is the only page with native bindings. Each server runs in
// its own untrusted view and receives only the selected microphone actions.
var homeState = mygo.NewEvent[status]("bookmarks")
var addServer = mygo.NewEvent[bool]("add-server")
var mic = mygo.NewEvent[hotkey.Action]("mic")

type status struct {
	Shortcuts bindings
	Network   networkState
	Home      bool
	Current   string
	Servers   []string
	Pending   string
	Error     string
	Toggle    string
	Hold      string
}

type request struct {
	origin string
	cancel context.CancelFunc
	view   *mygo.WebView
}

// All desktop state belongs to the application thread.
type desktop struct {
	keys                 hotkey.Service
	keyFile              string
	recording            bool
	network              network
	update               updater
	win, prefs           *mygo.Window
	rail                 serverRail
	tray                 *mygo.Tray
	home, shown, holding *mygo.WebView
	pages                map[string]*mygo.WebView
	bookmarks            bookmarks
	current              string
	pending              *request
	status               status
	quitting             bool
}

func Run(args []string, keys hotkey.Service) error {
	app := mygo.App
	app.SetName(name)
	app.SetVersion(Version)
	if !app.RequestSingleInstanceLock() {
		return nil
	}
	dir, err := app.Path(mygo.PathUserData)
	if err != nil {
		return err
	}
	book, err := openBookmarks(dir)
	if err != nil {
		log.Printf("read bookmarks: %v", err)
	}
	d := &desktop{bookmarks: book, pages: make(map[string]*mygo.WebView)}
	d.setupNetwork(dir)
	d.initRail(dir)
	front, err := fs.Sub(assets, "home")
	if err != nil {
		return err
	}
	mygo.SetFrontend(front)
	mygo.BindAs("Launcher", &launcher{d})
	app.OnSecondInstance(func(args []string, _ string) {
		mygo.RunOnMain(func() {
			if d.win == nil {
				return
			}
			d.show()
			if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
				d.open(args[0])
			}
		})
	})
	app.OnActivate(func(visible bool) {
		if !visible && d.win != nil {
			d.show()
		}
	})
	app.OnBeforeQuit(func(e *mygo.QuitEvent) {
		if d.update.installing && !e.SessionEnding {
			e.PreventDefault()
			return
		}
		// Do not race exit cleanup against a pending DNS lookup or OS prompt.
		if d.status.Network.Busy && !e.SessionEnding {
			e.PreventDefault()
			d.network.quitWhenIdle = true
			return
		}
		d.quitting = true
	})
	app.OnQuitCanceled(func() { d.quitting = false })
	app.OnWillQuit(func(*mygo.QuitEvent) {
		d.closeRail()
		if d.pending != nil {
			d.pending.cancel()
		}
		if d.update.cancel != nil {
			d.update.cancel()
		}
		if d.update.ready != nil && !d.update.installing {
			d.update.ready.Close()
		}
		d.clearOnQuit()
		keys.Close()
		if d.tray != nil {
			d.tray.Destroy()
		}
	})
	app.WhenReady(func() {
		d.start()
		d.setupShortcuts(dir, keys)
		connect := func() {
			if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
				d.open(args[0])
			} else if len(book.list) > 0 {
				d.open(book.list[0])
			}
		}
		if d.network.routes.Pending() {
			d.route("", "", connect)
		} else {
			connect()
		}
	})
	return app.Run()
}

func (d *desktop) start() {
	d.win = mygo.NewWindow(bare(mygo.WindowOptions{
		Title: name, Width: 1090, Height: 710, MinWidth: 465, MinHeight: 440,
		StateKey: "main", BackgroundColor: paper,
		Content: ui.View(d.draw),
	}))
	d.win.OnClose(func(e *mygo.CloseEvent) {
		if d.quitting || d.tray == nil {
			return
		}
		e.PreventDefault()
		d.win.Hide()
	})
	home, err := d.win.NewWebView(mygo.WebViewOptions{BackgroundColor: paper, Page: mygo.PageOptions{PreloadScript: preload(d.win, false)}})
	if err != nil {
		log.Fatal(err)
	}
	d.home = home
	d.status.Network.Policy = webProxy(d.status.Network.Direct, false)
	p := home.Page()
	p.SetPermissionHandler(func(mygo.PermissionRequest) bool { return false })
	p.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if !strings.HasPrefix(e.URL, "mygo://localhost/") {
			e.PreventDefault()
		}
	})
	d.update.view = updateView{Version, "check", "检查更新", ""}
	followMax(d.win, d.syncFrame)
	p.OnDOMReady(func() { d.publish(); syncFrame(d.win, p) })
	if err = p.LoadURL("/"); err != nil {
		log.Fatal(err)
	}
	d.display(home)
	d.setupMenu()
	d.startRail()
}

func (d *desktop) show() {
	if d.win.IsMinimized() {
		d.win.Restore()
	}
	d.win.Show()
	d.win.Focus()
	if d.shown != nil {
		d.shown.Focus()
	}
}

func (d *desktop) display(v *mygo.WebView) {
	d.shown = v
	syncFrame(d.win, v.Page())
	if d.prefs != nil {
		d.syncPreferenceTheme(d.currentTheme())
	}
	d.win.Invalidate()
	d.title()
	d.win.Update(func() {
		if d.shown == v {
			v.Focus()
		}
	})
}

func (d *desktop) publish() {
	if d.home == nil || d.quitting {
		return
	}
	d.status.Home = d.shown == d.home
	d.status.Current = d.current
	d.status.Servers = d.bookmarks.list
	d.status.Pending = ""
	if d.pending != nil {
		d.status.Pending = d.pending.origin
	}
	_ = homeState.EmitPage(d.home.Page(), d.status)
	if d.prefs != nil {
		_ = homeState.EmitPage(d.prefs.Page(), d.status)
	}
	d.win.Invalidate()
}

func (d *desktop) cancel() {
	if r := d.pending; r != nil {
		d.pending = nil
		r.cancel()
		if r.view != nil {
			r.view.Destroy()
		}
	}
}

func (d *desktop) chooser(msg string) {
	d.cancel()
	d.status.Error = msg
	d.display(d.home)
	d.publish()
}

func (d *desktop) open(raw string) {
	if d.status.Network.Busy {
		return
	}
	d.cancel()
	origin, err := address(raw)
	if err != nil {
		d.chooser(err.Error())
		return
	}
	if pinned := d.status.Network.RouteOrigin; pinned != "" && pinned != origin {
		d.route("", "", func() { d.open(origin) })
		return
	}
	if view := d.pages[origin]; view != nil {
		d.selectPage(origin, view)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	r := &request{origin: origin, cancel: cancel}
	d.pending = r
	d.status.Error = ""
	d.display(d.home)
	d.publish()
	context.AfterFunc(ctx, func() {
		if ctx.Err() == context.DeadlineExceeded {
			mygo.RunOnMain(func() {
				if d.pending == r {
					d.chooser("连接超时，请重试")
				}
			})
		}
	})
	direct := d.status.Network.Direct
	go func() {
		err := check(ctx, origin, direct)
		mygo.RunOnMain(func() {
			if d.pending != r || d.quitting {
				return
			}
			if err != nil {
				d.chooser(err.Error())
				return
			}
			d.load(ctx, r)
		})
	}()
}

func (d *desktop) selectPage(origin string, v *mygo.WebView) {
	old := d.current
	first := d.pages[origin] != v
	card := d.rail.cards[origin]
	if card == nil {
		card = &serverCard{}
		d.rail.cards[origin] = card
		d.rail.order = append(d.rail.order, origin)
		d.saveRail()
		d.fetchFace(origin, card)
	}
	d.current = origin
	d.rail.reveal = origin
	d.pages[origin] = v
	if first {
		d.watch(origin, v)
	}
	d.display(v)
	d.status.Error = ""
	d.remember(origin, true)
	if old != "" && old != origin {
		d.retireIdle(old)
	}
}

// Only discard an idle page identified by the web UI. A connected, muted,
// loading or unresponsive room must survive switching servers.
func (d *desktop) retireIdle(origin string) {
	v := d.pages[origin]
	if v == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		// The footer action changes in settings. A call owned by a
		// different tab shows the handoff action instead of Leave.
		idle, err := v.Page().EvalContext(ctx, `
			!!document.querySelector("#me > [data-do=audio], #me > #self[data-do=set], #welcome:not([hidden]) #session:not([hidden])")
			&& !document.querySelector("#me [data-do=leave], #me [data-do=take]")`)
		if err == nil && idle == true {
			mygo.RunOnMain(func() {
				if d.pages[origin] == v && d.current != origin && !d.quitting && d.holding != v &&
					d.rail.cards[origin].page.Call == "" && !v.Page().IsAudible() && v.Page().CaptureState(mygo.CaptureMicrophone) == mygo.CaptureNone {
					d.rail.cards[origin].stopWatch()
					delete(d.pages, origin)
					v.Destroy()
					d.menus()
				}
			})
		}
	}()
}

func (d *desktop) remember(origin string, keep bool) {
	if err := d.bookmarks.update(origin, keep); err != nil {
		d.status.Error = "无法保存最近连接"
		log.Printf("save bookmarks: %v", err)
	}
	d.menus()
	d.publish()
}

func (d *desktop) shortcut(action hotkey.Action) {
	if d.recording && d.prefs != nil && action != hotkey.Up {
		// A previously registered combination goes to MyGo before the
		// focused input. Echo it to the picker instead of opening the mic.
		_ = recorded.EmitPage(d.prefs.Page(), d.status.Shortcuts.key(action))
		return
	}
	v := d.pages[d.rail.target(d.current)]
	switch action {
	case hotkey.Down:
		d.holding = v
	case hotkey.Up:
		v, d.holding = d.holding, nil
	}
	if v != nil && !v.IsDestroyed() {
		_ = mic.EmitPage(v.Page(), action)
	}
}

type launcher struct{ d *desktop }

// Each packaged page exposes only the actions of that screen.
func (l *launcher) Action(ctx context.Context, action, raw string) error {
	d := l.d
	var err error
	mygo.RunOnMain(func() {
		page := mygo.CallerPage(ctx)
		picker := action == "open" || action == "cancel" || action == "forget" || action == "step"
		if d.quitting || (picker && (d.home == nil || page != d.home.Page())) || (!picker && !d.settingsPage(page)) {
			err = errors.New("invalid launcher")
			return
		}
		switch action {
		case "step":
			if d.shown == d.home {
				if raw == "prev" {
					d.step(-1)
				} else {
					d.step(1)
				}
			}
		case "close-settings":
			d.prefs.Close()
		case "update":
			d.runUpdate(raw)
		case "record":
			d.recording = raw == "on"
		case "open":
			d.open(raw)
		case "cancel":
			d.chooser("")
		case "direct", "system":
			d.setDirect(action == "direct")
		case "forget":
			if slices.Contains(d.bookmarks.list, raw) {
				d.removeServer(raw)
			}
		default:
			err = errors.New("unknown action")
		}
	})
	return err
}
