package api_test

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"io"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"tsuguspeak/internal/store"
	"tsuguspeak/internal/timeline"
)

const timelinePath = "internal/voice.timeline"

type page struct {
	timeline.Window
	Tracks map[string][]byte
	Next   string
}

func (c *client) peaks(path string) page {
	c.t.Helper()
	raw := c.call(path, nil, "", 200)
	if len(raw) >= 2000 {
		c.t.Fatalf("oversized timeline: %d bytes", len(raw))
	}
	var p page
	decode(c.t, raw, &p)
	if p.Tracks == nil {
		c.t.Fatal("missing track map")
	}
	return p
}

func TestTimelineAccess(t *testing.T) {
	f := setup(t)
	guest, host, peer := f.browser(), f.claim(), f.login("Reader", false)
	start := time.Now().UnixMilli()/100*100 - 3000
	path := fmt.Sprintf("%s?channel_id=one&from=%d&to=%d", timelinePath, start, start+3000)
	packet := func(peaks []byte) obj { return obj{"channel_id": "one", "from": start, "peaks": peaks} }
	report := packet([]byte{0, 10, 240, 55, 0, 18})
	guest.failure(path, nil, 401, "unauthorized")
	guest.failure(timelinePath, report, 401, "unauthorized")
	host.failure(timelinePath, report, 409, "not_joined")
	host.voice("join", obj{"channel_id": "one"})
	for _, bad := range []obj{
		packet([]byte{0}), packet([]byte{0, 51}), packet(nil), packet(bytes.Repeat([]byte{42}, 512)),
		{"channel_id": "one", "from": start - 60000, "peaks": "AQ=="},
		{"channel_id": "one", "from": start + 60000, "peaks": "AQ=="},
		{"channel_id": "one", "from": start, "peaks": "AQ==", "user_id": peer.user.ID},
	} {
		host.failure(timelinePath, bad, 400, "bad_input")
	}
	for _, tail := range []string{"&bins=0", "&bins=601", "&format=wav", "&bins=abc"} {
		host.failure(path+tail, nil, 400, "bad_input")
	}
	host.voice("timeline", report)
	host.failure(timelinePath, report, 429, "too_many")
	if p := peer.peaks(path); p.Bins != 280 || len(p.Tracks[host.user.ID]) != 280 {
		t.Fatal("wrong default viewport")
	}
	if p := peer.peaks(path + "&bins=3"); !bytes.Equal(p.Tracks[host.user.ID], []byte{0, 240, 0}) {
		t.Fatalf("peaks: %v", p)
	}
	host.call("channel.update", obj{"channel_id": "one", "data": obj{"password": "private"}}, "", 200)
	if p := peer.peaks(path); len(p.Tracks) != 0 || p.Next != "" {
		t.Fatal("locked history disclosed")
	}
	peer.voice("join", obj{"channel_id": "one", "password": "private"})
	if len(peer.peaks(path).Tracks) != 1 {
		t.Fatal("admitted member has no history")
	}
	peer.voice("leave", obj{})
	if len(peer.peaks(path).Tracks) != 0 {
		t.Fatal("history visible after leaving")
	}
	toggle := obj{"channel_id": "one", "toggle_user_id": host.user.ID}
	host.voice("trail.set", toggle)
	host.failure(timelinePath, report, 403, "no_permission")
	host.voice("trail.set", toggle)
	if len(host.peaks(path).Tracks) != 0 {
		t.Fatal("cleared history reappeared")
	}
}

func TestTimelineRetention(t *testing.T) {
	f := setup(t)
	owner, peer := f.claim(), f.login("Guest", false)
	const field = "timeline_retention_hours"
	var cfg store.Settings
	decode(t, owner.voice("settings.get", obj{}), &cfg)
	if cfg.TimelineRetentionHours != 24 {
		t.Fatal("default retention is not 24 hours")
	}
	peer.failure("internal/voice.settings.update", obj{field: 0}, 403, "no_permission")
	owner.failure("internal/voice.settings.update", obj{field: 5}, 400, "bad_input")
	owner.voice("join", obj{"channel_id": "one"})
	start := time.Now().UnixMilli()/100*100 - 1000
	path := fmt.Sprintf("%s?channel_id=one&from=%d&to=%d", timelinePath, start, start+1000)
	q := obj{"channel_id": "one", "from": start, "peaks": []byte{94}}
	owner.voice("timeline", q)
	if len(peer.peaks(path).Tracks) != 1 {
		t.Fatal("missing track before purge")
	}
	for _, n := range []int{0, 1, 6, 24, 168, 720} {
		owner.voice("settings.update", obj{field: n})
		decode(t, peer.voice("settings.get", obj{}), &cfg)
		if cfg.TimelineRetentionHours != n {
			t.Fatalf("want retention %d got %d", n, cfg.TimelineRetentionHours)
		}
		if len(peer.peaks(path).Tracks) != 0 {
			t.Fatal("history not purged by local-only mode")
		}
		if n == 0 {
			owner.failure(timelinePath, q, 403, "no_permission")
		}
	}
}

func TestTimelineExport(t *testing.T) {
	f := setup(t)
	from := time.Now().UnixMilli()/100*100 - 5000
	path := fmt.Sprintf("%s?channel_id=one&from=%d&to=%d&bins=600", timelinePath, from, from+60000)
	members := map[string][]byte{}
	for i := range 4 {
		c := f.login(fmt.Sprintf("Track%d", i), true)
		c.voice("join", obj{"channel_id": "one"})
		samples := bytes.Repeat([]byte{byte(255 - i)}, 50)
		members[c.user.ID] = samples
		c.voice("timeline", obj{"channel_id": "one", "from": from, "peaks": samples})
	}
	c := f.login("Viewer", true)
	seen := map[string]bool{}
	for cursor := ""; ; {
		p := c.peaks(path + "&format=json&cursor=" + url.QueryEscape(cursor))
		for id, data := range p.Tracks {
			if seen[id] || len(data) != 600 || !bytes.Equal(data[:50], members[id]) || !timeline.Silent(data[50:]) {
				t.Fatalf("invalid track: %s", id)
			}
			seen[id] = true
		}
		if p.Next == "" {
			break
		}
		if p.Next <= cursor {
			t.Fatal("cursor did not advance")
		}
		cursor = p.Next
	}
	if len(seen) != len(members) {
		t.Fatal("missing tracks")
	}
	counts := map[string]int{}
	for cursor := ""; ; {
		res, err := c.http.Get(c.url + "/v1/" + path + "&format=csv&cursor=" + url.QueryEscape(cursor))
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || res.StatusCode != 200 || len(raw) >= 2000 || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/csv") {
			t.Fatalf("CSV: %d, %v", len(raw), err)
		}
		lines, err := csv.NewReader(bytes.NewReader(raw)).ReadAll()
		if err != nil || len(lines) < 2 || strings.Join(lines[0], ",") != "user_id,bin,time_ms,peak" {
			t.Fatal("invalid CSV")
		}
		for _, line := range lines[1:] {
			id := line[0]
			i := counts[id]
			if i >= len(members[id]) || line[1] != strconv.Itoa(i) || line[2] != strconv.FormatInt(from+int64(i)*100, 10) || line[3] != strconv.Itoa(int(members[id][i])) {
				t.Fatalf("invalid row %v", line)
			}
			counts[id]++
		}
		cursor = res.Header.Get("X-Next-Cursor")
		if cursor == "" {
			break
		}
	}
	for id, s := range members {
		if counts[id] != len(s) {
			t.Fatal("incomplete CSV")
		}
	}
}
