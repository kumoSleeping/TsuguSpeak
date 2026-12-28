// Package hotkey adapts opt-in system shortcuts to the web client's voice controls.
package hotkey

import (
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

type Action string

const (
	Toggle Action = "toggle"
	Down   Action = "down"
	Up     Action = "up"
)

// All calls and notifications run on the application's UI thread.
type Service interface {
	Start(send func(Action), label func(Action, string))
	Bind(action Action, accelerator string, save func() error) error
	Close()
}

type registry interface {
	RegisterWith(string, mygo.GlobalShortcutOptions, func()) error
	Unregister(string)
}

type binding struct {
	action  Action
	acc     string
	display string
	pressed func() bool
	release func()
}

type shortcuts struct {
	registry registry
	watch    func([]string) (func() bool, func())
	send     func(Action)
	label    func(Action, string)
	active   map[Action]*binding
	held     *binding
	timer    *time.Timer
}

func New() Service {
	return &shortcuts{registry: mygo.GlobalShortcut, watch: keyState}
}

func (s *shortcuts) Start(send func(Action), label func(Action, string)) {
	s.send, s.label = send, label
	s.active = make(map[Action]*binding)
}

// The picker emits modifiers in a fixed order. Accept only keys whose
// release the native implementations can identify.
var validKey = regexp.MustCompile(`^(Ctrl\+)?(Alt\+)?(Shift\+)?(Super\+)?([A-Z0-9]|F([1-9]|1[0-9]|20)|Space|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Left|Right|Up|Down)$`)

// Acquire the replacement before dropping the old registration. A failed
// bind or settings write leaves the working shortcut unchanged.
func (s *shortcuts) Bind(action Action, acc string, save func() error) error {
	if action != Toggle && action != Down {
		return errors.New("未知快捷键")
	}
	old := s.active[action]
	if old != nil && old.acc == acc {
		return nil
	}
	var next *binding
	if acc != "" {
		if !validKey.MatchString(acc) {
			return errors.New("不支持此按键")
		}
		for _, b := range s.active {
			if b.acc == acc {
				return errors.New("快捷键已绑定")
			}
		}
		next = &binding{action: action, acc: acc, display: acc}
		next.pressed, next.release = s.watch(strings.Split(acc, "+"))
		if action == Down && next.pressed == nil {
			next.free()
			return errors.New("当前系统不支持全局按住说话")
		}
		title := "开闭麦"
		if action == Down {
			title = "按住说话"
		}
		opts := mygo.GlobalShortcutOptions{Description: title, OnKeys: func(keys string) {
			// Wayland may assign a different key or decline the request.
			next.display = keys
			if s.active[action] == next {
				s.label(action, keys)
			}
		}}
		if err := s.registry.RegisterWith(acc, opts, func() { s.press(next) }); err != nil {
			next.free()
			return errors.New("快捷键不可用，请换一个")
		}
	}
	if save != nil {
		if err := save(); err != nil {
			s.remove(next)
			return err
		}
	}
	s.remove(old)
	if next == nil {
		delete(s.active, action)
		s.label(action, "")
	} else {
		s.active[action] = next
		s.label(action, next.display)
	}
	return nil
}

func (b *binding) free() {
	if b.release != nil {
		b.release()
	}
}

func (s *shortcuts) remove(b *binding) {
	if b == nil {
		return
	}
	if b == s.held {
		s.timer.Stop()
		s.end(b)
	}
	s.registry.Unregister(b.acc)
	b.free()
}

func (s *shortcuts) press(b *binding) {
	if s.active[b.action] != b || s.held != nil {
		return
	}
	if b.pressed != nil && b.pressed() {
		s.held = b
		s.poll(b)
	} else if b.action == Down {
		return
	}
	s.send(b.action)
}

func (s *shortcuts) end(b *binding) {
	s.held = nil
	if b.action == Down {
		s.send(Up)
	}
}

func (s *shortcuts) poll(b *binding) {
	s.timer = time.AfterFunc(24*time.Millisecond, func() {
		mygo.RunOnMain(func() {
			if s.held != b {
				return
			}
			if b.pressed() {
				s.poll(b)
				return
			}
			s.end(b)
		})
	})
}

func (s *shortcuts) Close() {
	for action, b := range s.active {
		delete(s.active, action)
		s.remove(b)
	}
}

// A modifier is satisfied by either side. Resolve codes once per binding.
type codes [2]uint16

func chord(parts []string, lookup func(string) (codes, bool), down func(uint16) bool) func() bool {
	keys := make([]codes, len(parts))
	for i, key := range parts {
		var ok bool
		keys[i], ok = lookup(key)
		if !ok {
			return nil
		}
	}
	return func() bool {
		for _, k := range keys {
			if !down(k[0]) && (k[1] == 0 || !down(k[1])) {
				return false
			}
		}
		return true
	}
}
