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
	Shortcuts   bindings
	Network     networkState
	View        string
	Home        bool
	Rail        bool
	Current     string
	Servers     []string
	ServerItems []serverItem
	Pending     string
	Error       string
	Toggle      string
	Hold        string
}

type request struct {
	origin, login    string
	cancel           context.CancelFunc
	view             *mygo.WebView
	checked, painted bool
}

// All desktop state belongs to the application thread.
type desktop struct {
	keys                 hotkey.Service
	keyFile              string
	recording            bool
	network              network
	update               updater
	win                  *mygo.Window
	rail                 serverRail
	tray                 *mygo.Tray
	home, shown, holding *mygo.WebView
	homeView             string
	homeReady            bool
	homeDark             bool
	homeDarkSet          bool
	themeDark            bool
	themeSet             bool
	lastInset            float32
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
	d := &desktop{bookmarks: book, homeView: "add", pages: make(map[string]*mygo.WebView)}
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
		if d.status.Network.Busy && !e.SessionEnding {
			e.PreventDefault()
			d.network.quitWhenIdle = true
			return
		}
		d.quitting = true
	})
	app.OnQuitCanceled(func() { d.quitting = false })
	app.OnWillQuit(func(*mygo.QuitEvent) {
		d.stopRouteWatch()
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
		keys.Close()
		if d.tray != nil {
			d.tray.Destroy()
		}
	})
	app.WhenReady(func() {
		d.start()
		d.setupShortcuts(dir, keys)
		d.restoreRoute()
		if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
			d.open(args[0])
		} else if len(book.list) > 0 {
			d.open(book.list[0])
		}
	})
	return app.Run()
}

func (d *desktop) start() {
	d.win = mygo.NewWindow(bare(mygo.WindowOptions{
		Title: name, Width: 1120, Height: 720, MinWidth: 465, MinHeight: 440,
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
	home, err := d.win.NewWebView(mygo.WebViewOptions{
		BackgroundColor: paper,
		Page:            mygo.PageOptions{PreloadScript: d.preload(d.win, false)},
	})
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
	d.win.OnFocus(d.syncFrame)
	d.syncWindowTheme()
	p.OnDOMReady(func() {
		d.homeReady = true
		d.syncPreferenceTheme()
		if d.shown == d.home {
			d.emitHome()
		}
	})
	if err = p.LoadURL("/"); err != nil {
		log.Fatal(err)
	}
	d.display(home)
	d.setupMenu()
	d.startRail()
}

func (d *desktop) show() {
	d.reveal(true)
}

func (d *desktop) reveal(focusContent bool) {
	if d.win.IsMinimized() {
		d.win.Restore()
	}
	if !d.win.IsVisible() {
		d.win.Show()
	}
	if !d.win.IsFocused() {
		d.win.Focus()
	}
	if focusContent && d.shown != nil && d.pending == nil {
		d.shown.Focus()
	}
}

func (d *desktop) display(v *mygo.WebView) {
	if d.shown == d.home && v != d.home {
		d.recording = false
	}
	d.shown = v
	if v != nil && !v.IsDestroyed() {
		d.syncPageFrame(v.Page())
	}
	if v == d.home && d.homeReady {
		d.emitHome()
	}
	d.win.Invalidate()
	d.title()
	d.win.Update(func() {
		if d.shown == v && d.pending == nil && v != nil && !v.IsDestroyed() {
			v.Focus()
		}
	})
}

func (d *desktop) emitHome() {
	if d.home == nil || !d.homeReady || d.quitting || d.shown != d.home {
		return
	}
	d.status.View = d.homeView
	d.status.Home = true
	d.status.Rail = d.railShown()
	d.status.Current = d.current
	d.status.Servers = d.bookmarks.list
	d.status.ServerItems = d.serverItems()
	d.status.Pending = ""
	if d.pending != nil {
		d.status.Pending = d.pending.origin
	}
	p := d.home.Page()
	d.syncPageFrame(p)
	dark := d.currentDark()
	if !d.homeDarkSet || d.homeDark != dark {
		d.homeDark = dark
		d.homeDarkSet = true
		_ = preferenceTheme.EmitPage(p, dark)
	}
	_ = homeState.EmitPage(p, d.status)
	_ = updateState.EmitPage(p, d.update.view)
}

// publish updates desktop state and only emits IPC to d.home while d.home is
// visible, avoiding synchronous main-thread wakeups of a suspended WebView.
func (d *desktop) publish() {
	if d.home == nil || d.quitting {
		return
	}
	if d.shown == d.home && d.pending == nil {
		d.emitHome()
	}
	d.win.Invalidate()
}

func (d *desktop) cancel() {
	if r := d.pending; r != nil {
		d.pending = nil
		r.cancel()
		if r.view != nil {
			r.view.Destroy()
			r.view = nil
		}
	}
}

func (d *desktop) chooser(msg string) {
	d.cancel()
	d.status.Error = msg
	d.homeView = "add"
	d.display(d.home)
	d.publish()
}

func (d *desktop) open(raw string) {
	d.cancel()
	raw, token := loginLink(raw)
	origin, err := address(raw)
	if err != nil {
		d.chooser(err.Error())
		return
	}
	if view := d.pages[origin]; view != nil {
		d.selectPage(origin, view)
		if token != "" {
			if err := view.Page().LoadURL(entry(origin, token)); err != nil {
				d.chooser("无法打开服务器地址")
			}
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	r := &request{origin: origin, login: token, cancel: cancel}
	d.pending = r
	d.status.Error = ""
	d.win.Invalidate()
	d.title()
	context.AfterFunc(ctx, func() {
		if ctx.Err() == context.DeadlineExceeded {
			mygo.RunOnMain(func() {
				if d.pending == r {
					d.chooser("连接超时，请重试")
				}
			})
		}
	})
	d.load(ctx, r)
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
			r.checked = true
			d.finishOpen(r)
		})
	}()
}

func (d *desktop) finishOpen(r *request) {
	if d.pending != r || !r.checked || !r.painted || r.view == nil {
		return
	}
	v := r.view
	r.view = nil
	d.pending = nil
	r.cancel()
	d.selectPage(r.origin, v)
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
	d.refreshNetMode(origin, true)
	d.syncPreferenceTheme()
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
	if d.recording && d.shown == d.home && d.homeView == "local" && action != hotkey.Up {
		_ = recorded.EmitPage(d.home.Page(), d.status.Shortcuts.key(action))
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

func (l *launcher) Action(ctx context.Context, action, raw string) error {
	d := l.d
	var err error
	mygo.RunOnMain(func() {
		page := mygo.CallerPage(ctx)
		if d.quitting || d.home == nil || page != d.home.Page() {
			err = errors.New("invalid launcher")
			return
		}
		switch action {
		case "view":
			if raw == "local" || raw == "add" {
				d.showHome(raw)
			}
		case "back", "close-settings":
			d.returnToServer()
		case "step":
			if d.shown == d.home {
				if raw == "prev" {
					d.step(-1)
				} else {
					d.step(1)
				}
			}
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
