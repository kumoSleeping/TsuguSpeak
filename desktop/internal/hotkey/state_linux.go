package hotkey

import (
	"os"
	"strings"

	"github.com/ebitengine/purego"
)

func keyState(parts []string) (func() bool, func()) {
	// The Wayland portal used by MyGo v0.10 exposes activation only.
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") == "" {
		return nil, nil
	}
	lib, err := purego.Dlopen("libX11.so.6", purego.RTLD_LAZY)
	if err != nil {
		return nil, nil
	}
	var open func(uintptr) uintptr
	var closeDisplay func(uintptr) int32
	var code func(uintptr, uintptr) uint8
	var query func(uintptr, *[32]byte) int32
	purego.RegisterLibFunc(&open, lib, "XOpenDisplay")
	purego.RegisterLibFunc(&closeDisplay, lib, "XCloseDisplay")
	purego.RegisterLibFunc(&code, lib, "XKeysymToKeycode")
	purego.RegisterLibFunc(&query, lib, "XQueryKeymap")
	display := open(0)
	if display == 0 {
		purego.Dlclose(lib)
		return nil, nil
	}
	var sym func(string) uintptr
	purego.RegisterLibFunc(&sym, lib, "XStringToKeysym")
	named := map[string]codes{
		"Ctrl": {0xffe3, 0xffe4}, "Shift": {0xffe1, 0xffe2}, "Alt": {0xffe9, 0xffea}, "LAlt": {0xffe9}, "RAlt": {0xffea}, "Super": {0xffeb, 0xffec},
		"Space": {0x20}, "Enter": {0xff0d}, "Backspace": {0xff08}, "PageUp": {0xff55}, "PageDown": {0xff56},
	}
	var keys [32]byte
	pressed := chord(parts, func(key string) (codes, bool) {
		pair, ok := named[key]
		if !ok {
			if len(key) == 1 {
				key = strings.ToLower(key)
			}
			pair[0] = uint16(sym(key))
		}
		for i, k := range pair {
			if k != 0 {
				pair[i] = uint16(code(display, uintptr(k)))
			}
		}
		if pair[0] == 0 {
			pair[0], pair[1] = pair[1], 0
		}
		return pair, pair[0] != 0
	}, func(k uint16) bool { return keys[k/8]&(1<<(k%8)) != 0 })
	release := func() { closeDisplay(display); purego.Dlclose(lib) }
	if pressed == nil {
		return nil, release
	}
	return func() bool { return query(display, &keys) != 0 && pressed() }, release
}

func probeSolo(acc string) soloProbe {
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") == "" {
		return soloProbe{}
	}
	lib, err := purego.Dlopen("libX11.so.6", purego.RTLD_LAZY)
	if err != nil {
		return soloProbe{}
	}
	var open func(uintptr) uintptr
	var closeDisplay func(uintptr) int32
	var code func(uintptr, uintptr) uint8
	var query func(uintptr, *[32]byte) int32
	purego.RegisterLibFunc(&open, lib, "XOpenDisplay")
	purego.RegisterLibFunc(&closeDisplay, lib, "XCloseDisplay")
	purego.RegisterLibFunc(&code, lib, "XKeysymToKeycode")
	purego.RegisterLibFunc(&query, lib, "XQueryKeymap")
	display := open(0)
	if display == 0 {
		purego.Dlclose(lib)
		return soloProbe{}
	}
	lookup := func(sym uintptr) uint8 { return code(display, sym) }
	var target [2]uint8
	otherSyms := []uintptr{0xffe3, 0xffe4, 0xffe1, 0xffe2, 0xffeb, 0xffec}
	switch acc {
	case "LAlt":
		target[0] = lookup(0xffe9)
		otherSyms = append(otherSyms, 0xffea)
	case "RAlt":
		target[0] = lookup(0xffea)
		otherSyms = append(otherSyms, 0xffe9)
	case "Alt":
		target[0], target[1] = lookup(0xffe9), lookup(0xffea)
	}
	var otherMods []uint8
	for _, sym := range otherSyms {
		if k := lookup(sym); k != 0 {
			otherMods = append(otherMods, k)
		}
	}
	release := func() { closeDisplay(display); purego.Dlclose(lib) }
	if target[0] == 0 && target[1] == 0 {
		release()
		return soloProbe{}
	}
	var rootFn func(uintptr) uintptr
	var pointerFn func(uintptr, uintptr, *uintptr, *uintptr, *int32, *int32, *int32, *int32, *uint32) int32
	purego.RegisterLibFunc(&rootFn, lib, "XDefaultRootWindow")
	purego.RegisterLibFunc(&pointerFn, lib, "XQueryPointer")
	root := rootFn(display)

	var keys, baseKeys [32]byte
	var baseBtn uint32
	var modChord bool
	var retRoot, retChild uintptr
	var rx, ry, wx, wy int32
	var btnMask uint32
	down := func(k uint8) bool { return k != 0 && keys[k/8]&(1<<(k%8)) != 0 }
	otherModDown := func() bool {
		for _, k := range otherMods {
			if down(k) {
				return true
			}
		}
		return false
	}
	isTarget := func(k uint8) bool { return k != 0 && (k == target[0] || k == target[1]) }
	return soloProbe{
		pressed: func() bool {
			return query(display, &keys) != 0 && (down(target[0]) || down(target[1]))
		},
		markDown: func() {
			baseKeys = keys
			modChord = otherModDown()
			baseBtn = 0
			if root != 0 && pointerFn(display, root, &retRoot, &retChild, &rx, &ry, &wx, &wy, &btnMask) != 0 {
				baseBtn = btnMask & 0x1f00
			}
		},
		hadChord: func() bool {
			if modChord || otherModDown() {
				return true
			}
			for byteIdx, v := range keys {
				fresh := v &^ baseKeys[byteIdx]
				if fresh == 0 {
					continue
				}
				for bit := range uint8(8) {
					if fresh&(1<<bit) == 0 {
						continue
					}
					if !isTarget(uint8(byteIdx)*8 + bit) {
						return true
					}
				}
			}
			if root != 0 && pointerFn(display, root, &retRoot, &retChild, &rx, &ry, &wx, &wy, &btnMask) != 0 {
				// Button1Mask..Button5Mask (0x1f00); ignore Lock/Mod bits and buttons already held.
				if ((btnMask & 0x1f00) &^ baseBtn) != 0 {
					return true
				}
			}
			return false
		},
		release: release,
	}
}
