package client

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/egoist/mygo"

	"tsuguspeak/desktop/internal/update"
)

// Version is set from the release tag by scripts/release.sh.
var Version = "dev"

type updateView struct {
	Version, Action, Button, Message string
}

type updater struct {
	view       updateView
	offer      *update.Release
	ready      *update.Prepared
	cancel     context.CancelFunc
	installing bool
}

var updateState = mygo.NewEvent[updateView]("desktop-update")
var expandUpdate = mygo.NewEvent[bool]("update-open")

func (d *desktop) showUpdate(action, button, message string) {
	d.update.view = updateView{Version, action, button, message}
	if !d.quitting {
		_ = updateState.EmitPage(d.home.Page(), d.update.view)
	}
}

func (d *desktop) updateMenu() *mygo.MenuItem {
	label := "检查更新"
	if d.update.view.Action != "check" {
		label = "客户端更新…"
	}
	return item(label, "", func() {
		d.chooser("")
		d.show()
		_ = expandUpdate.EmitPage(d.home.Page(), true)
		if d.update.view.Action == "check" {
			d.runUpdate("check")
		}
	})
}

// The local launcher can request the next displayed action. It never supplies
// a download address, filename or install target.
func (d *desktop) runUpdate(action string) {
	u := &d.update
	if d.shown != d.home || action == "" || u.view.Action != action || d.status.Network.Busy || d.quitting {
		return
	}
	offer, ready := u.offer, u.ready
	timeout := 30 * time.Second
	switch action {
	case "check":
		d.showUpdate("", "检查中", "")
	case "download":
		timeout = 5 * time.Minute
		d.showUpdate("", "下载中", offer.Tag)
	case "install":
		u.installing = true
		d.showUpdate("", "安装中", offer.Tag)
	default:
		return
	}
	d.menus()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	u.cancel = cancel
	direct := d.status.Network.Direct
	go func() {
		defer cancel()
		var err error
		switch action {
		case "check":
			offer, err = update.Check(ctx, transportFor(direct), os.Getenv("TSUGUSPEAK_UPDATE_SOURCE"), Version)
		case "download":
			var exe string
			exe, err = os.Executable()
			if err == nil {
				ready, err = offer.Prepare(ctx, transportFor(direct), exe, func(percent int) {
					mygo.RunOnMain(func() {
						if !d.quitting {
							d.showUpdate("", fmt.Sprintf("下载 %d%%", percent), offer.Tag)
						}
					})
				})
			}
		case "install":
			err = ready.Install(ctx)
			ready.Close()
			ready = nil
		}
		mygo.RunOnMain(func() {
			u.cancel = nil
			u.installing = false
			if d.quitting {
				if ready != nil {
					ready.Close()
				}
				return
			}
			u.offer, u.ready = offer, ready
			switch {
			case err != nil:
				u.offer = nil
				msg := "更新失败，请重试"
				switch {
				case errors.Is(err, update.ErrArchive):
					msg = "更新包无效"
				case errors.Is(err, os.ErrPermission):
					msg = "安装目录不可写"
				case errors.Is(err, context.DeadlineExceeded):
					msg = "更新超时"
				case len(err.Error()) <= 60:
					msg = err.Error()
				}
				log.Printf("desktop update: %v", err)
				d.showUpdate("check", "重新检查", msg)
			case action == "install":
				mygo.App.Relaunch()
				return
			case ready != nil:
				msg := offer.Tag + " 已就绪"
				if len(d.pages) > 0 {
					msg += "，重启会结束通话"
				}
				d.showUpdate("install", "安装并重启", msg)
			case offer != nil:
				d.showUpdate("download", "下载 "+offer.Tag, "")
			default:
				d.showUpdate("check", "检查更新", "已是最新版本")
			}
			d.menus()
		})
	}()
}
