package hotkey

import "github.com/ebitengine/purego"

// Use the same ANSI virtual key codes as the MyGo Carbon accelerator.
var macKeys = map[string]codes{
	"Ctrl": {59, 62}, "Shift": {56, 60}, "Alt": {58, 61}, "Super": {55, 54},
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
	return chord(parts, func(key string) (codes, bool) { v, ok := macKeys[key]; return v, ok }, func(key uint16) bool { return down(0, key) }), func() { purego.Dlclose(lib) }
}
