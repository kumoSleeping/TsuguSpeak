package client

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/netproxy"
	"github.com/egoist/mygo/transfer"

	"tsuguspeak/desktop/internal/direct"
)

type networkState struct {
	Direct      bool
	Policy      string
	Process     string
	RouteIP     string
	RouteOrigin string
	RouteDevice string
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

// restoreRoute syncs the UI state with an already-active host route on launch
// (zero elevation prompt when the kernel route is still present, or re-applies
// it if the OS rebooted while TUN bypass was left enabled).
func (d *desktop) restoreRoute() {
	if !d.network.routes.Pending() {
		return
	}
	n := &d.status.Network
	n.Busy = true
	d.publish()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		r, err := d.network.routes.Restore(ctx)
		mygo.RunOnMain(func() {
			if d.quitting {
				return
			}
			n.Busy = false
			n.RouteOrigin, n.RouteIP, n.RouteDevice = r.Origin, "", r.Name
			if r.IP.IsValid() {
				n.RouteIP = r.IP.String()
			}
			if err != nil {
				n.Problem = err.Error()
			}
			d.menus()
			d.syncFrame()
			d.publish()
		})
	}()
}

func (d *desktop) setDirect(value bool) {
	n := &d.status.Network
	if n.Direct == value {
		return
	}
	if err := saveJSON(d.network.settings, value); err != nil {
		n.Problem = "无法保存代理偏好"
		log.Print(err)
		d.openSettings()
		d.publish()
		return
	}
	n.Direct = value
	n.Policy = webProxy(value, false)
	n.Problem = ""
	d.menus()
	d.syncFrame()
	d.publish()
}

// netModeFor reports the active local proxy / TUN / TUN-bypass state for origin.
// When neither a proxy nor a TUN tunnel is active, it returns "" so nothing is shown.
func (d *desktop) netModeFor(origin string) string {
	if origin == "" {
		return ""
	}
	tunOn := direct.HasActiveTUN()
	bypassOn := d.status.Network.RouteIP != "" && d.status.Network.RouteOrigin == origin
	sysProxy := false
	if u, err := url.Parse(origin); err == nil && u.Host != "" {
		if tr := netproxy.Transport(); tr != nil && tr.Proxy != nil {
			p, err := tr.Proxy(&http.Request{URL: u})
			sysProxy = err == nil && p != nil
		}
	}
	// On macOS, WKWebView always follows the system HTTP/HTTPS/SOCKS proxy while
	// WebRTC UDP follows the kernel routing table (TUN or our /32 bypass route).
	proxyUsed := sysProxy && (runtime.GOOS == "darwin" || !d.status.Network.Direct)
	proxyBypassed := sysProxy && runtime.GOOS != "darwin" && d.status.Network.Direct

	switch {
	case tunOn && bypassOn:
		return "已绕过 TUN"
	case tunOn:
		return "TUN 模式"
	case proxyUsed:
		return "系统代理"
	case proxyBypassed:
		return "已绕过代理"
	default:
		return ""
	}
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
	items = append(items, mygo.Separator(), item("直连规则与 TUN…", "", d.openSettings))
	return &mygo.MenuItem{Label: "代理直连", Submenu: items}
}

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
		ok = d.settingsPage(mygo.CallerPage(ctx))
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
		u, _ := url.Parse(origin)
		if ip, parseErr := netip.ParseAddr(u.Hostname()); parseErr != nil || !ip.IsLoopback() && !ip.IsPrivate() {
			p.Problem = "未解析到公网 IPv4"
		}
	}
	return p, nil
}

func (l *launcher) Copy(ctx context.Context, text string) error {
	if !l.local(ctx) || text == "" || len(text) > 65536 {
		return errAddress
	}
	return mygo.Clipboard.Write(transfer.TextData(text))
}

// An empty origin requests cleanup. If switching TUN bypass directly from one
// server to another, remove the previous host route first.
func (d *desktop) route(origin, ip string, then func()) {
	n := &d.status.Network
	if n.Busy || d.update.installing {
		return
	}
	n.Busy = true
	n.Problem = ""
	d.publish()
	replacing := origin != "" && d.network.routes.Pending()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		var r direct.Record
		var err error
		if origin == "" {
			r, err = d.network.routes.Disable(ctx)
		} else {
			if replacing {
				if r, err = d.network.routes.Disable(ctx); err != nil {
					goto done
				}
			}
			var target direct.Target
			target, err = resolve(ctx, origin)
			if err == nil {
				addr, _ := netip.ParseAddr(ip)
				r, err = d.network.routes.Enable(ctx, origin, target, addr)
			}
		}
	done:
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
			n.RouteOrigin, n.RouteIP, n.RouteDevice = r.Origin, "", r.Name
			if r.IP.IsValid() {
				n.RouteIP = r.IP.String()
			}
			if err != nil {
				n.Problem = err.Error()
				d.openSettings()
				d.publish()
				return
			}
			d.menus()
			d.syncFrame()
			d.publish()
			if then != nil {
				then()
			}
		})
	}()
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
		if d.pending != nil || d.quitting || d.status.Network.Busy || !d.settingsPage(mygo.CallerPage(ctx)) {
			err = errors.New("请稍后重试")
			return
		}
		d.route(origin, ip, nil)
	})
	return err
}
