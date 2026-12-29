package client

import (
	"context"
	"log"
	"net/url"
	"time"

	"github.com/egoist/mygo"
)

func sameOrigin(origin, raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return false
	}
	actual, err := address(u.Scheme + "://" + u.Host)
	return err == nil && origin == actual
}

func microphone(origin string, req mygo.PermissionRequest) bool {
	return sameOrigin(origin, req.Origin) && len(req.Permissions) == 1 && req.Permissions[0] == mygo.PermissionMicrophone
}

func (d *desktop) load(ctx context.Context, r *request) {
	v, err := d.win.NewWebView(mygo.WebViewOptions{
		BackgroundColor: paper,
		Page: mygo.PageOptions{
			Untrusted:            true,
			PreloadScript:        preload(d.win, true),
			Autoplay:             mygo.AutoplayAllow,
			BackgroundThrottling: mygo.ThrottlingOff,
		},
	})
	if err != nil {
		log.Print(err)
		d.chooser("无法打开网页")
		return
	}
	r.view = v
	enableAudio(d.win.NativeHandle())
	p := v.Page()
	d.downloads(v, r.origin)
	p.SetPermissionHandler(func(req mygo.PermissionRequest) bool { return microphone(r.origin, req) })
	p.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if !sameOrigin(r.origin, e.URL) {
			e.PreventDefault()
			if e.UserInitiated {
				openLink(e.URL)
			}
		}
	})
	p.SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
		if req.UserInitiated {
			openLink(req.URL)
		}
		return nil
	})
	p.OnDOMReady(func() {
		syncFrame(d.win, p)
		if d.pending != r {
			if d.pages[r.origin] == v {
				d.watch(r.origin, v)
			}
			return
		}
		go func() {
			// Give the page time to paint. Older servers may omit the signal.
			wait, cancel := context.WithTimeout(ctx, 1800*time.Millisecond)
			defer cancel()
			_, _ = p.EvalContext(wait, "window.tsuguPainted")
			mygo.RunOnMain(func() {
				if d.pending != r || d.quitting {
					return
				}
				if !sameOrigin(r.origin, p.URL()) {
					d.chooser("服务器地址已更改")
					return
				}
				d.pending = nil
				r.cancel()
				d.selectPage(r.origin, v)
			})
		}()
	})
	p.OnDidFailLoad(func(*mygo.LoadError) {
		if d.pending == r {
			d.win.Update(func() {
				if d.pending == r {
					d.chooser("网页加载失败，请重试")
				}
			})
		}
	})
	p.OnRenderProcessGone(func(string) {
		d.win.Update(func() {
			if d.quitting {
				return
			}
			if d.pending == r {
				d.chooser("网页已关闭，请重试")
				return
			}
			if d.pages[r.origin] != v {
				return
			}
			d.rail.cards[r.origin].stopWatch()
			delete(d.pages, r.origin)
			if d.current == r.origin {
				d.current = ""
				d.chooser("网页已关闭，请重新连接")
			}
			v.Destroy()
			d.menus()
		})
	})
	if err := p.LoadURL(r.origin + "/"); err != nil {
		d.chooser("无法打开服务器地址")
	}
}

func openLink(raw string) {
	u, err := url.Parse(raw)
	if err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && u.User == nil {
		go func() { _ = mygo.Shell.OpenExternal(raw) }()
	}
}
