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
		"Ctrl": {0xffe3, 0xffe4}, "Shift": {0xffe1, 0xffe2}, "Alt": {0xffe9, 0xffea}, "Super": {0xffeb, 0xffec},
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
