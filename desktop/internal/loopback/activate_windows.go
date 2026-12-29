//go:build windows && (amd64 || arm64)

package loopback

import (
	"context"
	"errors"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

var (
	iidUnknown = syscall.GUID{Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidAgile   = syscall.GUID{Data1: 0x94ea2b94, Data2: 0xe9cc, Data3: 0x49e0, Data4: [8]byte{0xc0, 0xff, 0xee, 0x64, 0xca, 0x8f, 0x5b, 0x90}}
	iidHandler = syscall.GUID{Data1: 0x41d949ab, Data2: 0x9862, Data3: 0x444a, Data4: [8]byte{0x80, 0xf6, 0xc2, 0x61, 0x33, 0x4d, 0xa5, 0xeb}}
	iidClient  = syscall.GUID{Data1: 0x1cb9ad4c, Data2: 0xdbfa, Data3: 0x4c32, Data4: [8]byte{0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}}
	iidCapture = syscall.GUID{Data1: 0xc8adbd64, Data2: 0xe71e, Data3: 0x48a0, Data4: [8]byte{0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}}
)

// AUDIOCLIENT_ACTIVATION_PARAMS and a VT_BLOB PROPVARIANT on 64-bit Windows.
type parameters struct{ kind, pid, exclude uint32 }
type variant struct {
	vt       uint16
	reserved [3]uint16
	size     uint32
	data     *parameters
}

// A completion handler can outlive a canceled caller. Keep the object and
// its arguments pinned through the last native Release. The worker that
// receives the callback only signals completion, without calling back into COM.
type completion struct {
	table *[4]uintptr
	refs  atomic.Int32
	args  parameters
	blob  variant
	done  chan struct{}
	pin   runtime.Pinner
}

var (
	live         sync.Map
	handlerTable = [...]uintptr{
		syscall.NewCallback(queryHandler),
		syscall.NewCallback(addHandler),
		syscall.NewCallback(releaseHandler),
		syscall.NewCallback(completed),
	}
)

func queryHandler(h *completion, id *syscall.GUID, out **completion) uintptr {
	if out == nil || id == nil {
		return 0x80004003 // E_POINTER
	}
	*out = nil
	switch *id {
	case iidUnknown, iidAgile, iidHandler:
		addHandler(h)
		*out = h
		return 0
	default:
		return 0x80004002 // E_NOINTERFACE
	}
}

func addHandler(h *completion) uintptr { return uintptr(h.refs.Add(1)) }

func releaseHandler(h *completion) uintptr {
	n := h.refs.Add(-1)
	if n == 0 {
		live.Delete(h)
		h.pin.Unpin()
	}
	return uintptr(n)
}

func completed(h *completion, op *object) uintptr {
	close(h.done)
	return 0
}

func openClient(ctx context.Context, pid uint32, exclude bool) (*object, error) {
	const (
		processLoopback = 1
		vtBlob          = 65
	)
	h := &completion{table: &handlerTable, args: parameters{kind: processLoopback, pid: pid}, done: make(chan struct{})}
	if exclude {
		h.args.exclude = 1
	}
	h.blob = variant{vt: vtBlob, size: uint32(unsafe.Sizeof(h.args)), data: &h.args}
	path, _ := syscall.UTF16PtrFromString(`VAD\Process_Loopback`)
	h.pin.Pin(h)
	h.pin.Pin(path)
	h.refs.Store(1)
	live.Store(h, struct{}{})
	defer releaseHandler(h)

	var op *object
	hr, _, _ := activate.Call(uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&iidClient)),
		uintptr(unsafe.Pointer(&h.blob)), uintptr(unsafe.Pointer(h)), uintptr(unsafe.Pointer(&op)))
	if err := checkedObject("ActivateAudioInterfaceAsync", hr, op); err != nil {
		return nil, err
	}
	defer op.release()
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, errors.New("WASAPI activation timed out")
	case <-h.done:
	}
	var result uint32
	var unk *object
	hr, _, _ = syscall.SyscallN(op.methods[3], op.addr(), uintptr(unsafe.Pointer(&result)), uintptr(unsafe.Pointer(&unk)))
	if err := check("GetActivateResult", hr); err != nil {
		return nil, err
	}
	if err := checkedObject("process loopback activation", uintptr(result), unk); err != nil {
		return nil, err
	}
	defer unk.release()
	return unk.query(&iidClient)
}
