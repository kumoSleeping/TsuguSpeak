package api

import (
	"context"
	"io"
	"net/http"
	"time"
)

// MediaUpload reads an authorized file upload with a hard size cap and the
// shared inbound budget. Use after authentication, before decoding the file.
func (s *Server) MediaUpload(w http.ResponseWriter, r *http.Request, maxBytes int64) io.ReadCloser {
	body := http.MaxBytesReader(w, r.Body, maxBytes)
	if s.limits == nil || (r.ContentLength >= 0 && r.ContentLength <= smallMedia) {
		return body
	}
	return &mediaBody{ReadCloser: body, ctx: r.Context(), control: http.NewResponseController(w), bucket: &s.limits.up}
}

// MediaDownload wraps ServeContent, ServeFile and FileServerFS for bulk data.
// HEAD, conditional responses and small files pass through without waiting.
func (s *Server) MediaDownload(w http.ResponseWriter, r *http.Request) http.ResponseWriter {
	if s.limits == nil || r.Method != http.MethodGet {
		return w
	}
	return &mediaWriter{ResponseWriter: w, ctx: r.Context(), bucket: &s.limits.down}
}

// Only file routes opt in. Keep small icons and short sounds out of the queue.
const smallMedia = 8 << 10

type mediaLimits struct{ up, down bucket }

func newMediaLimits(kbps int) *mediaLimits {
	if kbps <= 0 {
		return nil
	}
	return &mediaLimits{newBucket(kbps), newBucket(kbps)}
}

type bucket struct {
	rate   float64
	burst  int
	tokens float64
	last   time.Time
	turn   chan struct{}
}

func newBucket(kbps int) bucket {
	rate := float64(kbps) * 125
	// At most 50 ms of credit, capped at one small write.
	burst := int(min(rate/20, 8192))
	return bucket{rate, burst, float64(burst), time.Now(), make(chan struct{}, 1)}
}

// Only the first waiter runs a timer. Rejoin the queue for each chunk so
// one large transfer cannot starve others. Never hold a turn during I/O.
func (b *bucket) take(ctx context.Context, n int) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case b.turn <- struct{}{}:
	}
	defer func() { <-b.turn }()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		now := time.Now()
		b.tokens = min(float64(b.burst), b.tokens+now.Sub(b.last).Seconds()*b.rate)
		b.last = now
		need := float64(n) - b.tokens
		if need <= 0 {
			b.tokens -= float64(n)
			return nil
		}
		timer := time.NewTimer(time.Duration(need/b.rate*float64(time.Second)) + time.Nanosecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

type mediaBody struct {
	io.ReadCloser
	ctx     context.Context
	control *http.ResponseController
	bucket  *bucket
}

func (b *mediaBody) Read(p []byte) (int, error) {
	if err := b.ctx.Err(); err != nil {
		return 0, err
	}
	// A full image at 1 Mbps takes longer than the server's 15 s read
	// timeout. Keep the same idle bound for each read on this upload only.
	_ = b.control.SetReadDeadline(time.Now().Add(15 * time.Second))
	n, err := b.ReadCloser.Read(p[:min(len(p), b.bucket.burst)])
	if n > 0 {
		if e := b.bucket.take(b.ctx, n); e != nil {
			return 0, e
		}
	}
	return n, err
}

type mediaWriter struct {
	http.ResponseWriter
	ctx    context.Context
	bucket *bucket
	sent   int
}

func (w *mediaWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *mediaWriter) Write(p []byte) (int, error) {
	w.sent += len(p)
	if w.sent <= smallMedia {
		return w.ResponseWriter.Write(p)
	}
	off := 0
	for off < len(p) {
		size := min(len(p)-off, w.bucket.burst)
		if err := w.bucket.take(w.ctx, size); err != nil {
			return off, err
		}
		n, err := w.ResponseWriter.Write(p[off : off+size])
		off += n
		if err != nil {
			return off, err
		}
		if n != size {
			return off, io.ErrShortWrite
		}
	}
	return off, nil
}
