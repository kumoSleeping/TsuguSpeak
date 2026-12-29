package api

import (
	"bytes"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/timeline"
)

const timelineBudget = 1999

type peakPacket struct {
	ChannelID string `json:"channel_id"`
	From      int64  `json:"from"`
	Peaks     string `json:"peaks"`
}

type timelineReply struct {
	timeline.Window
	Tracks map[string][]byte `json:"tracks"`
	Next   string            `json:"next"`
}

func (s Server) timeline(mux *http.ServeMux) {
	const path = "/v1/internal/voice.timeline"
	report := post(s, func(u store.User, q peakPacket, r *http.Request) (any, error) {
		data, err := base64.StdEncoding.Strict().DecodeString(q.Peaks)
		if err != nil || q.ChannelID == "" {
			return nil, fault.BadInput
		}
		var levels [timeline.MaxPacket]byte
		n, err := timeline.Decode(levels[:], data)
		if err != nil || n == 0 {
			return nil, fault.BadInput
		}
		return nil, s.Hub.ReportTimeline(r.Context(), u, q.ChannelID, q.From, levels[:n])
	})
	mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 512)
		report(w, r)
	})
	mux.HandleFunc("GET "+path, s.viewport)
}

func (s Server) viewport(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	u, err := s.Auth.Current(r)
	if err != nil {
		fault.Write(w, err)
		return
	}
	q := r.URL.Query()
	room, format, cursor := q.Get("channel_id"), q.Get("format"), q.Get("cursor")
	from, e1 := strconv.ParseInt(q.Get("from"), 10, 64)
	to, e2 := strconv.ParseInt(q.Get("to"), 10, 64)
	win := timeline.Window{From: from, To: to, Bins: timeline.DefaultBins}
	if q.Has("bins") {
		win.Bins, _ = strconv.Atoi(q.Get("bins"))
	}
	if room == "" || e1 != nil || e2 != nil || !win.Valid() || (format != "" && format != "json" && format != "csv") || len(cursor) > 64 {
		fault.Write(w, fault.BadInput)
		return
	}
	offset := 0
	if id, tail, found := strings.Cut(cursor, ":"); found {
		cursor = id
		offset, err = strconv.Atoi(tail)
		if format != "csv" || id == "" || err != nil || offset < 0 || offset >= win.Bins {
			fault.Write(w, fault.BadInput)
			return
		}
	}
	// Leave space for the envelope and a continuation key. Stop at a
	// member boundary for JSON, never truncate or requantize a track.
	limit := min(32, 1800/(base64.StdEncoding.EncodedLen(win.Bins)+36))
	page, err := s.Hub.Timeline(r.Context(), u, room, win, cursor, limit)
	if err != nil {
		fault.Write(w, err)
		return
	}
	if format == "csv" {
		writeTimelineCSV(w, win, page, cursor, offset)
		return
	}
	result := timelineReply{Window: win, Tracks: make(map[string][]byte), Next: page.Next}
	for _, track := range page.Tracks {
		result.Tracks[track.UserID] = track.Peaks
	}
	data, err := json.Marshal(result)
	if err != nil || len(data) > timelineBudget {
		fault.Write(w, fault.Internal)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(data)
}

// CSV is sparse: each row is a nonzero bin, with the bin's start in Unix
// milliseconds. The header cursor points to the first row not yet returned.
func writeTimelineCSV(w http.ResponseWriter, win timeline.Window, page timeline.Page, cursor string, offset int) {
	var buf bytes.Buffer
	csvOut := csv.NewWriter(&buf)
	csvOut.Write([]string{"user_id", "bin", "time_ms", "peak"})
	csvOut.Flush()
	next := page.Next
rows:
	for _, track := range page.Tracks {
		for i, v := range track.Peaks {
			if v == 0 || track.UserID == cursor && i < offset {
				continue
			}
			start := win.From + int64(i)*(win.To-win.From)/int64(win.Bins)
			pos := buf.Len()
			csvOut.Write([]string{track.UserID, strconv.Itoa(i), strconv.FormatInt(start, 10), strconv.Itoa(int(v))})
			csvOut.Flush()
			if buf.Len() > timelineBudget {
				buf.Truncate(pos)
				next = track.UserID + ":" + strconv.Itoa(i)
				break rows
			}
		}
	}
	if next != "" {
		w.Header().Set("X-Next-Cursor", next)
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	_, _ = w.Write(buf.Bytes())
}
