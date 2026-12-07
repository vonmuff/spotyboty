package main

import (
	"bytes"
	"encoding/binary"
	"os"
	"testing"
	"time"
)

func TestMediaTokenSigningMatchesPythonSpec(t *testing.T) {
	key := DeriveMediaSignKey("123456:ABC-TEST")
	if len(key) != 64 {
		t.Fatalf("expected 64-char hex key, got %d", len(key))
	}

	now := int64(1700000000)
	exp := now + 3600
	sig := SignMediaToken(key, "42", exp)
	if len(sig) != 32 {
		t.Fatalf("expected 32-char sig, got %d", len(sig))
	}

	if !VerifyMediaToken(key, "42", "1700003600", sig, now) {
		t.Fatal("expected valid token to verify")
	}
	if VerifyMediaToken(key, "43", "1700003600", sig, now) {
		t.Fatal("expected different itemID to fail")
	}
	if VerifyMediaToken(key, "42", "1699999999", SignMediaToken(key, "42", 1699999999), now) {
		t.Fatal("expected expired token to fail")
	}
}

func TestDiskLRUCachePutGetEvict(t *testing.T) {
	dir := t.TempDir()
	// 1 MB cache limit for test
	cache, err := NewDiskLRUCache(dir, 1)
	if err != nil {
		t.Fatalf("NewDiskLRUCache: %v", err)
	}

	chunk := bytes.Repeat([]byte("A"), 450*1024) // 450 KB each

	p1, _, err := cache.PutFromReader("fid_1", bytes.NewReader(chunk))
	if err != nil {
		t.Fatalf("put fid_1: %v", err)
	}
	// Make fid_1 strictly older
	oldTime := time.Now().Add(-10 * time.Minute)
	_ = os.Chtimes(p1, oldTime, oldTime)

	if _, _, err := cache.PutFromReader("fid_2", bytes.NewReader(chunk)); err != nil {
		t.Fatalf("put fid_2: %v", err)
	}
	if _, _, err := cache.PutFromReader("fid_3", bytes.NewReader(chunk)); err != nil {
		t.Fatalf("put fid_3: %v", err)
	}

	// Run eviction synchronously to assert deterministically
	cache.EvictIfNeeded()

	if _, ok := cache.Get("fid_1"); ok {
		t.Fatal("expected oldest entry fid_1 to be evicted")
	}
	if _, ok := cache.Get("fid_3"); !ok {
		t.Fatal("expected newest entry fid_3 to remain cached")
	}
}

func TestComputeWaveformFromPCM(t *testing.T) {
	// Synthesize 3 sections: quiet (amp 1000), loud (amp 24000), medium (amp 8000)
	var pcm bytes.Buffer
	writeSection := func(samples int, amp int16) {
		for i := 0; i < samples; i++ {
			v := amp
			if i%2 == 1 {
				v = -amp
			}
			_ = binary.Write(&pcm, binary.LittleEndian, v)
		}
	}
	writeSection(4096, 1000)
	writeSection(4096, 24000)
	writeSection(4096, 8000)

	peaks, err := computeWaveformFromPCM(&pcm, WaveformBars)
	if err != nil {
		t.Fatalf("computeWaveformFromPCM: %v", err)
	}
	if len(peaks) != WaveformBars {
		t.Fatalf("expected %d bars, got %d", WaveformBars, len(peaks))
	}
	for i, p := range peaks {
		if p < 8 || p > 100 {
			t.Fatalf("bar %d out of range [8..100]: %d", i, p)
		}
	}
	// Loud middle section should clearly exceed quiet intro
	if peaks[WaveformBars/2] <= peaks[4] {
		t.Fatalf("expected loud middle (%d) > quiet intro (%d)", peaks[WaveformBars/2], peaks[4])
	}
}

func TestParseIntegratedLUFS(t *testing.T) {
	sample := "Summary:\n  Integrated loudness:\n    I:         -9.4 LUFS\n    Threshold: -19.8 LUFS\n"
	val := parseIntegratedLUFS(sample)
	if val == nil || *val != -9.4 {
		t.Fatalf("expected -9.4, got %v", val)
	}
	if parseIntegratedLUFS("no loudness here") != nil {
		t.Fatal("expected nil for unmatched stderr")
	}
}
