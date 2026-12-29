package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
)

var thumbTmpSeq atomic.Uint64

func parseAllowedThumbSize(raw string) int {
	switch strings.TrimSpace(raw) {
	case "128":
		return 128
	case "256":
		return 256
	default:
		return 0
	}
}

func clientAcceptsWebP(r *http.Request) bool {
	return strings.Contains(strings.ToLower(r.Header.Get("Accept")), "image/webp")
}

func generateCoverThumb(ctx context.Context, srcPath, dstPath string, size int, asWebP bool) error {
	runCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	vf := fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d", size, size, size, size)
	ext := ".jpg"
	if asWebP {
		ext = ".webp"
	}
	tmpPath := fmt.Sprintf("%s.tmp.%d%s", dstPath, thumbTmpSeq.Add(1), ext)
	defer os.Remove(tmpPath)

	var args []string
	if asWebP {
		args = []string{
			"-hide_banner", "-loglevel", "error", "-y",
			"-i", srcPath,
			"-vf", vf,
			"-frames:v", "1",
			"-c:v", "libwebp",
			"-quality", "78",
			tmpPath,
		}
	} else {
		args = []string{
			"-hide_banner", "-loglevel", "error", "-y",
			"-i", srcPath,
			"-vf", vf,
			"-frames:v", "1",
			"-q:v", "5",
			tmpPath,
		}
	}

	cmd := exec.CommandContext(runCtx, "ffmpeg", args...)
	if err := cmd.Run(); err != nil {
		return err
	}
	info, err := os.Stat(tmpPath)
	if err != nil || info.Size() == 0 {
		return fmt.Errorf("empty thumbnail output")
	}
	return os.Rename(tmpPath, dstPath)
}

// getOrCreateCoverThumb returns (filePath, contentType, ok).
func (s *MediaServer) getOrCreateCoverThumb(ctx context.Context, fileID, origPath string, size int, wantWebP bool) (string, string, bool) {
	hash := MD5Hex(fileID)
	ext := "jpg"
	ct := "image/jpeg"
	if wantWebP {
		ext = "webp"
		ct = "image/webp"
	}
	dstPath := filepath.Join(s.thumbsDir, fmt.Sprintf("%s_%d.%s", hash, size, ext))
	if info, err := os.Stat(dstPath); err == nil && !info.IsDir() && info.Size() > 0 {
		return dstPath, ct, true
	}

	flightKey := fmt.Sprintf("%s:%d:%s", hash, size, ext)
	ch := s.thumbFlight.DoChan(flightKey, func() (any, error) {
		if info, err := os.Stat(dstPath); err == nil && !info.IsDir() && info.Size() > 0 {
			return [2]string{dstPath, ct}, nil
		}

		workCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		select {
		case s.thumbSem <- struct{}{}:
			defer func() { <-s.thumbSem }()
		case <-workCtx.Done():
			return nil, workCtx.Err()
		}

		if err := generateCoverThumb(workCtx, origPath, dstPath, size, wantWebP); err == nil {
			return [2]string{dstPath, ct}, nil
		}

		// Fallback to JPEG thumbnail if libwebp is unavailable
		if wantWebP {
			jpgPath := filepath.Join(s.thumbsDir, fmt.Sprintf("%s_%d.jpg", hash, size))
			if err := generateCoverThumb(workCtx, origPath, jpgPath, size, false); err == nil {
				return [2]string{jpgPath, "image/jpeg"}, nil
			}
		}
		return nil, fmt.Errorf("thumbnail generation failed")
	})
	select {
	case <-ctx.Done():
		return "", "", false
	case res := <-ch:
		if res.Err != nil {
			return "", "", false
		}
		pair := res.Val.([2]string)
		return pair[0], pair[1], true
	}
}
