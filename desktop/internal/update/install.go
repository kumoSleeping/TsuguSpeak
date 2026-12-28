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

func writeFile(dst string, src io.Reader, size, limit int64, mode os.FileMode) error {
	if size < 1 || size > limit {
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
	if err != nil || h.Name != "tsuguspeak-desktop" || h.Typeflag != tar.TypeReg {
		return ErrArchive
	}
	if err = writeFile(dst, tr, h.Size, maxBinary, 0755); err != nil {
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

// Only extract the files actually shipped. Archive paths never select an
// arbitrary destination, nor may a link redirect a later write.
func unpackZip(src io.ReaderAt, size int64, root string, mac bool) error {
	z, err := zip.NewReader(src, size)
	if err != nil {
		return err
	}
	bin := "TsuguSpeak.exe"
	if mac {
		bin = appName + "/" + macBinary
	}
	files := map[string]bool{bin: true}
	if mac {
		files[appName+"/Contents/Info.plist"] = true
		files[appName+"/Contents/_CodeSignature/CodeResources"] = true
	}
	for _, f := range z.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if !files[f.Name] || !f.Mode().IsRegular() {
			return ErrArchive
		}
		delete(files, f.Name)
		limit, mode := int64(1<<20), os.FileMode(0644)
		if f.Name == bin {
			limit, mode = maxBinary, 0755
		}
		in, err := f.Open()
		if err != nil {
			return err
		}
		err = writeFile(filepath.Join(root, f.Name), in, int64(f.UncompressedSize64), limit, mode)
		in.Close()
		if err != nil {
			return err
		}
	}
	if len(files) != 0 {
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
