package client

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// Recent connections still decide which page opens on launch. Rail order
// changes only on an explicit drop, addition or removal.
type serverRail struct {
	file   string
	owner  string
	reveal string
	slots  chan struct{}
	order  []string
	cards  map[string]*serverCard
	quit   chan struct{}
	dark   bool
}

type serverCard struct {
	label             string
	face              ui.ImageSource
	faceURL           string
	page              pageState
	ctx               context.Context
	cancel            context.CancelFunc
	fetching, refresh bool
}

type savedCard struct {
	Origin string `json:"origin"`
	Name   string `json:"name,omitempty"`
}

type serverItem struct {
	Origin string `json:"origin"`
	Name   string `json:"name"`
	Host   string `json:"host"`
	Face   string `json:"face,omitempty"`
	Call   string `json:"call,omitempty"`
}

func (s *serverCard) displayName(origin string) string {
	if s != nil && s.label != "" {
		return s.label
	}
	u, _ := url.Parse(origin)
	if u != nil && u.Host != "" {
		return u.Host
	}
	return origin
}

func (r *serverRail) iconFile(origin string) string {
	return filepath.Join(filepath.Dir(r.file), fmt.Sprintf("face-%x", sha256.Sum256([]byte(origin))))
}

func (d *desktop) initRail(dir string) {
	r := &d.rail
	r.file = filepath.Join(dir, "rail.json")
	r.cards = make(map[string]*serverCard)
	r.quit = make(chan struct{})
	r.slots = make(chan struct{}, 3)
	var saved []savedCard
	if b, err := os.ReadFile(r.file); err == nil && json.Unmarshal(b, &saved) == nil {
		for _, item := range saved {
			if slices.Contains(d.bookmarks.list, item.Origin) && r.cards[item.Origin] == nil {
				r.order = append(r.order, item.Origin)
				r.cards[item.Origin] = &serverCard{label: item.Name}
			}
		}
	}
	for _, origin := range d.bookmarks.list {
		if r.cards[origin] == nil {
			r.order = append(r.order, origin)
			r.cards[origin] = &serverCard{}
		}
	}
}

// Static soft-pastel rail: no background 1-second timer waking the UI thread.
func (d *desktop) startRail() {
	r := &d.rail
	r.dark = mygo.Theme.IsDark()
	mygo.Theme.OnUpdated(func() {
		r.dark = mygo.Theme.IsDark()
		d.syncPreferenceTheme()
		d.win.Invalidate()
	})
	for _, origin := range r.order {
		d.fetchFace(origin, r.cards[origin])
	}
}

func (d *desktop) closeRail() {
	close(d.rail.quit)
	for _, c := range d.rail.cards {
		c.stopWatch()
	}
}

func (d *desktop) saveRail() {
	var cards []savedCard
	for _, origin := range d.rail.order {
		cards = append(cards, savedCard{origin, d.rail.cards[origin].label})
	}
	if err := saveJSON(d.rail.file, cards); err != nil {
		log.Printf("save server order: %v", err)
	}
}

func (d *desktop) serverItems() []serverItem {
	items := make([]serverItem, 0, len(d.rail.order))
	for _, origin := range d.rail.order {
		c := d.rail.cards[origin]
		u, _ := url.Parse(origin)
		host := origin
		if u != nil && u.Host != "" {
			host = u.Host
		}
		var face, call string
		if c != nil {
			face = c.faceURL
			call = c.page.Call
		}
		items = append(items, serverItem{
			Origin: origin,
			Name:   c.displayName(origin),
			Host:   host,
			Face:   face,
			Call:   call,
		})
	}
	return items
}

func (d *desktop) reorder(from, to string) {
	list := d.rail.order
	i, j := slices.Index(list, from), slices.Index(list, to)
	if i < 0 || j < 0 || i == j {
		return
	}
	d.rail.order = slices.Insert(slices.Delete(list, i, i+1), j, from)
	d.saveRail()
	d.menus()
	d.publish()
}

func (d *desktop) removeServer(origin string) {
	r := &d.rail
	c := r.cards[origin]
	if c == nil {
		return
	}
	v := d.pages[origin]
	if c.page.Call != "" || v != nil && (d.holding == v || v.Page().CaptureState(mygo.CaptureMicrophone) != mygo.CaptureNone) {
		d.open(origin)
		return
	}
	if d.pending != nil && d.pending.origin == origin {
		d.cancel()
	}
	i := slices.Index(r.order, origin)
	r.order = slices.Delete(r.order, i, i+1)
	c.stopWatch()
	delete(r.cards, origin)
	_ = os.Remove(r.iconFile(origin))
	d.saveRail()
	delete(d.pages, origin)
	active := d.current == origin
	if active {
		d.current = ""
	}
	if v != nil && d.shown == v {
		d.showHome("add")
	}
	if v != nil {
		v.Destroy()
	}
	d.remember(origin, false)
	if active && len(r.order) > 0 {
		d.open(r.order[min(i, len(r.order)-1)])
	}
}

func (d *desktop) reloadServer(origin string) {
	if v := d.pages[origin]; v != nil {
		d.fetchFace(origin, d.rail.cards[origin])
		v.Page().Reload()
		return
	}
	d.open(origin)
}

func (d *desktop) step(delta int) {
	order := d.rail.order
	if len(order) == 0 {
		return
	}
	i := slices.Index(order, d.current)
	if i < 0 && delta < 0 {
		i = 0
	}
	d.open(order[(i+len(order)+delta)%len(order)])
}

const faceLimit = 2 << 20

// The public face endpoint returns image bytes. The server name comes from
// the authenticated web header, never from the image URL or a redirect.
func (d *desktop) fetchFace(origin string, c *serverCard) {
	if c == nil {
		return
	}
	if c.fetching {
		c.refresh = true
		return
	}
	c.fetching = true
	direct, load := d.status.Network.Direct, c.face == nil
	file := d.rail.iconFile(origin)
	go func() {
		apply := func(b []byte, mime string, save bool) {
			var img ui.ImageSource
			var dataURL string
			if len(b) > 0 {
				cfg, format, err := image.DecodeConfig(bytes.NewReader(b))
				if err != nil || cfg.Width > 4096 || cfg.Height > 4096 {
					return
				}
				decoded, err := ui.DecodeBitmapScaled(b, 96)
				if err != nil {
					return
				}
				img = decoded
				if len(b) <= 256<<10 {
					if mime == "" {
						mime = "image/" + format
					}
					dataURL = "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(b)
				}
			}
			mygo.RunOnMain(func() {
				if d.quitting || d.rail.cards[origin] != c {
					return
				}
				c.face = img
				c.faceURL = dataURL
				if save {
					if img == nil {
						_ = os.Remove(file)
					} else {
						_ = os.WriteFile(file, b, 0600)
					}
				}
				d.publish()
			})
		}
		defer mygo.RunOnMain(func() {
			c.fetching = false
			if c.refresh && !d.quitting && d.rail.cards[origin] == c {
				c.refresh = false
				d.fetchFace(origin, c)
			}
		})
		select {
		case d.rail.slots <- struct{}{}:
			defer func() { <-d.rail.slots }()
		case <-d.rail.quit:
			return
		}
		if load {
			if b, err := os.ReadFile(file); err == nil && len(b) <= faceLimit {
				apply(b, "", false)
			}
		}
		client := http.Client{Transport: transportFor(direct), Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := client.Get(origin + "/v1/internal/face")
		if err != nil {
			return
		}
		if resp.StatusCode == http.StatusNotFound {
			resp.Body.Close()
			resp, err = client.Get(origin + "/tsuguspeak-144.png")
			if err != nil {
				return
			}
		}
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound {
			apply(nil, "", true)
			return
		}
		ct := resp.Header.Get("Content-Type")
		if resp.StatusCode != http.StatusOK || resp.ContentLength > faceLimit || !strings.HasPrefix(ct, "image/") {
			return
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, faceLimit+1))
		if err == nil && len(b) > 0 && len(b) <= faceLimit {
			apply(b, strings.TrimSpace(strings.Split(ct, ";")[0]), true)
		}
	}()
}
