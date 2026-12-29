package update

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	maxBinary = 128 << 20
	appName   = "TsuguSpeak.app"
	macBinary = "Contents/MacOS/TsuguSpeak"
)

type Prepared struct {
	root, target, next, binary, tag string
	current                         os.FileInfo
}

// Close discards only files in this attempt's private staging directory.
func (p *Prepared) Close() { _ = os.RemoveAll(p.root) }

type progressReader struct {
	io.Reader
	total, read int64
	percent     int
	last        time.Time
	report      func(int)
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.Reader.Read(b)
	p.read += int64(n)
	if p.total > 0 && p.report != nil {
		if pct := min(99, int(p.read*100/p.total)); pct > p.percent && time.Since(p.last) >= 100*time.Millisecond {
			p.last = time.Now()
			p.percent = pct
			p.report(pct)
		}
	}
	return n, err
}

func (r *Release) download(ctx context.Context, transport http.RoundTripper, dst *os.File, progress func(int)) (int64, error) {
	resp, err := get(ctx, transport, r.url)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.ContentLength > maxArchive {
		return 0, ErrArchive
	}
	reader := &progressReader{Reader: resp.Body, total: max(resp.ContentLength, r.size), report: progress}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, h), io.LimitReader(reader, maxArchive+1))
	if err != nil {
		return 0, errors.New("下载未完成")
	}
	if n > maxArchive || r.size > 0 && r.size != n || [sha256.Size]byte(h.Sum(nil)) != r.sum {
		return 0, ErrChecksum
	}
	return n, nil
}

// Prepare never runs the downloaded code. Stage alongside the installed
// executable (or the entire .app) so activation stays on one filesystem.
func (r *Release) Prepare(ctx context.Context, transport http.RoundTripper, exe string, progress func(int)) (*Prepared, error) {
	target, err := filepath.EvalSymlinks(exe)
	if err != nil {
		return nil, err
	}
	if runtime.GOOS == "darwin" {
		exe = target
		target = filepath.Dir(filepath.Dir(filepath.Dir(exe)))
		if filepath.Ext(target) != ".app" || filepath.Join(target, macBinary) != exe {
			return nil, errors.New("请从应用程序目录启动")
		}
	}
	info, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	root, err := os.MkdirTemp(filepath.Dir(target), ".tsuguspeak-update-")
	if err != nil {
		return nil, errors.New("安装目录不可写，请移到可写目录")
	}
	p := &Prepared{root: root, target: target, current: info, tag: r.Tag}
	ok := false
	defer func() {
		if !ok {
			p.Close()
		}
	}()
	file, err := os.Create(filepath.Join(root, "package"))
	if err != nil {
		return nil, err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	size, err := r.download(ctx, transport, file, progress)
	if err != nil {
		return nil, err
	}
	switch runtime.GOOS {
	case "linux":
		p.next = filepath.Join(root, "tsuguspeak-desktop")
		p.binary = p.next
		err = unpackTar(io.NewSectionReader(file, 0, size), p.next)
	case "windows":
		p.next = filepath.Join(root, "TsuguSpeak.exe")
		p.binary = p.next
		err = unpackZip(file, size, root, false)
	case "darwin":
		p.next = filepath.Join(root, appName)
		p.binary = filepath.Join(p.next, macBinary)
		err = unpackZip(file, size, root, true)
	default:
		err = ErrArchive
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrArchive, err)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	ok = true
	return p, nil
}

func writeFile(dst string, src io.Reader, size int64, mode os.FileMode) error {
	if size < 0 || size > maxBinary {
		return ErrArchive
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
		return err
	}
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(src, size+1))
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if n != size {
		return ErrArchive
	}
	return closeErr
}

func unpackTar(src io.Reader, dst string) error {
	gz, err := gzip.NewReader(src)
	if err != nil {
		return err
	}
	defer gz.Close()
	stream := &io.LimitedReader{R: gz, N: maxBinary + (1 << 20)}
	tr := tar.NewReader(stream)
	h, err := tr.Next()
	if err != nil || h.Name != "tsuguspeak-desktop" || h.Typeflag != tar.TypeReg || h.Size == 0 {
		return ErrArchive
	}
	if err = writeFile(dst, tr, h.Size, 0755); err != nil {
		return err
	}
	if _, err = tr.Next(); err != io.EOF {
		return ErrArchive
	}
	// tar stops at the end blocks. Read the gzip trailer to verify its CRC.
	if _, err := io.Copy(io.Discard, stream); err != nil || stream.N == 0 {
		return ErrArchive
	}
	return nil
}

const (
	maxZipEntries = 512
	maxResources  = 32 << 20
	contents      = appName + "/Contents/"
	resourceDir   = contents + "Resources"
)

func bundleDir(name string) bool {
	switch name {
	case appName, appName + "/Contents", contents + "MacOS", contents + "_CodeSignature", resourceDir:
		return true
	}
	return false
}

// A Mac release must contain the signed executable and its two manifests.
// The Resources subtree can change between versions. Never restore archive
// permissions, links or executable resources.
func unpackZip(src io.ReaderAt, size int64, root string, mac bool) error {
	z, err := zip.NewReader(src, size)
	if err != nil {
		return err
	}
	if len(z.File) > maxZipEntries {
		return ErrArchive
	}
	bin := "TsuguSpeak.exe"
	if mac {
		bin = appName + "/" + macBinary
	}
	seen := make(map[string]bool, len(z.File))
	remaining := int64(maxResources)
	for _, f := range z.File {
		name := strings.TrimSuffix(f.Name, "/")
		mode := f.Mode()
		if !fs.ValidPath(name) || name == "." || len(name) > 1024 || strings.ContainsAny(name, "\\:\x00") || seen[name] {
			return ErrArchive
		}
		// Unix archives carry permission bits. DOS headers have synthetic modes.
		host := f.CreatorVersion >> 8
		if mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 || (host == 3 || host == 19) && mode.Perm()&0002 != 0 {
			return ErrArchive
		}
		seen[name] = true
		resource := mac && strings.HasPrefix(name, resourceDir+"/")
		if mode.Type() == os.ModeDir {
			if !mac || name == f.Name || f.UncompressedSize64 != 0 || (!resource && !bundleDir(name)) {
				return ErrArchive
			}
			continue
		}
		if !mode.IsRegular() || name != f.Name || f.UncompressedSize64 > maxBinary ||
			(name != bin && mode.Perm()&0111 != 0) {
			return ErrArchive
		}
		n := int64(f.UncompressedSize64)
		perm := os.FileMode(0644)
		switch {
		case name == bin:
			perm = 0755
		case resource:
			remaining -= n
			if remaining < 0 {
				return ErrArchive
			}
		case mac && (name == contents+"Info.plist" || name == contents+"_CodeSignature/CodeResources"):
			if n > 1<<20 {
				return ErrArchive
			}
		default:
			return ErrArchive
		}
		if !resource && n == 0 {
			return ErrArchive
		}
		in, err := f.Open()
		if err != nil {
			return err
		}
		err = writeFile(filepath.Join(root, filepath.FromSlash(name)), in, n, perm)
		in.Close()
		if err != nil {
			return err
		}
	}
	if !seen[bin] || mac && (!seen[contents+"Info.plist"] || !seen[contents+"_CodeSignature/CodeResources"]) {
		return ErrArchive
	}
	return nil
}

// Install is only called after the explicit restart action. Verify the staged
// build before touching the running copy, even if the archive hash matched.
func (p *Prepared) Install(ctx context.Context) error {
	if runtime.GOOS == "darwin" {
		err := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--deep", "--strict", `-R=identifier "app.tsuguspeak.desktop"`, p.next).Run()
		if err != nil {
			return errors.New("应用签名校验失败")
		}
	}
	out, err := exec.CommandContext(ctx, p.binary, "--version").Output()
	if err != nil || strings.TrimSpace(string(out)) != "tsuguspeak-desktop "+p.tag {
		return ErrArchive
	}
	cur, err := os.Stat(p.target)
	if err != nil || !os.SameFile(p.current, cur) {
		return errors.New("安装位置已变更")
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	return replace(p.next, p.target)
}
