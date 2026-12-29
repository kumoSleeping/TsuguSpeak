package hotkey

import (
	"os"
	"strings"
	"sync"

	"github.com/ebitengine/purego"
)

type x11API struct {
	open         func(uintptr) uintptr
	closeDisplay func(uintptr) int32
	code         func(uintptr, uintptr) uint8
	query        func(uintptr, *[32]byte) int32
	sym          func(string) uintptr
	root         func(uintptr) uintptr
	pointer      func(uintptr, uintptr, *uintptr, *uintptr, *int32, *int32, *int32, *int32, *uint32) int32
}

var (
	x11Mu sync.Mutex
	x11   *x11API
)

// Keep libX11 loaded for the lifetime of the process: repeatedly dlclosing it
// to refcount 0 and reloading breaks X11/XCB global state during rapid rebinds.
func loadX11() *x11API {
	x11Mu.Lock()
	defer x11Mu.Unlock()
	if x11 != nil {
		return x11
	}
	lib, err := purego.Dlopen("libX11.so.6", purego.RTLD_LAZY)
	if err != nil {
		return nil
	}
	var initThreads func() int32
	purego.RegisterLibFunc(&initThreads, lib, "XInitThreads")
	initThreads()
	api := &x11API{}
	purego.RegisterLibFunc(&api.open, lib, "XOpenDisplay")
	purego.RegisterLibFunc(&api.closeDisplay, lib, "XCloseDisplay")
	purego.RegisterLibFunc(&api.code, lib, "XKeysymToKeycode")
	purego.RegisterLibFunc(&api.query, lib, "XQueryKeymap")
	purego.RegisterLibFunc(&api.sym, lib, "XStringToKeysym")
	purego.RegisterLibFunc(&api.root, lib, "XDefaultRootWindow")
	purego.RegisterLibFunc(&api.pointer, lib, "XQueryPointer")
	x11 = api
	return api
}

func keyState(parts []string) (func() bool, func()) {
	// The Wayland portal used by MyGo v0.10 exposes activation only.
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") == "" {
		return nil, nil
	}
	api := loadX11()
	if api == nil {
		return nil, nil
	}
	x11Mu.Lock()
	display := api.open(0)
	x11Mu.Unlock()
	if display == 0 {
		return nil, nil
	}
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
			pair[0] = uint16(api.sym(key))
		}
		x11Mu.Lock()
		for i, k := range pair {
			if k != 0 {
				pair[i] = uint16(api.code(display, uintptr(k)))
			}
		}
		x11Mu.Unlock()
		if pair[0] == 0 {
			pair[0], pair[1] = pair[1], 0
		}
		return pair, pair[0] != 0
	}, func(k uint16) bool { return keys[k/8]&(1<<(k%8)) != 0 })
	release := func() {
		x11Mu.Lock()
		api.closeDisplay(display)
		x11Mu.Unlock()
	}
	if pressed == nil {
		return nil, release
	}
	return func() bool {
		x11Mu.Lock()
		ok := api.query(display, &keys) != 0
		x11Mu.Unlock()
		return ok && pressed()
	}, release
}

func probeSolo(acc string) soloProbe {
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") == "" {
		return soloProbe{}
	}
	api := loadX11()
	if api == nil {
		return soloProbe{}
	}
	x11Mu.Lock()
	display := api.open(0)
	if display == 0 {
		x11Mu.Unlock()
		return soloProbe{}
	}
	lookup := func(sym uintptr) uint8 { return api.code(display, sym) }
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
	root := api.root(display)
	x11Mu.Unlock()
	release := func() {
		x11Mu.Lock()
		api.closeDisplay(display)
		x11Mu.Unlock()
	}
	if target[0] == 0 && target[1] == 0 {
		release()
		return soloProbe{}
	}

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
	queryButtons := func() uint32 {
		if root == 0 {
			return 0
		}
		x11Mu.Lock()
		ok := api.pointer(display, root, &retRoot, &retChild, &rx, &ry, &wx, &wy, &btnMask) != 0
		x11Mu.Unlock()
		if !ok {
			return 0
		}
		// Button1Mask..Button5Mask (0x1f00); ignore Lock/Mod bits.
		return btnMask & 0x1f00
	}
	isTarget := func(k uint8) bool { return k != 0 && (k == target[0] || k == target[1]) }
	return soloProbe{
		pressed: func() bool {
			x11Mu.Lock()
			ok := api.query(display, &keys) != 0
			x11Mu.Unlock()
			return ok && (down(target[0]) || down(target[1]))
		},
		markDown: func() {
			baseKeys = keys
			modChord = otherModDown()
			baseBtn = queryButtons()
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
			return (queryButtons() &^ baseBtn) != 0
		},
		release: release,
	}
}
