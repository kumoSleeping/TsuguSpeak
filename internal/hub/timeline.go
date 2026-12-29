package hub

import (
	"context"
	"log/slog"
	"time"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/timeline"
)

// Record only the local sender. A second device signed into the same
// account may be reading the room without owning its media connection.
func (h *Hub) ReportTimeline(ctx context.Context, u store.User, id string, from int64, peaks []byte) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, err := h.speaker(u, id); err != nil {
		return err
	}
	m := h.members[u.ID]
	if m.owner != u.SessionID {
		return fault.NotJoined
	}
	if !h.channels[id].Trail.Records(u.ID) || h.settings.TimelineRetentionHours == 0 {
		return fault.Forbidden
	}
	now := time.Now()
	// A small clock skew or a late packet is fine, arbitrary backfill is not.
	if len(peaks) == 0 || len(peaks) > timeline.MaxPacket ||
		from < now.Add(-15*time.Second).UnixMilli() ||
		from > now.Add(2*time.Second).UnixMilli()-int64(len(peaks)-1)*timeline.Step {
		return fault.BadInput
	}
	if now.Sub(m.lastTimeline) < time.Second {
		return fault.TooManyAttempts
	}
	m.lastTimeline = now
	if err := h.active(u); err != nil {
		return err
	}
	return h.db.AddPeaks(ctx, store.TrailScope{ChannelID: id, UserID: u.ID}, from, peaks)
}

// Timeline reads outside the hub lock, like chat history. A lock change,
// a departure or a cleared trail during a long query invalidates its result.
func (h *Hub) Timeline(ctx context.Context, u store.User, id string, w timeline.Window, cursor string, limit int) (timeline.Page, error) {
	var empty timeline.Page
	if err := access.Check(u, access.Channel, id); err != nil {
		return empty, err
	}
	if !w.Valid() || limit < 1 || limit > 32 {
		return empty, fault.BadInput
	}
	h.mu.Lock()
	c := h.channels[id]
	allowed := h.canRead(u.ID, id)
	hours, rev := h.settings.TimelineRetentionHours, h.timelineRevision
	h.mu.Unlock()
	if c.Type != store.Voice {
		return empty, fault.NotFound
	}
	if !allowed || hours == 0 || !c.Trail.On && len(c.Trail.Except) == 0 {
		return empty, nil
	}
	page, err := h.db.ReadPeaks(ctx, id, w, timeline.Cutoff(time.Now(), hours), cursor, limit)
	if err != nil {
		return empty, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.timelineRevision != rev || h.channels[id].Type != store.Voice || !h.canRead(u.ID, id) {
		return empty, nil
	}
	if err := h.active(u); err != nil {
		return empty, err
	}
	return page, nil
}

func (h *Hub) expireTimeline() {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-h.ctx.Done():
			return
		case now := <-tick.C:
			if hours := h.Settings().TimelineRetentionHours; hours > 0 {
				if err := h.db.ExpirePeaks(h.ctx, timeline.Cutoff(now, hours)); err != nil && h.ctx.Err() == nil {
					slog.Warn("expire voice timeline", "error", err)
				}
			}
		}
	}
}
