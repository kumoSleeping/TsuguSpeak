//go:build windows && (amd64 || arm64)

package loopback

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"syscall"
	"unsafe"
)

var (
	clsEnumerator = syscall.GUID{Data1: 0xbcde0395, Data2: 0xe52f, Data3: 0x467c, Data4: [8]byte{0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}}
	iidEnumerator = syscall.GUID{Data1: 0xa95664d2, Data2: 0x9614, Data3: 0x4f35, Data4: [8]byte{0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}}
	iidManager    = syscall.GUID{Data1: 0x77aa99a0, Data2: 0x1bd6, Data3: 0x484f, Data4: [8]byte{0x8b, 0xc7, 0x2c, 0x65, 0x4c, 0x9a, 0x9b, 0x6f}}
	iidSession    = syscall.GUID{Data1: 0xbfb7ff88, Data2: 0x7239, Data3: 0x4fc9, Data4: [8]byte{0x8f, 0xa2, 0x07, 0xc9, 0x50, 0xbe, 0x9c, 0x6d}}
)

// Look at every active render endpoint, not only the default device.
// An app using a headset and a speaker gets a single entry per session PID.
func (native) Applications(ctx context.Context) ([]App, error) {
	ids := make(map[uint32]bool)
	if err := inMTA(ctx, func() error { return renderers(ctx, ids) }); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return []App{}, nil
	}
	apps, err := describe(ids)
	if err != nil {
		return nil, err
	}
	return apps, ctx.Err()
}

func renderers(ctx context.Context, ids map[uint32]bool) error {
	const (
		inProc       = 1
		render       = 0
		deviceActive = 1
	)
	var enumerator, devices *object
	hr, _, _ := coCreate.Call(uintptr(unsafe.Pointer(&clsEnumerator)), 0, inProc, uintptr(unsafe.Pointer(&iidEnumerator)), uintptr(unsafe.Pointer(&enumerator)))
	if err := checkedObject("MMDeviceEnumerator", hr, enumerator); err != nil {
		return err
	}
	defer enumerator.release()
	hr, _, _ = syscall.SyscallN(enumerator.methods[3], enumerator.addr(), render, deviceActive, uintptr(unsafe.Pointer(&devices)))
	if err := checkedObject("EnumAudioEndpoints", hr, devices); err != nil {
		return err
	}
	defer devices.release()
	var count uint32
	hr, _, _ = syscall.SyscallN(devices.methods[3], devices.addr(), uintptr(unsafe.Pointer(&count)))
	if err := check("IMMDeviceCollection.GetCount", hr); err != nil {
		return err
	}
	var lastErr error
	var available bool
	for i := uint32(0); i < count; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := renderSessions(ctx, devices, i, ids); err != nil {
			// An endpoint may disappear while walking the collection.
			lastErr = err
		} else {
			available = true
		}
	}
	if !available {
		return lastErr
	}
	return ctx.Err()
}

func renderSessions(ctx context.Context, devices *object, index uint32, ids map[uint32]bool) error {
	const clsctxAll = 23
	var device, manager, sessions *object
	hr, _, _ := syscall.SyscallN(devices.methods[4], devices.addr(), uintptr(index), uintptr(unsafe.Pointer(&device)))
	if err := checkedObject("IMMDeviceCollection.Item", hr, device); err != nil {
		return err
	}
	defer device.release()
	hr, _, _ = syscall.SyscallN(device.methods[3], device.addr(), uintptr(unsafe.Pointer(&iidManager)), clsctxAll, 0, uintptr(unsafe.Pointer(&manager)))
	if err := checkedObject("IMMDevice.Activate", hr, manager); err != nil {
		return err
	}
	defer manager.release()
	hr, _, _ = syscall.SyscallN(manager.methods[5], manager.addr(), uintptr(unsafe.Pointer(&sessions)))
	if err := checkedObject("GetSessionEnumerator", hr, sessions); err != nil {
		return err
	}
	defer sessions.release()
	var count int32
	hr, _, _ = syscall.SyscallN(sessions.methods[3], sessions.addr(), uintptr(unsafe.Pointer(&count)))
	if err := check("IAudioSessionEnumerator.GetCount", hr); err != nil {
		return err
	}
	for i := int32(0); i < count; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if pid := activePID(sessions, i); pid != 0 {
			ids[pid] = true
		}
	}
	return nil
}

func activePID(sessions *object, index int32) uint32 {
	const audioSessionStateActive = 1
	var session *object
	hr, _, _ := syscall.SyscallN(sessions.methods[4], sessions.addr(), uintptr(index), uintptr(unsafe.Pointer(&session)))
	if int32(hr) < 0 || session == nil {
		return 0
	}
	defer session.release()
	var state uint32
	hr, _, _ = syscall.SyscallN(session.methods[3], session.addr(), uintptr(unsafe.Pointer(&state)))
	if int32(hr) < 0 || state != audioSessionStateActive {
		return 0
	}
	control, err := session.query(&iidSession)
	if err != nil {
		return 0
	}
	defer control.release()
	var pid uint32
	hr, _, _ = syscall.SyscallN(control.methods[14], control.addr(), uintptr(unsafe.Pointer(&pid)))
	if int32(hr) < 0 {
		return 0
	}
	return pid
}

var (
	user32        = systemDLL("user32.dll")
	enumWindows   = user32.NewProc("EnumWindows")
	visible       = user32.NewProc("IsWindowVisible")
	windowPID     = user32.NewProc("GetWindowThreadProcessId")
	windowText    = user32.NewProc("GetWindowTextW")
	titleCallback = syscall.NewCallback(visitWindow)
)

type titles map[uint32]string

func visitWindow(hwnd uintptr, wanted *titles) uintptr {
	var pid uint32
	windowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if title, ok := (*wanted)[pid]; !ok || title != "" {
		return 1
	}
	if ok, _, _ := visible.Call(hwnd); ok == 0 {
		return 1
	}
	var buf [512]uint16
	if n, _, _ := windowText.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf))); n > 0 {
		(*wanted)[pid] = strings.TrimSpace(syscall.UTF16ToString(buf[:n]))
	}
	return 1
}

// A browser or player often renders from a windowless subprocess. Only
// consider titles for active audio sessions and same-executable parents.
// Preserve the exact session PID for capture, even when a parent has a title.
func describe(ids map[uint32]bool) ([]App, error) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer syscall.CloseHandle(snapshot)
	type process struct {
		name   string
		parent uint32
	}
	table := map[uint32]process{}
	var p syscall.ProcessEntry32
	p.Size = uint32(unsafe.Sizeof(p))
	for err = syscall.Process32First(snapshot, &p); err == nil; err = syscall.Process32Next(snapshot, &p) {
		table[p.ProcessID] = process{syscall.UTF16ToString(p.ExeFile[:]), p.ParentProcessID}
	}
	if !errors.Is(err, syscall.ERROR_NO_MORE_FILES) {
		return nil, err
	}
	wanted := titles{}
	parents := make(map[uint32][]uint32)
	for pid := range ids {
		proc, ok := table[pid]
		if !ok {
			continue
		}
		for id := pid; id != 0 && !slices.Contains(parents[pid], id); {
			next, ok := table[id]
			if !ok || !strings.EqualFold(next.name, proc.name) {
				break
			}
			wanted[id] = ""
			parents[pid] = append(parents[pid], id)
			id = next.parent
		}
	}
	if ok, _, e := enumWindows.Call(titleCallback, uintptr(unsafe.Pointer(&wanted))); ok == 0 {
		return nil, fmt.Errorf("EnumWindows: %w", e)
	}
	apps := make([]App, 0, len(parents))
	for pid, chain := range parents {
		a := App{PID: pid, Name: table[pid].name}
		for _, id := range chain {
			if wanted[id] != "" {
				a.Title = wanted[id]
				if id != pid {
					a.WindowPID = id
				}
				break
			}
		}
		apps = append(apps, a)
	}
	slices.SortFunc(apps, func(a, b App) int {
		if n := strings.Compare(a.Name, b.Name); n != 0 {
			return n
		}
		return cmp.Compare(a.PID, b.PID)
	})
	return apps, nil
}
