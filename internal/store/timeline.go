package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"slices"

	"tsuguspeak/internal/timeline"
)

// The archive is additive. Older settings without a retention field use the
// default on load, while an explicit zero must survive restarts.
const timelineSchema = `
 CREATE TABLE IF NOT EXISTS timeline (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL,
  peak INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY(channel_id,user_id,start_ms)
 ) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS timeline_expiry ON timeline(start_ms);`

type TrailScope struct {
	ChannelID, UserID string
}

type Timeline interface {
	AddPeaks(context.Context, TrailScope, int64, []byte) error
	ReadPeaks(context.Context, string, timeline.Window, int64, string, int) (timeline.Page, error)
	ExpirePeaks(context.Context, int64) error
}

func clearTimeline(tx *sql.Tx, s TrailScope) error {
	var err error
	switch {
	case s.ChannelID == "":
		_, err = tx.Exec("DELETE FROM timeline")
	case s.UserID == "":
		_, err = tx.Exec("DELETE FROM timeline WHERE channel_id=?", s.ChannelID)
	default:
		_, err = tx.Exec("DELETE FROM timeline WHERE channel_id=? AND user_id=?", s.ChannelID, s.UserID)
	}
	return err
}

func (s *SQLiteStore) ExpirePeaks(ctx context.Context, before int64) error {
	// After a long downtime, let other requests use SQLite between batches.
	const batch = 256
	var deleted int64
	for {
		res, err := s.db.ExecContext(ctx, `DELETE FROM timeline WHERE (channel_id,user_id,start_ms) IN
 (SELECT channel_id,user_id,start_ms FROM timeline WHERE start_ms<=? LIMIT ?)`, before-timeline.Minute, batch)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		deleted += n
		if n < batch {
			if deleted > 0 {
				_, _ = s.db.ExecContext(ctx, "PRAGMA incremental_vacuum(64)")
			}
			return nil
		}
	}
}

// When shortening retention, also trim the minute straddling the cutoff.
// Extending the setting later must not bring those samples back.
func trimTimeline(tx *sql.Tx, before int64) error {
	start := before - before%timeline.Minute
	if _, err := tx.Exec("DELETE FROM timeline WHERE start_ms<?", start); err != nil {
		return err
	}
	if start == before {
		return nil
	}
	rows, err := tx.Query("SELECT channel_id,user_id,data FROM timeline WHERE start_ms=?", start)
	if err != nil {
		return err
	}
	defer rows.Close()
	pending := map[TrailScope][]byte{}
	for rows.Next() {
		var scope TrailScope
		var data []byte
		if err := rows.Scan(&scope.ChannelID, &scope.UserID, &data); err != nil {
			return err
		}
		pending[scope] = data
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for scope, data := range pending {
		var raw [timeline.Points]byte
		if _, err := timeline.Decode(raw[:], data); err != nil {
			return err
		}
		clear(raw[:(before-start+timeline.Step-1)/timeline.Step])
		if err := saveMinute(tx, scope, start, raw[:]); err != nil {
			return err
		}
	}
	return nil
}

func saveMinute(tx *sql.Tx, scope TrailScope, start int64, raw []byte) error {
	raw = bytes.TrimRight(raw, "\x00")
	if len(raw) == 0 {
		_, err := tx.Exec("DELETE FROM timeline WHERE channel_id=? AND user_id=? AND start_ms=?", scope.ChannelID, scope.UserID, start)
		return err
	}
	_, err := tx.Exec(`INSERT INTO timeline(channel_id,user_id,start_ms,peak,data) VALUES(?,?,?,?,?)
 ON CONFLICT(channel_id,user_id,start_ms) DO UPDATE SET peak=excluded.peak,data=excluded.data`,
		scope.ChannelID, scope.UserID, start, slices.Max(raw), timeline.Encode(raw))
	return err
}

// A packet touches at most two minutes. Overlap at a packet boundary must
// not erase peaks or count the same instant twice.
func (s *SQLiteStore) AddPeaks(ctx context.Context, scope TrailScope, from int64, peaks []byte) error {
	if timeline.Silent(peaks) {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Quantize into [from, from+100ms) even for callers off the UTC grid.
	from += (timeline.Step - from%timeline.Step) % timeline.Step
	for len(peaks) > 0 {
		start := from - from%timeline.Minute
		offset := int((from - start) / timeline.Step)
		n := min(len(peaks), timeline.Points-offset)
		part := peaks[:n]
		peaks = peaks[n:]
		from += int64(n) * timeline.Step
		if timeline.Silent(part) {
			continue
		}
		var data []byte
		var raw [timeline.Points]byte
		err := tx.QueryRow("SELECT data FROM timeline WHERE channel_id=? AND user_id=? AND start_ms=?", scope.ChannelID, scope.UserID, start).Scan(&data)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err := timeline.Decode(raw[:], data); err != nil {
			return err
		}
		for i, v := range part {
			raw[offset+i] = max(raw[offset+i], v)
		}
		if err := saveMinute(tx, scope, start, raw[:]); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *SQLiteStore) ReadPeaks(ctx context.Context, channel string, w timeline.Window, since int64, cursor string, limit int) (timeline.Page, error) {
	var page timeline.Page
	since = max(w.From, since)
	if w.To <= since {
		return page, nil
	}
	first := since - since%timeline.Minute
	// Seek into the requested time range for each member. DISTINCT over
	// the archive would scan weeks of old blocks even for a 15 second view.
	rows, err := s.db.QueryContext(ctx, `SELECT u.id FROM users u
 WHERE u.id>=? AND EXISTS(SELECT 1 FROM timeline t
 WHERE t.channel_id=? AND t.user_id=u.id AND t.start_ms>=? AND t.start_ms<?)
 ORDER BY u.id LIMIT ?`, cursor, channel, first, w.To, limit+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return page, err
		}
		if len(ids) == limit {
			page.Next = id
			continue
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	for _, id := range ids {
		peaks, err := s.track(ctx, TrailScope{channel, id}, w, first, since)
		if err != nil {
			return page, err
		}
		if !timeline.Silent(peaks) {
			page.Tracks = append(page.Tracks, timeline.Track{UserID: id, Peaks: peaks})
		}
	}
	return page, nil
}

func (s *SQLiteStore) track(ctx context.Context, scope TrailScope, w timeline.Window, first, since int64) ([]byte, error) {
	out := make([]byte, w.Bins)
	var raw [timeline.Points]byte
	// At coarse zoom, read just the cached maximum for every minute
	// contained in a bin. Only boundary minutes require decoding. Release
	// the database connection between batches for chat and session requests.
	const batch = 256
	const q = `SELECT start_ms, peak, CASE WHEN start_ms>=?5 AND start_ms+?6<?4
 AND (start_ms-?7)*?8/?9=(start_ms+?6-?7)*?8/?9 THEN NULL ELSE data END
 FROM timeline WHERE channel_id=?1 AND user_id=?2 AND start_ms>=?3 AND start_ms<?4
 ORDER BY start_ms LIMIT ?10`
	for {
		rows, err := s.db.QueryContext(ctx, q, scope.ChannelID, scope.UserID, first, w.To, since, timeline.Minute-timeline.Step, w.From, w.Bins, w.To-w.From, batch)
		if err != nil {
			return nil, err
		}
		n := 0
		for rows.Next() {
			var start int64
			var peak byte
			var data []byte
			if err := rows.Scan(&start, &peak, &data); err != nil {
				rows.Close()
				return nil, err
			}
			if data == nil {
				w.Fold(out, start, []byte{peak}, since)
			} else {
				count, err := timeline.Decode(raw[:], data)
				if err != nil {
					rows.Close()
					return nil, err
				}
				w.Fold(out, start, raw[:count], since)
			}
			n++
			first = start + timeline.Minute
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if n < batch {
			return out, nil
		}
	}
}
