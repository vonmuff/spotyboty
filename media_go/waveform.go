package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
)

const WaveformBars = 96

type WaveformResponse struct {
	Peaks        []int    `json:"peaks"`
	LoudnessLUFS *float64 `json:"loudness_lufs,omitempty"`
}

var (
	reSummaryLUFS = regexp.MustCompile(`Integrated loudness:\s*[\r\n]+\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS`)
	reInlineLUFS  = regexp.MustCompile(`\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS`)
)

func parseIntegratedLUFS(stderr string) *float64 {
	matches := reSummaryLUFS.FindAllStringSubmatch(stderr, -1)
	if len(matches) == 0 {
		matches = reInlineLUFS.FindAllStringSubmatch(stderr, -1)
	}
	if len(matches) == 0 {
		return nil
	}
	val, err := strconv.ParseFloat(matches[len(matches)-1][1], 64)
	if err != nil || val < -50.0 || val > 0.0 {
		return nil
	}
	rounded := math.Round(val*100) / 100
	return &rounded
}

// computeWaveformFromPCM streams s16le mono PCM and downsamples RMS energy into `bars` values in [8..100].
func computeWaveformFromPCM(r io.Reader, bars int) ([]int, error) {
	if bars <= 0 {
		bars = WaveformBars
	}

	// Accumulate RMS per 256-sample frame (~64ms at 4kHz) so RAM stays ~25KB per track.
	const frameSamples = 256
	buf := make([]byte, 32*1024)
	var frames []float64
	var sumSq float64
	var count int
	var leftover byte
	hasLeftover := false

	for {
		n, err := r.Read(buf)
		if n > 0 {
			i := 0
			if hasLeftover {
				sample := int16(binary.LittleEndian.Uint16([]byte{leftover, buf[0]}))
				v := float64(sample) / 32768.0
				sumSq += v * v
				count++
				if count == frameSamples {
					frames = append(frames, math.Sqrt(sumSq/float64(count)))
					sumSq = 0
					count = 0
				}
				i = 1
				hasLeftover = false
			}
			for ; i+1 < n; i += 2 {
				sample := int16(binary.LittleEndian.Uint16(buf[i : i+2]))
				v := float64(sample) / 32768.0
				sumSq += v * v
				count++
				if count == frameSamples {
					frames = append(frames, math.Sqrt(sumSq/float64(count)))
					sumSq = 0
					count = 0
				}
			}
			if i < n {
				leftover = buf[i]
				hasLeftover = true
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	if count > 0 {
		frames = append(frames, math.Sqrt(sumSq/float64(count)))
	}
	if len(frames) == 0 {
		return nil, fmt.Errorf("empty audio stream")
	}

	raw := make([]float64, bars)
	maxVal := 0.0
	for b := 0; b < bars; b++ {
		start := (b * len(frames)) / bars
		end := ((b + 1) * len(frames)) / bars
		if end <= start {
			end = start + 1
		}
		if end > len(frames) {
			end = len(frames)
		}
		var bucketSum float64
		var bucketMax float64
		for j := start; j < end; j++ {
			bucketSum += frames[j]
			if frames[j] > bucketMax {
				bucketMax = frames[j]
			}
		}
		avg := bucketSum / float64(end-start)
		// Blend RMS average and local peak for a punchy SoundCloud-style silhouette
		val := avg*0.65 + bucketMax*0.35
		raw[b] = val
		if val > maxVal {
			maxVal = val
		}
	}

	peaks := make([]int, bars)
	if maxVal <= 1e-6 {
		for i := range peaks {
			peaks[i] = 12
		}
		return peaks, nil
	}

	for i, v := range raw {
		norm := v / maxVal
		if norm < 0 {
			norm = 0
		}
		if norm > 1 {
			norm = 1
		}
		// Linear amplitude mapping (no upward compression so loud rock/pop tracks keep dynamic contrast)
		pct := int(math.Round(8.0 + norm*92.0))
		if pct < 8 {
			pct = 8
		}
		if pct > 100 {
			pct = 100
		}
		peaks[i] = pct
	}
	return peaks, nil
}

// tailBuffer keeps only the last maxBytes written so long ffmpeg ebur128 logs stay bounded in RAM.
type tailBuffer struct {
	max int
	buf []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if n >= t.max {
		t.buf = append(t.buf[:0], p[n-t.max:]...)
		return n, nil
	}
	if len(t.buf)+n > t.max {
		drop := len(t.buf) + n - t.max
		copy(t.buf, t.buf[drop:])
		t.buf = t.buf[:len(t.buf)-drop]
	}
	t.buf = append(t.buf, p...)
	return n, nil
}

func (t *tailBuffer) String() string {
	return string(t.buf)
}

// extractAudioAnalysis runs a single ffmpeg pass that measures EBU R128 LUFS at native sample rate
// on stderr while streaming 4 kHz mono s16le PCM to stdout for 64-bar waveform extraction.
func extractAudioAnalysis(ctx context.Context, audioPath string, bars int) ([]int, *float64, error) {
	runCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()

	cmd := exec.CommandContext(
		runCtx,
		"ffmpeg",
		"-hide_banner",
		"-nostats",
		"-i", audioPath,
		"-vn",
		"-af", "ebur128,aformat=channel_layouts=mono,aresample=4000",
		"-f", "s16le",
		"-",
	)
	stderrBuf := &tailBuffer{max: 16 * 1024}
	cmd.Stderr = stderrBuf

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, nil, err
	}

	peaks, readErr := computeWaveformFromPCM(stdout, bars)
	if readErr != nil {
		cancel()
		_ = stdout.Close()
		_ = cmd.Wait()
		return nil, nil, readErr
	}
	if waitErr := cmd.Wait(); waitErr != nil {
		return nil, nil, waitErr
	}
	lufs := parseIntegratedLUFS(stderrBuf.String())
	return peaks, lufs, nil
}

func (s *MediaServer) waveformCachePath(fileID string) string {
	return filepath.Join(s.waveformsDir, MD5Hex(fileID)+".json")
}

// warmTrackAnalysis computes waveform + LUFS in a background goroutine right after audio is cached.
func (s *MediaServer) warmTrackAnalysis(fileID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	_, _ = s.getOrComputeWaveform(ctx, fileID)
}

func isValidWaveformCache(data []byte) bool {
	if len(data) <= 2 {
		return false
	}
	var cached WaveformResponse
	if err := json.Unmarshal(data, &cached); err != nil {
		return false
	}
	return len(cached.Peaks) == WaveformBars
}

func (s *MediaServer) getOrComputeWaveform(ctx context.Context, fileID string) ([]byte, error) {
	cachePath := s.waveformCachePath(fileID)
	if data, err := os.ReadFile(cachePath); err == nil && isValidWaveformCache(data) {
		return data, nil
	}

	ch := s.waveformFlight.DoChan(fileID, func() (any, error) {
		if data, err := os.ReadFile(cachePath); err == nil && isValidWaveformCache(data) {
			return data, nil
		}

		workCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		audioPath, err := s.ensureAudioCached(workCtx, fileID)
		if err != nil {
			return nil, err
		}

		select {
		case s.waveformSem <- struct{}{}:
			defer func() { <-s.waveformSem }()
		case <-workCtx.Done():
			return nil, workCtx.Err()
		}

		peaks, lufs, err := extractAudioAnalysis(workCtx, audioPath, WaveformBars)
		if err != nil {
			return nil, err
		}

		encoded, err := json.Marshal(WaveformResponse{
			Peaks:        peaks,
			LoudnessLUFS: lufs,
		})
		if err != nil {
			return nil, err
		}

		tmpPath := cachePath + ".tmp"
		if err := os.WriteFile(tmpPath, encoded, 0o644); err == nil {
			if err := os.Rename(tmpPath, cachePath); err != nil {
				_ = os.Remove(tmpPath)
			}
		}
		return encoded, nil
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return nil, res.Err
		}
		return res.Val.([]byte), nil
	}
}
