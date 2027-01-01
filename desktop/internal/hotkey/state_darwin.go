package hotkey

import "github.com/ebitengine/purego"

// Use the same ANSI virtual key codes as the MyGo Carbon accelerator.
var macKeys = map[string]codes{
	"Ctrl": {59, 62}, "Shift": {56, 60}, "Alt": {58, 61}, "LAlt": {58}, "RAlt": {61}, "Super": {55, 54},
	"A": {0}, "B": {11}, "C": {8}, "D": {2}, "E": {14}, "F": {3}, "G": {5}, "H": {4}, "I": {34},
	"J": {38}, "K": {40}, "L": {37}, "M": {46}, "N": {45}, "O": {31}, "P": {35}, "Q": {12},
	"R": {15}, "S": {1}, "T": {17}, "U": {32}, "V": {9}, "W": {13}, "X": {7}, "Y": {16}, "Z": {6},
	"0": {29}, "1": {18}, "2": {19}, "3": {20}, "4": {21}, "5": {23}, "6": {22}, "7": {26}, "8": {28}, "9": {25},
	"F1": {122}, "F2": {120}, "F3": {99}, "F4": {118}, "F5": {96}, "F6": {97}, "F7": {98}, "F8": {100},
	"F9": {101}, "F10": {109}, "F11": {103}, "F12": {111}, "F13": {105}, "F14": {107}, "F15": {113},
	"F16": {106}, "F17": {64}, "F18": {79}, "F19": {80}, "F20": {90},
	"Space": {49}, "Enter": {36}, "Backspace": {51}, "Delete": {117}, "Insert": {114},
	"Home": {115}, "End": {119}, "PageUp": {116}, "PageDown": {121},
	"Left": {123}, "Right": {124}, "Down": {125}, "Up": {126},
}

// kCGEventSourceStateHIDSystemState (1) reflects physical hardware keys only,
// preventing software/IME-synthesized Option flags (e.g. Doubao IME on RAlt)
// from leaking into LAlt (keyCode 58) polling.
const darwinHIDState int32 = 1

func keyState(parts []string) (func() bool, func()) {
	lib, err := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_LAZY)
	if err != nil {
		return nil, nil
	}
	fn, err := purego.Dlsym(lib, "CGEventSourceKeyState")
	if err != nil {
		purego.Dlclose(lib)
		return nil, nil
	}
	var down func(int32, uint16) bool
	purego.RegisterFunc(&down, fn)
	return chord(parts, func(key string) (codes, bool) { v, ok := macKeys[key]; return v, ok }, func(key uint16) bool { return down(darwinHIDState, key) }), func() { purego.Dlclose(lib) }
}

func probeSolo(acc string) soloProbe {
	target, ok := macKeys[acc]
	if !ok {
		return soloProbe{}
	}
	lib, err := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_LAZY)
	if err != nil {
		return soloProbe{}
	}
	fn, err := purego.Dlsym(lib, "CGEventSourceKeyState")
	if err != nil {
		purego.Dlclose(lib)
		return soloProbe{}
	}
	var down func(int32, uint16) bool
	purego.RegisterFunc(&down, fn)
	var pointerCount func() uint32
	if cfn, err := purego.Dlsym(lib, "CGEventSourceCounterForEventType"); err == nil {
		var counter func(int32, uint32) uint32
		purego.RegisterFunc(&counter, cfn)
		// Mouse clicks (1, 3, 25) and scroll wheel (22) have no auto-repeat, so counters catch <24ms taps;
		// keyboard uses KeyState snapshot below so OS auto-repeat on held keys like W never blocks a tap.
		pointerCount = func() uint32 {
			return counter(darwinHIDState, 1) + counter(darwinHIDState, 3) + counter(darwinHIDState, 25) + counter(darwinHIDState, 22)
		}
	}
	isTarget := func(k uint16) bool {
		return k == target[0] || (target[1] != 0 && k == target[1])
	}
	otherMods := []uint16{59, 62, 56, 60, 55, 54}
	if acc == "LAlt" {
		otherMods = append(otherMods, 61)
	} else if acc == "RAlt" {
		otherMods = append(otherMods, 58)
	}
	otherModDown := func() bool {
		for _, k := range otherMods {
			if down(darwinHIDState, k) {
				return true
			}
		}
		return false
	}
	var baseKeys [2]uint64
	var basePointer uint32
	var modChord bool
	snapshotKeys := func() [2]uint64 {
		var bm [2]uint64
		for k := uint16(0); k < 128; k++ {
			if !isTarget(k) && down(darwinHIDState, k) {
				bm[k/64] |= 1 << (k % 64)
			}
		}
		return bm
	}
	return soloProbe{
		pressed: func() bool {
			return down(darwinHIDState, target[0]) || (target[1] != 0 && down(darwinHIDState, target[1]))
		},
		markDown: func() {
			baseKeys = snapshotKeys()
			modChord = otherModDown()
			if pointerCount != nil {
				basePointer = pointerCount()
			}
		},
		hadChord: func() bool {
			if modChord || otherModDown() {
				return true
			}
			cur := snapshotKeys()
			if (cur[0]&^baseKeys[0]) != 0 || (cur[1]&^baseKeys[1]) != 0 {
				return true
			}
			return pointerCount != nil && pointerCount() != basePointer
		},
		release: func() { purego.Dlclose(lib) },
	}
}
