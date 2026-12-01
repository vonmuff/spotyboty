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
	"time"
)

const WaveformBars = 64

type WaveformResponse struct {
	Peaks []int `json:"peaks"`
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
		// Light perceptual compression so quiet sections stay readable while drops still stand out
		shaped := math.Pow(norm, 0.72)
		pct := int(math.Round(8.0 + shaped*92.0))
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

func extractWaveformFromFile(ctx context.Context, audioPath string, bars int) ([]int, error) {
	runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(
		runCtx,
		"ffmpeg",
		"-hide_banner",
		"-loglevel", "error",
		"-i", audioPath,
		"-vn",
		"-ac", "1",
		"-ar", "4000",
		"-f", "s16le",
		"-",
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}

	peaks, readErr := computeWaveformFromPCM(stdout, bars)
	waitErr := cmd.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if waitErr != nil {
		return nil, waitErr
	}
	return peaks, nil
}

func (s *MediaServer) waveformCachePath(fileID string) string {
	return filepath.Join(s.waveformsDir, MD5Hex(fileID)+".json")
}

func (s *MediaServer) getOrComputeWaveform(ctx context.Context, fileID string) ([]byte, error) {
	cachePath := s.waveformCachePath(fileID)
	if data, err := os.ReadFile(cachePath); err == nil && len(data) > 2 {
		return data, nil
	}

	v, err, _ := s.waveformFlight.Do(fileID, func() (any, error) {
		if data, err := os.ReadFile(cachePath); err == nil && len(data) > 2 {
			return data, nil
		}

		audioPath, err := s.ensureAudioCached(ctx, fileID)
		if err != nil {
			return nil, err
		}

		select {
		case s.waveformSem <- struct{}{}:
			defer func() { <-s.waveformSem }()
		case <-ctx.Done():
			return nil, ctx.Err()
		}

		peaks, err := extractWaveformFromFile(ctx, audioPath, WaveformBars)
		if err != nil {
			return nil, err
		}

		encoded, err := json.Marshal(WaveformResponse{Peaks: peaks})
		if err != nil {
			return nil, err
		}

		tmpPath := cachePath + ".tmp"
		if err := os.WriteFile(tmpPath, encoded, 0o644); err == nil {
			_ = os.Rename(tmpPath, cachePath)
		}
		return encoded, nil
	})
	if err != nil {
		return nil, err
	}
	return v.([]byte), nil
}
