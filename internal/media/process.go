package media

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// After exec we are still the parent and must reap the engine. After a
// service-manager restart we may only observe a process owned by init.
func alive(p *os.Process) bool {
	if p == nil {
		return false
	}
	var status syscall.WaitStatus
	pid, err := syscall.Wait4(p.Pid, &status, syscall.WNOHANG, nil)
	if pid == p.Pid {
		return false
	}
	if err != nil && !errors.Is(err, syscall.ECHILD) && !errors.Is(err, syscall.EINTR) {
		return false
	}
	return p.Signal(syscall.Signal(0)) == nil
}
func waitExit(p *os.Process, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for alive(p) {
		if time.Now().After(deadline) {
			return false
		}
		<-time.After(25 * time.Millisecond)
	}
	return true
}
func sameBinary(s engineState) bool {
	if runtime.GOOS != "linux" {
		return true
	}
	file, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", s.PID))
	if err != nil {
		return false
	}
	actual := strings.TrimSuffix(file, " (deleted)")
	if actual == s.Bin {
		return true
	}
	resolved, err := filepath.EvalSymlinks(s.Bin)
	return err == nil && actual == resolved
}
