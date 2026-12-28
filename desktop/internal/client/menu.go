package client

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"log"
	"runtime"
	"slices"

	"github.com/egoist/mygo"
)

// The five bars stay legible in the small monochrome menu bar icon.
func waveIcon() []byte {
	i := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	for n, h := range []int{4, 9, 14, 8, 5} {
		x := 2 + 6*n
		draw.Draw(i, image.Rect(x, 16-h, x+4, 16+h), image.NewUniform(color.Black), image.Point{}, draw.Src)
	}
	var b bytes.Buffer
	_ = png.Encode(&b, i)
	return b.Bytes()
}

func item(label, acc string, click func()) *mygo.MenuItem {
	return &mygo.MenuItem{Label: label, Accelerator: acc, Click: func(*mygo.MenuItem, *mygo.Window) { click() }}
}

func (d *desktop) setupMenu() {
	icon := waveIcon()
	d.win.SetIcon(icon)
	tray, err := mygo.NewTray(mygo.TrayOptions{ID: "tsuguspeak", ToolTip: name, Icon: icon, IconIsTemplate: true})
	if err != nil {
		log.Printf("tray: %v", err)
	} else {
		d.tray = tray
	}
	d.menus()
}

func (d *desktop) menus() {
	servers := slices.Clone(d.bookmarks.list)
	for origin := range d.pages {
		if !slices.Contains(servers, origin) {
			servers = append(servers, origin)
		}
	}
	entries := func(tray bool) []*mygo.MenuItem {
		var items []*mygo.MenuItem
		if tray {
			items = append(items, item("显示窗口", "", d.show))
		}
		items = append(items, item("服务器列表", "CmdOrCtrl+L", func() {
			d.chooser("")
			d.show()
		}))
		items = append(items, item("刷新页面", "", func() {
			if d.shown != nil && !d.shown.IsDestroyed() {
				d.shown.Page().Reload()
			}
		}), d.networkMenu(), d.updateMenu())
		if d.current != "" {
			items = append(items, item("在浏览器中打开", "", func() { openLink(d.current) }))
		}
		if len(servers) > 0 {
			items = append(items, mygo.Separator())
		}
		for _, origin := range servers {
			title := origin
			if d.pages[origin] != nil {
				title = "●  " + title
			}
			items = append(items, item(title, "", func() {
				d.open(origin)
				d.show()
			}))
		}
		if tray || runtime.GOOS != "darwin" {
			items = append(items, mygo.Separator(), item("退出 "+name, "CmdOrCtrl+Q", mygo.App.Quit))
		}
		return items
	}
	if d.tray != nil {
		d.tray.SetMenu(mygo.NewMenu(entries(true)))
	}
	serversMenu := &mygo.MenuItem{Label: "服务器", Submenu: entries(false)}
	if runtime.GOOS == "darwin" {
		mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{{Role: mygo.RoleAppMenu}, serversMenu, {Role: mygo.RoleEditMenu}, {Role: mygo.RoleWindowMenu}}))
	} else {
		d.win.SetMenu(mygo.NewMenu([]*mygo.MenuItem{serversMenu}))
	}
}
