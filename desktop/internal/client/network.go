package client

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"

	"tsuguspeak/desktop/internal/direct"
)

type networkState struct {
	Direct      bool
	Policy      string
	Process     string
	RouteIP     string
	RouteOrigin string
	Busy        bool
	Problem     string
}

type network struct {
	settings     string
	routes       *direct.Manager
	quitWhenIdle bool
}

func (d *desktop) setupNetwork(dir string) {
	d.network = network{settings: filepath.Join(dir, "direct.json"), routes: direct.New(dir)}
	n := &d.status.Network
	n.Process = direct.Process(runtime.GOOS)
	if b, err := os.ReadFile(d.network.settings); err == nil {
		if json.Unmarshal(b, &n.Direct) != nil {
			n.Problem = "无法读取代理偏好"
		}
	}
	webProxy(n.Direct, true)
}

func (d *desktop) setDirect(value bool) {
	n := &d.status.Network
	if n.Direct == value {
		return
	}
	if err := saveJSON(d.network.settings, value); err != nil {
		n.Problem = "无法保存代理偏好"
		log.Print(err)
		d.chooser("")
		return
	}
	n.Direct = value
	n.Policy = webProxy(value, false)
	n.Problem = ""
	d.menus()
	d.publish()
}

func (d *desktop) networkMenu() *mygo.MenuItem {
	n := d.status.Network
	mode := func(title string, on bool) *mygo.MenuItem {
		it := item(title, "", func() { d.setDirect(on) })
		it.Type = mygo.MenuItemRadio
		it.Checked = n.Direct == on
		return it
	}
	items := []*mygo.MenuItem{mode("跟随系统代理", false), mode("直连（忽略系统代理）", true)}
	if n.Policy != "" {
		items = append(items, &mygo.MenuItem{Label: n.Policy, Disabled: true})
	}
	items = append(items, mygo.Separator(), item("直连规则与 TUN…", "", func() {
		d.chooser("")
		d.show()
		_ = expandNetwork.EmitPage(d.home.Page(), true)
	}))
	return &mygo.MenuItem{Label: "代理直连", Submenu: items}
}

var expandNetwork = mygo.NewEvent[bool]("network-open")

type preview struct {
	Rules, Script, Problem string
	IPs                    []string
}

func resolve(ctx context.Context, origin string) (direct.Target, error) {
	u, err := url.Parse(origin)
	if err != nil {
		return direct.Target{}, errAddress
	}
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return direct.Resolve(wait, u.Hostname(), net.DefaultResolver.LookupNetIP)
}

func (l *launcher) local(ctx context.Context) bool {
	ok := false
	mygo.RunOnMain(func() {
		d := l.d
		ok = d.home != nil && mygo.CallerPage(ctx) == d.home.Page() && d.shown == d.home && !d.quitting
	})
	return ok
}

// Preview never asks for privileges. All rule text stays in the launcher.
func (l *launcher) Preview(ctx context.Context, raw string) (preview, error) {
	if !l.local(ctx) {
		return preview{}, errAddress
	}
	origin, err := address(raw)
	if err != nil {
		return preview{Problem: errAddress.Error()}, nil
	}
	t, err := resolve(ctx, origin)
	p := preview{Rules: strings.Join(t.Rules(), "\n")}
	if p.Rules != "" {
		p.Script = t.Script(runtime.GOOS)
	}
	for _, ip := range t.IPs {
		p.IPs = append(p.IPs, ip.String())
	}
	if err != nil {
		p.Problem = err.Error()
	} else if len(t.IPs) == 0 {
		p.Problem = "没有可用的公网 IPv4。请检查 DNS 或 Fake IP 模式。"
	}
	return p, nil
}

func (l *launcher) Copy(ctx context.Context, text string) error {
	if !l.local(ctx) || text == "" || len(text) > 65536 {
		return errAddress
	}
	return mygo.Clipboard.Write(transfer.TextData(text))
}

// An empty origin requests cleanup. The native operation runs off the UI
// thread. A new server can only take over after the old route is gone.
func (d *desktop) route(origin, ip string, then func()) {
	n := &d.status.Network
	if n.Busy || d.update.installing {
		return
	}
	n.Busy = true
	n.Problem = ""
	d.publish()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		var r direct.Record
		var err error
		if origin == "" {
			r, err = d.network.routes.Disable(ctx)
		} else {
			var target direct.Target
			target, err = resolve(ctx, origin)
			if err == nil {
				addr, _ := netip.ParseAddr(ip)
				r, err = d.network.routes.Enable(ctx, origin, target, addr)
			}
		}
		mygo.RunOnMain(func() {
			if d.quitting {
				return
			}
			n.Busy = false
			if d.network.quitWhenIdle {
				d.network.quitWhenIdle = false
				mygo.App.Quit()
				return
			}
			n.RouteOrigin, n.RouteIP = r.Origin, ""
			if r.IP.IsValid() {
				n.RouteIP = r.IP.String()
			}
			if err != nil {
				n.Problem = err.Error()
				d.chooser("")
				return
			}
			d.publish()
			if then != nil {
				then()
			}
		})
	}()
}

func (d *desktop) clearOnQuit() {
	if !d.network.routes.Pending() && !d.status.Network.Busy {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := d.network.routes.Disable(ctx); err != nil {
		log.Printf("route cleanup pending: %v", err)
	}
}

func (l *launcher) Route(ctx context.Context, raw, ip string) error {
	if !l.local(ctx) {
		return errAddress
	}
	origin := ""
	if ip != "" {
		var err error
		origin, err = address(raw)
		if err != nil {
			return err
		}
	}
	var err error
	mygo.RunOnMain(func() {
		d := l.d
		if d.pending != nil || d.quitting || d.status.Network.Busy || d.shown != d.home {
			err = errors.New("请稍后重试")
			return
		}
		d.route(origin, ip, nil)
	})
	return err
}
