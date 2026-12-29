//go:build windows && (amd64 || arm64)

package loopback

import (
	"context"
	"fmt"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

var (
	kernel      = syscall.NewLazyDLL("kernel32.dll")
	ole         = systemDLL("ole32.dll")
	coInit      = ole.NewProc("CoInitializeEx")
	coUninit    = ole.NewProc("CoUninitialize")
	coCreate    = ole.NewProc("CoCreateInstance")
	activate    = systemDLL("mmdevapi.dll").NewProc("ActivateAudioInterfaceAsync")
	createEvent = kernel.NewProc("CreateEventW")
)

func systemDLL(name string) *syscall.LazyDLL {
	var dir [syscall.MAX_PATH]uint16
	n, _, _ := kernel.NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&dir[0])), uintptr(len(dir)))
	if n == 0 || n >= uintptr(len(dir)) {
		// Refuse to search for a system library in the caller's working directory.
		return syscall.NewLazyDLL("")
	}
	return syscall.NewLazyDLL(filepath.Join(syscall.UTF16ToString(dir[:n]), name))
}

func (native) Info() Capability {
	c := Capability{Platform: "windows", Backend: "WASAPI Process Loopback", Status: "unavailable"}
	var version struct {
		Size, Major, Minor, Build, Platform uint32
		ServicePack                         [128]uint16
	}
	version.Size = uint32(unsafe.Sizeof(version))
	rtl := syscall.NewLazyDLL("ntdll.dll").NewProc("RtlGetVersion")
	if rtl.Find() == nil {
		if result, _, _ := rtl.Call(uintptr(unsafe.Pointer(&version))); result == 0 {
			c.Build = version.Build
		}
	}
	switch {
	case activate.Find() != nil:
		c.Detail = "ActivateAudioInterfaceAsync is unavailable"
	case c.Build >= 20348:
		c.Status = "supported"
	case c.Build == 0 || c.Build >= 19044:
		c.Status = "try"
		c.Detail = "build 20348+ documented; capture must be tested on this build"
	default:
		c.Detail = "requires Windows build 20348 or newer"
	}
	return c
}

// All COM operations and releases for a stream happen in one MTA thread.
// Start a worker so callers on a UI thread need not change their apartment.
func inMTA(ctx context.Context, fn func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if err := coInit.Find(); err != nil {
			done <- err
			return
		}
		hr, _, _ := coInit.Call(0, 0) // COINIT_MULTITHREADED
		if err := check("CoInitializeEx", hr); err != nil {
			done <- err
			return
		}
		err := fn()
		coUninit.Call()
		done <- err
	}()
	return <-done
}

// The common prefix of each COM object is a pointer to its method table.
// All interfaces used here have fewer than 18 methods.
type object struct{ methods *[17]uintptr }

func (o *object) addr() uintptr { return uintptr(unsafe.Pointer(o)) }

func (o *object) release() {
	if o != nil {
		syscall.SyscallN(o.methods[2], o.addr())
	}
}

func (o *object) query(iid *syscall.GUID) (*object, error) {
	var out *object
	r, _, _ := syscall.SyscallN(o.methods[0], o.addr(), uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out)))
	return out, checkedObject("QueryInterface", r, out)
}

func check(op string, hr uintptr) error {
	if int32(hr) < 0 {
		return fmt.Errorf("%s: HRESULT 0x%08X", op, uint32(hr))
	}
	return nil
}

func checkedObject(op string, hr uintptr, o *object) error {
	if err := check(op, hr); err != nil {
		return err
	}
	if o == nil {
		return fmt.Errorf("%s: no interface returned", op)
	}
	return nil
}
