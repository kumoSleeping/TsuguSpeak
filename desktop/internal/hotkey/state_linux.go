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
	switch acc {
	case "LAlt":
		target[0] = lookup(0xffe9)
	case "RAlt":
		target[0] = lookup(0xffea)
	case "Alt":
		target[0], target[1] = lookup(0xffe9), lookup(0xffea)
	}
	release := func() { closeDisplay(display); purego.Dlclose(lib) }
	if target[0] == 0 && target[1] == 0 {
		release()
		return soloProbe{}
	}
	syms := []uintptr{0xffe3, 0xffe4, 0xffe1, 0xffe2, 0xffeb, 0xffec}
	if acc == "LAlt" {
		syms = append(syms, 0xffea)
	} else if acc == "RAlt" {
		syms = append(syms, 0xffe9)
	}
	var others []uint8
	for _, s := range syms {
		if k := lookup(s); k != 0 {
			others = append(others, k)
		}
	}
	var keys [32]byte
	down := func(k uint8) bool { return k != 0 && keys[k/8]&(1<<(k%8)) != 0 }
	return soloProbe{
		pressed: func() bool {
			return query(display, &keys) != 0 && (down(target[0]) || down(target[1]))
		},
		otherMod: func() bool {
			for _, k := range others {
				if down(k) {
					return true
				}
			}
			return false
		},
		release: release,
	}
}
