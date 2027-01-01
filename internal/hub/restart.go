package hub

import (
	"encoding/json"
	"errors"
	"os"
	"time"

	"tsuguspeak/internal/atomicfile"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/update"
)

func (h *Hub) UpdateChanged(state update.State) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.broadcast("update.changed", state)
}

func (h *Hub) Occupied() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, m := range h.members {
		if m.ChannelID != "" {
			return true
		}
	}
	return false
}

type savedSlot struct {
	Owner string `json:"owner_session"`
	Presence
	Until time.Time `json:"until"`
}

// Save after draining HTTP requests. A second restart must not extend the
// grace period of a member whose last socket already closed.
func (h *Hub) SaveSlots(path string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	slots := []savedSlot{}
	deadline := time.Now().Add(Grace)
	for _, m := range h.members {
		if m.ChannelID == "" {
			continue
		}
		until := m.expires
		if until.IsZero() {
			until = deadline
		}
		slots = append(slots, savedSlot{Owner: m.owner, Presence: m.Presence, Until: until})
	}
	return atomicfile.JSON(path, slots)
}

func (h *Hub) RestoreSlots(path string) error {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var slots []savedSlot
	if err = json.Unmarshal(raw, &slots); err != nil {
		return err
	}
	if err = os.Remove(path); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	for _, s := range slots {
		if !s.Until.After(now) || s.Until.After(now.Add(Grace)) || s.ID == "" || h.channels[s.ChannelID].Type != store.Voice {
			continue
		}
		ok, err := h.db.ActiveSession(s.ID, s.Owner)
		if err != nil {
			return err
		}
		if !ok {
			h.updateMedia(s.ChannelID, s.ID)
			continue
		}
		m := h.ensure(s.User)
		m.owner = s.Owner
		m.Presence = s.Presence
		m.wsLost = s.Reconnecting
		m.joinedAt = now
		m.expires = s.Until
		h.expireLater(m)
	}
	return nil
}
