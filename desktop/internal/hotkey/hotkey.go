// Package hotkey adapts system accelerators to the web client's voice controls.
package hotkey

import (
	"log"
	"time"

	"github.com/egoist/mygo"
)

type Action string

const (
	Toggle Action = "toggle"
	Down   Action = "down"
	Up     Action = "up"
)

// Service delivers actions on MyGo's UI thread. A held key ends on release or Close.
type Service interface {
	Start(func(Action), func(string, string))
	Close()
}

type shortcuts struct {
	send    func(Action)
	held    Action
	closed  bool
	timer   *time.Timer
	release func()
}

func New() Service { return &shortcuts{} }

func (s *shortcuts) Start(send func(Action), labels func(string, string)) {
	s.send = send
	press, free := keyState()
	s.release = free
	var toggle, hold string
	show := func() { labels(toggle, hold) }
	bind := func(acc, title string, label *string, fire func()) {
		opts := mygo.GlobalShortcutOptions{Description: title, OnKeys: func(keys string) {
			*label = keys
			show()
		}}
		if err := mygo.GlobalShortcut.RegisterWith(acc, opts, fire); err != nil {
			log.Println(err)
			return
		}
		*label = acc
	}
	// The portal reports activations. Native backends can repeat a press
	// until key-up, so latch the action for the whole chord.
	trigger := func(action Action) func() {
		return func() {
			if s.closed || s.held != "" {
				return
			}
			if press != nil && press(action) {
				s.held = action
				s.poll(press)
			} else if action == Down {
				return
			}
			send(action)
		}
	}
	bind("Ctrl+Shift+M", "开闭麦", &toggle, trigger(Toggle))
	if press != nil {
		bind("Ctrl+Shift+Space", "按住说话", &hold, trigger(Down))
	}
	show()
}

func (s *shortcuts) poll(pressed func(Action) bool) {
	s.timer = time.AfterFunc(24*time.Millisecond, func() {
		mygo.RunOnMain(func() {
			if s.closed {
				return
			}
			if pressed(s.held) {
				s.poll(pressed)
				return
			}
			if s.held == Down {
				s.send(Up)
			}
			s.held = ""
		})
	})
}

func (s *shortcuts) Close() {
	s.closed = true
	if s.timer != nil {
		s.timer.Stop()
	}
	if s.held == Down {
		s.send(Up)
	}
	mygo.GlobalShortcut.UnregisterAll()
	if s.release != nil {
		s.release()
	}
}
