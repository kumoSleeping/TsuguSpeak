//go:build windows && (amd64 || arm64)

package loopback

import (
	"context"
	"errors"
	"fmt"
	"syscall"
	"time"
	"unsafe"
)

type waveFormat struct {
	tag, channels        uint16
	rate, bytesPerSecond uint32
	align, bits, extra   uint16
}

func (n native) Capture(ctx context.Context, target Target, receive func(Packet) error) error {
	pid, exclude, err := target.selection()
	if err != nil {
		return err
	}
	if receive == nil {
		return errors.New("missing PCM receiver")
	}
	info := n.Info()
	if info.Status == "unavailable" {
		return fmt.Errorf("%w: %s", ErrUnsupported, info.Detail)
	}
	return inMTA(ctx, func() error {
		// Hold a handle for the selected process throughout activation and
		// capture. A stale PID must not silently turn exclusion into a full mix.
		process, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, pid)
		if err != nil {
			return fmt.Errorf("selected process %d: %w", pid, err)
		}
		defer syscall.CloseHandle(process)
		if err := running(process); err != nil {
			return err
		}
		client, err := openClient(ctx, pid, exclude)
		if err != nil {
			return fmt.Errorf("Windows build %d: %w", info.Build, err)
		}
		defer client.release()
		return capture(ctx, client, process, receive)
	})
}

func running(process syscall.Handle) error {
	state, err := syscall.WaitForSingleObject(process, 0)
	if err != nil {
		return err
	}
	if state != syscall.WAIT_TIMEOUT {
		return errors.New("selected process exited")
	}
	return nil
}

func capture(ctx context.Context, client *object, process syscall.Handle, receive func(Packet) error) error {
	// Shared, event-driven process loopback. Ask the engine to convert to
	// our input format. The virtual device need not expose GetMixFormat.
	const (
		loopback       = 0x20000
		eventCallback  = 0x40000
		autoConvertPCM = 0x80000000
	)
	format := waveFormat{tag: 1, channels: Channels, rate: Rate, bytesPerSecond: Rate * Channels * 2, align: Channels * 2, bits: 16}
	hr, _, _ := syscall.SyscallN(client.methods[3], client.addr(), 0, loopback|eventCallback|autoConvertPCM, 0, 0, uintptr(unsafe.Pointer(&format)), 0)
	if err := check("IAudioClient.Initialize", hr); err != nil {
		return err
	}

	var frames uint32
	hr, _, _ = syscall.SyscallN(client.methods[4], client.addr(), uintptr(unsafe.Pointer(&frames)))
	if err := check("GetBufferSize", hr); err != nil {
		return err
	}
	if frames == 0 || frames > Rate*2 {
		return fmt.Errorf("invalid audio buffer: %d frames", frames)
	}
	var reader *object
	hr, _, _ = syscall.SyscallN(client.methods[14], client.addr(), uintptr(unsafe.Pointer(&iidCapture)), uintptr(unsafe.Pointer(&reader)))
	if err := checkedObject("IAudioClient.GetService", hr, reader); err != nil {
		return err
	}
	defer reader.release()
	ev, _, lastErr := createEvent.Call(0, 0, 0, 0)
	if ev == 0 {
		return fmt.Errorf("CreateEventW: %w", lastErr)
	}
	defer syscall.CloseHandle(syscall.Handle(ev))
	hr, _, _ = syscall.SyscallN(client.methods[13], client.addr(), ev)
	if err := check("SetEventHandle", hr); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	hr, _, _ = syscall.SyscallN(client.methods[10], client.addr())
	if err := check("IAudioClient.Start", hr); err != nil {
		return err
	}
	defer syscall.SyscallN(client.methods[11], client.addr()) // Stop before closing the event.

	buffer := make([]int16, int(frames)*Channels)
	for ctx.Err() == nil {
		// Bound cancellation latency even if no application is playing.
		status, err := syscall.WaitForSingleObject(syscall.Handle(ev), 25)
		if err != nil {
			return fmt.Errorf("wait for audio: %w", err)
		}
		if err := running(process); err != nil {
			return err
		}
		if status == syscall.WAIT_TIMEOUT {
			continue
		}
		for ctx.Err() == nil {
			packet, err := readPacket(reader, buffer)
			if err != nil {
				return err
			}
			if len(packet.Samples) == 0 {
				break
			}
			if err := receive(packet); err != nil {
				return err
			}
		}
	}
	return ctx.Err()
}

func readPacket(reader *object, buffer []int16) (Packet, error) {
	const (
		discontinuity = 1
		silent        = 2
		badTime       = 4
	)
	var (
		data          *int16
		frames, flags uint32
		qpc           uint64
	)
	hr, _, _ := syscall.SyscallN(reader.methods[3], reader.addr(),
		uintptr(unsafe.Pointer(&data)), uintptr(unsafe.Pointer(&frames)), uintptr(unsafe.Pointer(&flags)), 0, uintptr(unsafe.Pointer(&qpc)))
	if err := check("IAudioCaptureClient.GetBuffer", hr); err != nil {
		return Packet{}, err
	}
	if frames == 0 {
		return Packet{}, nil
	}
	packet := Packet{Silent: flags&silent != 0, Discontinuity: flags&discontinuity != 0, TimestampError: flags&badTime != 0}
	if !packet.TimestampError {
		packet.Timestamp = time.Duration(qpc) * 100 * time.Nanosecond
	}
	count := int(frames) * Channels
	valid := count <= len(buffer) && (data != nil || packet.Silent)
	if valid {
		packet.Samples = buffer[:count:count]
		if packet.Silent {
			clear(packet.Samples)
		} else {
			copy(packet.Samples, unsafe.Slice(data, count))
		}
	}
	// Release on the same thread, before calling user code or writing to disk.
	hr, _, _ = syscall.SyscallN(reader.methods[4], reader.addr(), uintptr(frames))
	if err := check("IAudioCaptureClient.ReleaseBuffer", hr); err != nil {
		return Packet{}, err
	}
	if !valid {
		return Packet{}, errors.New("invalid WASAPI packet")
	}
	return packet, nil
}
