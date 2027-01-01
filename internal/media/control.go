package media

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

var livekitHTTP = &http.Client{
	Transport: &http.Transport{
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	},
}

func (l ExternalLiveKit) call(ctx context.Context, method, room string, body map[string]any, out any) error {
	grant := map[string]any{"roomList": true}
	if room != "" {
		grant = map[string]any{"roomAdmin": true, "room": room}
		body["room"] = room
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(l.API, "/")+"/twirp/livekit.RoomService/"+method, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+l.sign(store.User{}, grant))
	resp, err := livekitHTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound && room != "" {
		return nil
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("LiveKit %s: %s", method, resp.Status)
	}
	if out == nil {
		_, err = io.Copy(io.Discard, resp.Body)
		return err
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (l ExternalLiveKit) Set(ctx context.Context, room, id string, perm Permission) error {
	body := map[string]any{"identity": id}
	if perm == Absent {
		return l.call(ctx, "RemoveParticipant", room, body, nil)
	}
	body["permission"] = map[string]any{"canSubscribe": true, "canPublish": perm == Publish, "canPublishData": false, "canPublishSources": []string{"MICROPHONE"}}
	return l.call(ctx, "UpdateParticipant", room, body, nil)
}

type participant struct {
	Identity   string
	Permission struct{ CanPublish bool }
}

type roomInfo struct {
	Name            string
	NumParticipants int `json:"numParticipants"`
	Count           int `json:"num_participants"`
}

func (l ExternalLiveKit) rooms(ctx context.Context) ([]roomInfo, error) {
	var list struct{ Rooms []roomInfo }
	err := l.call(ctx, "ListRooms", "", map[string]any{}, &list)
	return list.Rooms, err
}

func (l ExternalLiveKit) check(ctx context.Context, obs Observer, room string, p participant) (Permission, error) {
	if !strings.HasPrefix(room, "ch_") || p.Identity == "" {
		return Absent, nil
	}
	want := obs.Permission(room, p.Identity)
	if want == Absent || p.Permission.CanPublish != (want == Publish) {
		return want, l.Set(ctx, room, p.Identity, want)
	}
	return want, nil
}

func (l ExternalLiveKit) Reconcile(ctx context.Context, obs Observer) error {
	rooms, err := l.rooms(ctx)
	if err != nil {
		return err
	}
	active := make(map[string]map[string]bool)
	var errs []error
	listFailed := false
	for _, r := range rooms {
		if !strings.HasPrefix(r.Name, "ch_") {
			continue
		}
		var data struct{ Participants []participant }
		if err := l.call(ctx, "ListParticipants", r.Name, map[string]any{}, &data); err != nil {
			listFailed = true
			errs = append(errs, err)
			continue
		}
		for _, p := range data.Participants {
			want, err := l.check(ctx, obs, r.Name, p)
			if err != nil {
				errs = append(errs, err)
			}
			if want != Absent && p.Identity != "" {
				if active[r.Name] == nil {
					active[r.Name] = make(map[string]bool)
				}
				active[r.Name][p.Identity] = true
			}
		}
	}
	if !listFailed {
		obs.MediaSnapshot(active)
	}
	return errors.Join(errs...)
}

// LiveKit signs both the JWT and a hash of the exact webhook bytes.
func (l ExternalLiveKit) Webhook(r *http.Request, obs Observer) error {
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return fault.Unauthorized
	}
	dec := base64.RawURLEncoding.DecodeString
	sig, err := dec(parts[2])
	if err != nil || !hmac.Equal(sig, l.mac(parts[0]+"."+parts[1])) {
		return fault.Unauthorized
	}
	head, _ := dec(parts[0])
	payload, _ := dec(parts[1])
	var alg struct{ Alg string }
	var claims struct {
		Iss, Sha256 string
		Nbf, Exp    int64
	}
	now := time.Now().Unix()
	if json.Unmarshal(head, &alg) != nil || alg.Alg != "HS256" || json.Unmarshal(payload, &claims) != nil || claims.Iss != l.Key || now < claims.Nbf || now >= claims.Exp {
		return fault.Unauthorized
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return fault.BadInput
	}
	sum := sha256.Sum256(b)
	if claims.Sha256 != base64.StdEncoding.EncodeToString(sum[:]) {
		return fault.Unauthorized
	}
	var data struct {
		Event       string
		Room        roomInfo
		Participant participant
	}
	if json.Unmarshal(b, &data) != nil {
		return fault.BadInput
	}
	switch data.Event {
	case "participant_joined":
		perm, err := l.check(r.Context(), obs, data.Room.Name, data.Participant)
		if err == nil && perm != Absent && strings.HasPrefix(data.Room.Name, "ch_") && data.Participant.Identity != "" {
			obs.MediaJoined(data.Room.Name, data.Participant.Identity)
		}
		return err
	case "participant_left":
		if strings.HasPrefix(data.Room.Name, "ch_") && data.Participant.Identity != "" {
			obs.MediaLeft(data.Room.Name, data.Participant.Identity)
		}
	}
	return nil
}
