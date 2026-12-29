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
		"Ctrl": {0x11}, "Shift": {0x10}, "Alt": {0x12}, "LAlt": {0xa4}, "RAlt": {0xa5}, "Super": {0x5b, 0x5c},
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

func probeSolo(acc string) soloProbe {
	get := syscall.NewLazyDLL("user32.dll").NewProc("GetAsyncKeyState")
	if get.Find() != nil {
		return soloProbe{}
	}
	var target codes
	switch acc {
	case "LAlt":
		target = codes{0xa4}
	case "RAlt":
		target = codes{0xa5}
	case "Alt":
		target = codes{0xa4, 0xa5}
	default:
		return soloProbe{}
	}
	others := []uint16{0x11, 0x10, 0x5b, 0x5c}
	if acc == "LAlt" {
		others = append(others, 0xa5)
	} else if acc == "RAlt" {
		others = append(others, 0xa4)
	}
	down := func(key uint16) bool {
		state, _, _ := get.Call(uintptr(key))
		return state&0x8000 != 0
	}
	skip := func(vk uint16) bool {
		if vk == target[0] || (target[1] != 0 && vk == target[1]) {
			return true
		}
		// VK_MENU is set whenever either Alt key is down; lock keys are toggles, not chords.
		return vk == 0x12 || vk == 0x14 || vk == 0x90 || vk == 0x91
	}
	otherModDown := func() bool {
		for _, k := range others {
			if down(k) {
				return true
			}
		}
		return false
	}
	// Snapshot non-modifier keys and mouse buttons already held when Alt goes down (e.g. W or LMB in a game).
	// Holding another modifier (Ctrl, Shift, Win, or the opposite Alt) before Alt still counts as a chord.
	var base [256]bool
	var modChord bool
	return soloProbe{
		pressed: func() bool {
			return down(target[0]) || (target[1] != 0 && down(target[1]))
		},
		markDown: func() {
			clear(base[:])
			modChord = otherModDown()
			for vk := uint16(0x01); vk <= 0xfe; vk++ {
				if vk == 0x07 || skip(vk) {
					continue
				}
				base[vk] = down(vk)
			}
		},
		hadChord: func() bool {
			if modChord || otherModDown() {
				return true
			}
			for vk := uint16(0x01); vk <= 0xfe; vk++ {
				if vk == 0x07 || skip(vk) {
					continue
				}
				if down(vk) && !base[vk] {
					return true
				}
			}
			return false
		},
	}
}
