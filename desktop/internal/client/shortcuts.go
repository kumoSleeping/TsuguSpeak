package client

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"

	"tsuguspeak/desktop/internal/hotkey"
)

var recorded = mygo.NewEvent[string]("shortcut-pressed")

// Keep the requested accelerators separate from the keys actually granted
// by the OS. A denied or conflicting binding must remain clearable.
type bindings struct {
	Toggle string
	Hold   string
}

func (b bindings) key(action hotkey.Action) string {
	if action == hotkey.Toggle {
		return b.Toggle
	}
	return b.Hold
}

func (d *desktop) setupShortcuts(dir string, keys hotkey.Service) {
	d.keys = keys
	d.keyFile = filepath.Join(dir, "shortcuts.json")
	keys.Start(d.shortcut, func(action hotkey.Action, display string) {
		if action == hotkey.Toggle {
			d.status.Toggle = display
		} else {
			d.status.Hold = display
		}
		d.publish()
	})
	data, err := os.ReadFile(d.keyFile)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	var saved bindings
	if err != nil || json.Unmarshal(data, &saved) != nil {
		log.Print("Cannot read desktop shortcuts")
		return
	}
	d.status.Shortcuts = saved
	for _, action := range []hotkey.Action{hotkey.Toggle, hotkey.Down} {
		if key := saved.key(action); key != "" {
			if err := keys.Bind(action, key, nil); err != nil {
				log.Printf("restore %s: %v", action, err)
			}
		}
	}
	d.publish()
}

func (l *launcher) Bind(ctx context.Context, kind, acc string) error {
	d := l.d
	var err error
	mygo.RunOnMain(func() {
		if d.home == nil || d.shown != d.home || mygo.CallerPage(ctx) != d.home.Page() || d.quitting {
			err = errors.New("invalid launcher")
			return
		}
		next := d.status.Shortcuts
		var action hotkey.Action
		switch kind {
		case "toggle":
			action = hotkey.Toggle
			next.Toggle = acc
		case "hold":
			action = hotkey.Down
			next.Hold = acc
		default:
			err = errors.New("未知快捷键")
			return
		}
		if acc != "" && next.Toggle == next.Hold {
			err = errors.New("快捷键已绑定")
			return
		}
		err = d.keys.Bind(action, acc, func() error {
			if e := saveJSON(d.keyFile, next); e != nil {
				log.Printf("save shortcuts: %v", e)
				return errors.New("无法保存快捷键")
			}
			d.status.Shortcuts = next
			return nil
		})
	})
	return err
}
