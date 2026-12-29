package update

import (
	"archive/zip"
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

type bundleEntry struct {
	name string
	mode os.FileMode
}

func unpackBundle(t *testing.T, root string, extras ...bundleEntry) error {
	t.Helper()
	files := []bundleEntry{
		{appName + "/" + macBinary, 0755},
		{contents + "Info.plist", 0644},
		{contents + "_CodeSignature/CodeResources", 0644},
	}
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, file := range append(files, extras...) {
		h := &zip.FileHeader{Name: file.name}
		h.SetMode(file.mode)
		f, err := w.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if !file.mode.IsDir() {
			if _, err := f.Write([]byte(file.name)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return unpackZip(bytes.NewReader(b.Bytes()), int64(b.Len()), root, true)
}

func TestMacReleaseResources(t *testing.T) {
	if err := unpackBundle(t, t.TempDir()); err != nil {
		t.Fatal("without resources:", err)
	}
	root := t.TempDir()
	const icon = resourceDir + "/icon.icns"
	const stringsFile = resourceDir + "/zh-Hans.lproj/Localizable.strings"
	err := unpackBundle(t, root,
		bundleEntry{resourceDir + "/", os.ModeDir | 0755},
		bundleEntry{icon, 0644},
		bundleEntry{stringsFile, 0644},
	)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{icon, stringsFile} {
		b, err := os.ReadFile(filepath.Join(root, name))
		if err != nil || string(b) != name {
			t.Fatalf("resource missing or changed: %q", name)
		}
	}
}

func TestMacRejectInvalidResources(t *testing.T) {
	const dir = resourceDir + "/"
	for _, entry := range []bundleEntry{
		{dir + "../MacOS/other", 0644},
		{dir + "icons/../../extra", 0644},
		{dir + `..\\other`, 0644},
		{"/" + dir + "absolute", 0644},
		{contents + "PlugIns/helper", 0644},
		{dir + "link", os.ModeSymlink | 0777},
		{dir + "pipe", os.ModeNamedPipe | 0644},
		{dir + "executable", 0755},
		{dir + "setuid", os.ModeSetuid | 0600},
		{dir + "writable", 0666},
	} {
		if err := unpackBundle(t, t.TempDir(), entry); err == nil {
			t.Errorf("accepted %q with %v", entry.name, entry.mode)
		}
	}
	dup := bundleEntry{dir + "icon.icns", 0644}
	if err := unpackBundle(t, t.TempDir(), dup, dup); err == nil {
		t.Error("duplicate resource accepted")
	}
	entries := make([]bundleEntry, maxZipEntries)
	for i := range entries {
		entries[i] = bundleEntry{fmt.Sprintf("%s%d", dir, i), 0644}
	}
	if err := unpackBundle(t, t.TempDir(), entries...); err == nil {
		t.Error("oversized file list accepted")
	}
}
