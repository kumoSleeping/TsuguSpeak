package api

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"tsuguspeak/internal/fault"
)

const (
	socketPingInterval = 25 * time.Second
	socketPingTimeout  = 15 * time.Second
)

func (s Server) socket(w http.ResponseWriter, r *http.Request) {
	u, err := s.Auth.Current(r)
	if err != nil {
		fault.Write(w, err)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(2048)
	p, err := s.Hub.Connect(u)
	if err != nil {
		return
	}
	defer s.Hub.Disconnect(p)
	// Deliver the initial state before accepting a client heartbeat.
	if err := send(r.Context(), conn, <-p.Events); err != nil {
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go func() {
		defer cancel()
		for {
			select {
			case <-ctx.Done():
				return
			case <-p.Done:
				return
			case b := <-p.Events:
				if send(ctx, conn, b) != nil {
					return
				}
			}
		}
	}()
	// RFC 6455 pings are answered by the browser network thread even while
	// background-tab JavaScript timers are throttled.
	go func() {
		ticker := time.NewTicker(socketPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				pingCtx, stop := context.WithTimeout(ctx, socketPingTimeout)
				err := conn.Ping(pingCtx)
				stop()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		var msg struct {
			Op string `json:"op"`
			TS int64  `json:"ts"`
			MS int    `json:"ms"`
		}
		err = wsjson.Read(ctx, conn, &msg)
		if err != nil {
			return
		}
		switch msg.Op {
		case "ping":
			current, err := s.Auth.Current(r)
			if err != nil || current.SessionID != u.SessionID {
				s.Hub.Revoke(u.ID, u.SessionID)
				return
			}
			s.Hub.Profile(current)
			b, _ := json.Marshal(map[string]any{"op": "pong", "ts": msg.TS})
			if send(ctx, conn, b) != nil {
				return
			}
		case "rtt":
			s.Hub.RTT(p, msg.MS)
		}
	}
}

func send(parent context.Context, c *websocket.Conn, b []byte) error {
	ctx, stop := context.WithTimeout(parent, 5*time.Second)
	defer stop()
	return c.Write(ctx, websocket.MessageText, b)
}
