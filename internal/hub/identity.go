package hub

import (
	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

func (h *Hub) AdminEvent(op string, data any) {
	h.mu.Lock()
	defer h.mu.Unlock()
	msg := event(op, data)
	for _, m := range h.members {
		if access.Check(m.User, access.Admin, "") == nil {
			h.send(m, msg)
		}
	}
}

func (h *Hub) Profile(u store.User) {
	h.mu.Lock()
	defer h.mu.Unlock()
	u.SessionID = ""
	if m := h.members[u.ID]; m != nil && m.User != u {
		m.User = u
		h.send(m, event("auth.user.updated", u))
		h.presence(m)
	}
}

// Revoke closes only the selected browser's sockets. A second device that is
// just reading chat must not interrupt the device carrying the active call.
func (h *Hub) Revoke(id, session string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.members[id]
	if m == nil {
		return
	}
	if session == "" {
		h.offline(m)
		return
	}
	for p := range m.peers {
		if p.sessionID == session {
			delete(m.peers, p)
			close(p.Done)
		}
	}
	if len(m.peers) == 0 {
		if m.owner == session || m.ChannelID == "" {
			h.offline(m)
		} else {
			h.expireLater(m)
		}
		return
	}
	if m.owner == session && m.ChannelID != "" {
		h.detach(m)
		h.presence(m)
	}
}

func (h *Hub) active(u store.User) error {
	if u.SessionID == "" {
		return nil
	}
	ok, err := h.db.ActiveSession(u.ID, u.SessionID)
	if err != nil {
		return err
	}
	if !ok {
		return fault.Unauthorized
	}
	return nil
}

func (h *Hub) protectMaster(id string) error {
	master, err := h.db.MasterID()
	if err != nil {
		return err
	}
	if master != "" && id == master {
		return fault.Forbidden
	}
	return nil
}
