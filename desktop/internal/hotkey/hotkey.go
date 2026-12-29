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
	action   Action
	acc      string
	display  string
	pressed  func() bool
	release  func()
	stop     chan struct{}
}

type soloProbe struct {
	pressed  func() bool
	markDown func()
	hadChord func() bool
	release  func()
}

type shortcuts struct {
	registry registry
	watch    func([]string) (func() bool, func())
	solo     func(string) soloProbe
	run      func(func())
	send     func(Action)
	label    func(Action, string)
	active   map[Action]*binding
	held     *binding
	timer    *time.Timer
}

func New() Service {
	return &shortcuts{registry: mygo.GlobalShortcut, watch: keyState, solo: probeSolo, run: mygo.RunOnMain}
}

func (s *shortcuts) Start(send func(Action), label func(Action, string)) {
	s.send, s.label = send, label
	s.active = make(map[Action]*binding)
}

// The picker emits modifiers in a fixed order. Accept only keys whose
// release the native implementations can identify, plus solo Option/Alt.
var validKey = regexp.MustCompile(`^(Ctrl\+)?(Alt\+)?(Shift\+)?(Super\+)?([A-Z0-9]|F([1-9]|1[0-9]|20)|Space|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Left|Right|Up|Down)$`)

func isSoloMod(acc string) bool {
	return acc == "Alt" || acc == "LAlt" || acc == "RAlt"
}

func hasAltChord(acc string) bool {
	return strings.HasPrefix(acc, "Alt+") || strings.Contains(acc, "+Alt+")
}

func keysConflict(a, b string) bool {
	if a == b {
		return true
	}
	if (a == "Alt" && (b == "LAlt" || b == "RAlt")) || (b == "Alt" && (a == "LAlt" || a == "RAlt")) {
		return true
	}
	// A solo Alt/Option key fires before the second key of any Alt+* chord,
	// so s.held swallows the chord (e.g. Hold=LAlt + Toggle=Alt+M).
	return (isSoloMod(a) && hasAltChord(b)) || (isSoloMod(b) && hasAltChord(a))
}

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
	var probe soloProbe
	if acc != "" {
		solo := isSoloMod(acc)
		if !solo && !validKey.MatchString(acc) {
			return errors.New("不支持此按键")
		}
		for _, b := range s.active {
			if keysConflict(b.acc, acc) {
				return errors.New("快捷键已绑定")
			}
		}
		next = &binding{action: action, acc: acc, display: acc}
		if solo {
			// Carbon/system chord APIs reject standalone modifiers, so poll key state directly.
			if s.solo != nil {
				probe = s.solo(acc)
			}
			if probe.pressed == nil {
				if probe.release != nil {
					probe.release()
				}
				return errors.New("当前系统不支持单键 Option")
			}
			next.pressed, next.release = probe.pressed, probe.release
		} else {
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
		if isSoloMod(next.acc) {
			s.startSolo(next, probe)
		}
		s.label(action, next.display)
	}
	return nil
}

func (b *binding) free() {
	if b.release != nil {
		b.release()
		b.release = nil
	}
}

func (s *shortcuts) runOnMain(fn func()) {
	if s.run != nil {
		s.run(fn)
		return
	}
	mygo.RunOnMain(fn)
}

func (s *shortcuts) startSolo(b *binding, probe soloProbe) {
	stop := make(chan struct{})
	b.stop = stop
	release := b.release
	b.release = nil // owned by the poller goroutine so it never frees while polling
	go func() {
		defer func() {
			if release != nil {
				release()
			}
		}()
		ticker := time.NewTicker(24 * time.Millisecond)
		defer ticker.Stop()
		var wasDown, chorded bool
		var downAt time.Time
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
			}
			isDown := probe.pressed()
			if isDown && !wasDown {
				wasDown = true
				downAt = time.Now()
				chorded = false
				if probe.markDown != nil {
					probe.markDown()
				}
				if b.action == Down {
					s.runOnMain(func() {
						if s.active[Down] == b && s.held == nil {
							s.held = b
							s.send(Down)
						}
					})
				}
			} else if isDown && wasDown {
				if b.action == Toggle && !chorded && probe.hadChord != nil && probe.hadChord() {
					chorded = true
				}
			} else if !isDown && wasDown {
				wasDown = false
				if b.action == Toggle && !chorded && probe.hadChord != nil && probe.hadChord() {
					chorded = true
				}
				if b.action == Down {
					s.runOnMain(func() {
						if s.held == b {
							s.end(b)
						}
					})
				} else if b.action == Toggle && !chorded && time.Since(downAt) < 800*time.Millisecond {
					s.runOnMain(func() {
						if s.active[Toggle] == b && s.held == nil {
							s.send(Toggle)
						}
					})
				}
			}
		}
	}()
}

func (s *shortcuts) remove(b *binding) {
	if b == nil {
		return
	}
	if b == s.held {
		if s.timer != nil {
			s.timer.Stop()
		}
		s.end(b)
	}
	if b.stop != nil {
		close(b.stop)
		b.stop = nil
		return
	}
	if !isSoloMod(b.acc) {
		s.registry.Unregister(b.acc)
	}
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
