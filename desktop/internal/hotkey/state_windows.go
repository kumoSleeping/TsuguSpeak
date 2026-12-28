package hotkey

import (
	"strconv"
	"syscall"
)

func keyState(parts []string) (func() bool, func()) {
	get := syscall.NewLazyDLL("user32.dll").NewProc("GetAsyncKeyState")
	if get.Find() != nil {
		return nil, nil
	}
	named := map[string]codes{
		"Ctrl": {0x11}, "Shift": {0x10}, "Alt": {0x12}, "Super": {0x5b, 0x5c},
		"Space": {0x20}, "Enter": {0x0d}, "Backspace": {0x08}, "Delete": {0x2e}, "Insert": {0x2d},
		"Home": {0x24}, "End": {0x23}, "PageUp": {0x21}, "PageDown": {0x22},
		"Left": {0x25}, "Up": {0x26}, "Right": {0x27}, "Down": {0x28},
	}
	lookup := func(key string) (codes, bool) {
		if len(key) == 1 {
			return codes{uint16(key[0])}, true
		}
		if key[0] == 'F' {
			n, _ := strconv.Atoi(key[1:])
			return codes{0x6f + uint16(n)}, true
		}
		v, ok := named[key]
		return v, ok
	}
	return chord(parts, lookup, func(key uint16) bool {
		state, _, _ := get.Call(uintptr(key))
		return state&0x8000 != 0
	}), nil
}
