package media

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// WebSocket frames must keep flowing on the original TCP connection through
// successive handoffs, including when the old relay is itself an adopted one.
func TestSignalHandoff(t *testing.T) {
	t.Setenv(signalFDs, "")
	var connections atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		connections.Add(1)
		defer c.CloseNow()
		for {
			typ, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			if c.Write(r.Context(), typ, data) != nil {
				return
			}
		}
	}))
	defer upstream.Close()
	port := upstream.Listener.Addr().(*net.TCPAddr).Port
	target, _ := url.Parse(upstream.URL)
	proxy := httputil.NewSingleHostReverseProxy(target)
	first := &signals{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { first.proxy(proxy, w, r) }))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	relay := first
	for i := range 4 {
		if i != 0 {
			relay.handoff()
			relay = &signals{}
			relay.resume(port)
		}
		if err := c.Write(ctx, websocket.MessageBinary, []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
		typ, data, err := c.Read(ctx)
		if err != nil || typ != websocket.MessageBinary || len(data) != 1 || data[0] != byte(i) {
			t.Fatalf("handoff %d: %v %v", i, data, err)
		}
	}
	if connections.Load() != 1 {
		t.Fatal("signal connection was replaced")
	}
}
