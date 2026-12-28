package update

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"

	"tsuguspeak/internal/version"
)

type Asset struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}
type Manifest struct {
	Version string `json:"version"`
	Notes   string `json:"notes"`
	Asset
	Platforms  map[string]Asset `json:"platforms"`
	Prerelease bool             `json:"prerelease"`
}

const platform = runtime.GOOS + "-" + runtime.GOARCH

func (m Manifest) asset() Asset {
	if a, ok := m.Platforms[platform]; ok {
		return a
	}
	return m.Asset
}
func (m Manifest) offered(current string, beta bool) bool {
	if !beta && (m.Prerelease || !Stable(m.Version)) {
		return false
	}
	if strings.HasPrefix(m.Version, "b.") {
		commit := strings.TrimPrefix(m.Version, "b.")
		return beta && m.Version != current && len(commit) >= 7 && !strings.HasPrefix(version.Commit, commit) && !strings.HasPrefix(commit, version.Commit)
	}
	return Newer(m.Version, current) || Stable(m.Version) && strings.HasPrefix(current, "b.")
}

// Plain HTTP is only allowed for local mirrors and tests. Never follow a
// redirect to an untrusted transport when downloading executable code.
func trusted(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")
}
func (u *Updater) get(ctx context.Context, raw, accept string) (*http.Response, error) {
	if !trusted(raw) {
		return nil, errors.New("update URL must use HTTPS or loopback HTTP")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", raw, nil)
	if err != nil {
		return nil, errors.New("invalid update URL")
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", "tsuguspeak/"+version.Version)
	client := *u.o.Client
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if len(via) >= 10 || !trusted(next.URL.String()) {
			return errors.New("invalid update redirect")
		}
		if u.o.Client.CheckRedirect != nil {
			return u.o.Client.CheckRedirect(next, via)
		}
		return nil
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("cannot reach update source")
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("update source returned HTTP %d", resp.StatusCode)
	}
	return resp, nil
}

func (u *Updater) getJSON(ctx context.Context, raw string, v any) error {
	resp, err := u.get(ctx, raw, "application/json")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if err = json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(v); err != nil {
		return errors.New("invalid update manifest")
	}
	return nil
}

func (u *Updater) manifest(ctx context.Context, beta bool) (Manifest, error) {
	var m Manifest
	source := strings.TrimSpace(u.o.Source)
	var err error
	if repo, ok := strings.CutPrefix(source, "github:"); ok {
		m, err = u.github(ctx, repo, beta)
	} else {
		err = u.getJSON(ctx, source, &m)
	}
	if err != nil {
		return Manifest{}, err
	}
	m.Version = strings.TrimSpace(m.Version)
	if m.Version == "" {
		return Manifest{}, errors.New("update manifest has no version")
	}
	return m, nil
}

type release struct {
	Tag               string `json:"tag_name"`
	Body              string `json:"body"`
	Draft, Prerelease bool
	Published         time.Time `json:"published_at"`
	Assets            []struct {
		Name, Digest string
		URL          string `json:"browser_download_url"`
		Size         int64
	}
}

func (u *Updater) github(ctx context.Context, repo string, beta bool) (Manifest, error) {
	owner, project, ok := strings.Cut(repo, "/")
	if !ok || owner == "" || project == "" || strings.ContainsAny(project, "/?#") || strings.ContainsAny(owner, "?#") {
		return Manifest{}, errors.New("invalid GitHub repository")
	}
	base := strings.TrimRight(u.o.GitHubAPI, "/") + "/repos/" + repo + "/releases"
	var r release
	if beta {
		var all []release
		if err := u.getJSON(ctx, base, &all); err != nil {
			return Manifest{}, err
		}
		for _, candidate := range all {
			if !candidate.Draft && (r.Tag == "" || candidate.Published.After(r.Published)) {
				r = candidate
			}
		}
	} else if err := u.getJSON(ctx, base+"/latest", &r); err != nil {
		return Manifest{}, err
	}
	if r.Tag == "" || r.Draft || !beta && r.Prerelease {
		return Manifest{}, errors.New("no matching release")
	}
	notes, _, _ := strings.Cut(r.Body, "<!-- tsuguspeak:assets -->")
	m := Manifest{Version: r.Tag, Notes: strings.TrimSpace(notes), Prerelease: r.Prerelease}
	var sums, name string
	for _, a := range r.Assets {
		switch a.Name {
		case "SHA256SUMS", "SHA256SUMS.txt":
			sums = a.URL
		case "tsuguspeak-" + platform, "tsuguspeak-" + platform + ".tar.gz":
			if strings.HasSuffix(name, ".tar.gz") {
				continue
			}
			name = a.Name
			m.Asset = Asset{URL: a.URL, SHA256: strings.TrimPrefix(a.Digest, "sha256:"), Size: a.Size}
		}
	}
	if name == "" {
		return Manifest{}, errors.New("release has no binary for " + platform)
	}
	if m.SHA256 == "" && sums != "" {
		resp, err := u.get(ctx, sums, "text/plain")
		if err != nil {
			return Manifest{}, err
		}
		defer resp.Body.Close()
		sc := bufio.NewScanner(io.LimitReader(resp.Body, 1<<20))
		for sc.Scan() {
			f := strings.Fields(sc.Text())
			if len(f) == 2 && strings.TrimPrefix(f[1], "*") == name {
				m.SHA256 = f[0]
				break
			}
		}
		if err = sc.Err(); err != nil {
			return Manifest{}, err
		}
	}
	return m, nil
}
