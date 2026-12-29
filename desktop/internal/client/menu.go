package client

import (
	_ "embed"
	"fmt"
	"log"
	"runtime"

	"github.com/egoist/mygo"
)

//go:embed icons/window.png
var windowIcon []byte

//go:embed icons/dock.png
var dockIcon []byte

//go:embed icons/tray.png
var trayIcon []byte

//go:embed icons/template.png
var trayTemplate []byte

func item(label, acc string, click func()) *mygo.MenuItem {
	return &mygo.MenuItem{Label: label, Accelerator: acc, Click: func(*mygo.MenuItem, *mygo.Window) { click() }}
}

func (d *desktop) setupMenu() {
	icon := trayIcon
	mac := runtime.GOOS == "darwin"
	if mac {
		if err := mygo.App.Dock.SetIcon(dockIcon); err != nil {
			log.Printf("dock icon: %v", err)
		}
		icon = trayTemplate
	} else if runtime.GOOS != "windows" {
		// On Windows let MyGo use the multi-size icon group from the EXE.
		// SetIcon would resample one photo for both large and small icons.
		if err := d.win.SetIcon(windowIcon); err != nil {
			log.Printf("window icon: %v", err)
		}
	}
	tray, err := mygo.NewTray(mygo.TrayOptions{ID: "tsuguspeak", ToolTip: name, Icon: icon, IconIsTemplate: mac})
	if err != nil {
		log.Printf("tray: %v", err)
	} else {
		d.tray = tray
	}
	d.menus()
}

func (d *desktop) menus() {
	servers := d.rail.order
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
		}), item("桌面设置", "CmdOrCtrl+,", d.openSettings), d.networkMenu(), d.updateMenu())
		if !tray {
			items = append(items, item("下一个服务器", "Ctrl+Tab", func() { d.step(1) }), item("上一个服务器", "Ctrl+Shift+Tab", func() { d.step(-1) }))
		}
		if d.current != "" {
			items = append(items, item("在浏览器中打开", "", func() { openLink(d.current) }))
		}
		if len(servers) > 0 {
			items = append(items, mygo.Separator())
		}
		for index, origin := range servers {
			title := origin
			if d.pages[origin] != nil {
				title = "●  " + title
			}
			acc := ""
			if !tray && index < 9 {
				acc = fmt.Sprintf("CmdOrCtrl+%d", index+1)
			}
			items = append(items, item(title, acc, func() {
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
