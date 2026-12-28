package media

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Only the HTTP upgrade is stateful. After the handshake a LiveKit signaling
// tunnel is two plain TCP streams. Keep both across exec, leaving WebSocket
// framing, ping/pong and ICE state at the original endpoints.
const signalFDs = "TSUGUSPEAK_SIGNAL_FDS"

type tunnel struct{ client, engine *net.TCPConn }
type signals struct {
	mu   sync.Mutex
	live map[tunnel]bool
}

func (s *signals) add(t tunnel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.live == nil {
		s.live = map[tunnel]bool{}
	}
	s.live[t] = true
}
func (s *signals) remove(t tunnel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.live, t)
}

// Observe the reverse proxy's actual connections, without reimplementing
// upgrade validation or forwarding any extra HTTP headers.
type upgrade struct {
	http.ResponseWriter
	tunnel
	owner *signals
}

func (u *upgrade) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(u.ResponseWriter).Hijack()
	if err == nil {
		u.client, _ = conn.(*net.TCPConn)
		if u.client != nil && u.engine != nil {
			u.owner.add(u.tunnel)
		}
	}
	return conn, rw, err
}

func (s *signals) proxy(h http.Handler, w http.ResponseWriter, r *http.Request) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		h.ServeHTTP(w, r)
		return
	}
	u := &upgrade{ResponseWriter: w, owner: s}
	trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { u.engine, _ = info.Conn.(*net.TCPConn) }}
	defer func() { s.remove(u.tunnel) }()
	h.ServeHTTP(u, r.WithContext(httptrace.WithClientTrace(r.Context(), trace)))
}

// Dup creates an inheritable descriptor. Only call this after draining the
// server and stopping the child supervisor, immediately before exec.
func inherit(c *net.TCPConn) (int, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return -1, err
	}
	var fd int
	var dupErr error
	if err = raw.Control(func(n uintptr) { fd, dupErr = syscall.Dup(int(n)) }); err != nil {
		return -1, err
	}
	return fd, dupErr
}

func (s *signals) handoff() {
	s.mu.Lock()
	defer s.mu.Unlock()
	var pairs []string
	for t := range s.live {
		a, err := inherit(t.client)
		if err != nil {
			continue
		}
		b, err := inherit(t.engine)
		if err != nil {
			syscall.Close(a)
			continue
		}
		pairs = append(pairs, fmt.Sprintf("%d:%d", a, b))
		// Stop the old copies without shutting down either TCP stream.
		t.client.SetReadDeadline(time.Now())
		t.engine.SetReadDeadline(time.Now())
	}
	if len(pairs) > 0 {
		os.Setenv(signalFDs, strings.Join(pairs, ","))
	}
}

func inheritedTCP(value string) *net.TCPConn {
	fd, err := strconv.Atoi(value)
	if err != nil || fd < 3 {
		return nil
	}
	syscall.CloseOnExec(fd)
	file := os.NewFile(uintptr(fd), "signal")
	if file == nil {
		return nil
	}
	conn, err := net.FileConn(file)
	file.Close()
	if err != nil {
		return nil
	}
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		conn.Close()
	}
	return tcp
}

func (s *signals) resume(port int) {
	data := os.Getenv(signalFDs)
	os.Unsetenv(signalFDs)
	for _, pair := range strings.Split(data, ",") {
		a, b, ok := strings.Cut(pair, ":")
		if !ok {
			continue
		}
		t := tunnel{inheritedTCP(a), inheritedTCP(b)}
		if t.client == nil || t.engine == nil || t.engine.RemoteAddr().String() != "127.0.0.1:"+strconv.Itoa(port) {
			if t.client != nil {
				t.client.Close()
			}
			if t.engine != nil {
				t.engine.Close()
			}
			continue
		}
		s.add(t)
		go func() {
			defer s.remove(t)
			defer t.client.Close()
			defer t.engine.Close()
			done := make(chan struct{}, 1)
			go func() { io.Copy(t.client, t.engine); done <- struct{}{} }()
			go func() { io.Copy(t.engine, t.client); done <- struct{}{} }()
			<-done
		}()
	}
}
