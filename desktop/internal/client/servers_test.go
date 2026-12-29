package client

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

func TestServerSelection(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/_ir/health" {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, `{"ok":true,"service":"tsuguspeak"}`)
	}))
	defer s.Close()
	origin, err := address(s.Listener.Addr().String())
	if err != nil || origin != s.URL {
		t.Fatalf("local address: %q, %v", origin, err)
	}
	if err = check(t.Context(), origin, false); err != nil {
		t.Fatal(err)
	}
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/_ir/health":
			fmt.Fprint(w, `{"ok":true}`)
		case "/":
			fmt.Fprint(w, `<!doctype html><head><title>TsuguSpeak</title></head>`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer legacy.Close()
	if err = check(t.Context(), legacy.URL, true); err != nil {
		t.Fatalf("legacy TsuguSpeak rejected: %v", err)
	}
	iridium := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/_ir/health":
			fmt.Fprint(w, `{"ok":true}`)
		case "/":
			fmt.Fprint(w, `<!doctype html><head><title>Iridium</title></head>`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer iridium.Close()
	if err = check(t.Context(), iridium.URL, true); err == nil || !strings.Contains(err.Error(), "TsuguSpeak") {
		t.Fatalf("iridium server should be rejected: %v", err)
	}
	wrongService := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"ok":true,"service":"iridium"}`)
	}))
	defer wrongService.Close()
	if err = check(t.Context(), wrongService.URL, true); err == nil || !strings.Contains(err.Error(), "TsuguSpeak") {
		t.Fatalf("wrong service should be rejected: %v", err)
	}
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, s.URL+"/_ir/health", http.StatusFound)
	}))
	defer other.Close()
	if err = check(t.Context(), other.URL, true); err == nil {
		t.Fatal("a redirect did not check the selected server")
	}
}

func TestServerMicrophone(t *testing.T) {
	origin, err := address("Voice.Example.com:443/")
	if err != nil || origin != "https://voice.example.com" {
		t.Fatal(origin, err)
	}
	for _, tc := range []struct {
		page  string
		kinds []mygo.Permission
		want  bool
	}{
		{"https://voice.example.com:443", []mygo.Permission{mygo.PermissionMicrophone}, true},
		{"https://voice.example.com:8443", []mygo.Permission{mygo.PermissionMicrophone}, false},
		{"https://other.example.com", []mygo.Permission{mygo.PermissionMicrophone}, false},
		{"http://voice.example.com", []mygo.Permission{mygo.PermissionMicrophone}, false},
		{origin, []mygo.Permission{mygo.PermissionMicrophone, mygo.PermissionCamera}, false},
	} {
		if got := microphone(origin, mygo.PermissionRequest{Origin: tc.page, Permissions: tc.kinds}); got != tc.want {
			t.Errorf("permission for %s %v: %t", tc.page, tc.kinds, got)
		}
	}
}

func TestRecentServersSurviveRestart(t *testing.T) {
	dir := t.TempDir()
	b, err := openBookmarks(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range []string{"https://a.test", "https://b.test", "https://a.test", "https://c.test"} {
		if err = b.update(entry, true); err != nil {
			t.Fatal(err)
		}
	}
	if err = b.update("https://c.test", false); err != nil {
		t.Fatal(err)
	}
	got, err := openBookmarks(dir)
	if err != nil || !slices.Equal(got.list, []string{"https://a.test", "https://b.test"}) {
		t.Fatal(got.list, err)
	}
}

func TestLoginLink(t *testing.T) {
	token := strings.Repeat("a", 43)
	server, got := loginLink(" https://ts.example.com/#login=" + token + " ")
	origin, err := address(server)
	if err != nil || got != token || origin != "https://ts.example.com" || entry(origin, got) != origin+"/#login="+token {
		t.Fatal(server, got, err)
	}
	for _, raw := range []string{"https://ts.example.com/#login=short", "https://ts.example.com/#claim=" + token} {
		server, got = loginLink(raw)
		if _, err = address(server); err == nil || got != "" {
			t.Fatal("accepted", raw)
		}
	}
}
