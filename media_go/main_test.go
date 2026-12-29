package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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

func TestResolveFileIDAfterRowidReuse(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "tracks_cache.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	_, err = db.Exec(`CREATE TABLE playlist (user_id INTEGER, file_id TEXT, title TEXT, performer TEXT, UNIQUE(user_id, file_id))`)
	if err != nil {
		t.Fatalf("create table: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO playlist (user_id, file_id, title, performer) VALUES (1, 'fid_old', 'Old', 'Artist')`); err != nil {
		t.Fatalf("insert old: %v", err)
	}

	srv, err := NewMediaServer("123456:TEST", dir, "http://127.0.0.1:8080", 64)
	if err != nil {
		t.Fatalf("NewMediaServer: %v", err)
	}
	defer srv.db.Close()

	// Verify modernc.org/sqlite actually applied busy_timeout=5000 via _pragma
	var busyTimeout int
	if err := srv.db.QueryRow(`PRAGMA busy_timeout`).Scan(&busyTimeout); err != nil {
		t.Fatalf("PRAGMA busy_timeout: %v", err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("expected busy_timeout=5000, got %d", busyTimeout)
	}

	exp := nowUnix() + 3600
	sig := SignMediaToken(srv.signKey, "1", exp)
	reqURL := fmt.Sprintf("/api/stream?id=1&exp=%d&sig=%s", exp, sig)

	req1 := httptest.NewRequest("GET", reqURL, nil)
	fid1, ok := srv.resolveFileID(context.Background(), req1)
	if !ok || fid1 != "fid_old" {
		t.Fatalf("expected fid_old, got %q (ok=%v)", fid1, ok)
	}

	// Simulate deleting the last track and inserting a new one (SQLite reuses rowid=1)
	if _, err := db.Exec(`DELETE FROM playlist WHERE user_id = 1 AND file_id = 'fid_old'`); err != nil {
		t.Fatalf("delete old: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO playlist (user_id, file_id, title, performer) VALUES (1, 'fid_new', 'New', 'Artist')`); err != nil {
		t.Fatalf("insert new: %v", err)
	}

	req2 := httptest.NewRequest("GET", reqURL, nil)
	fid2, ok := srv.resolveFileID(context.Background(), req2)
	if !ok || fid2 != "fid_new" {
		t.Fatalf("expected fid_new after rowid reuse, got %q (ok=%v)", fid2, ok)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestSingleflightFirstClientCancelDoesNotBreakSecond(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "tracks_cache.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	_ = db.Close()

	srv, err := NewMediaServer("123456:TEST", dir, "http://127.0.0.1:8080", 64)
	if err != nil {
		t.Fatalf("NewMediaServer: %v", err)
	}
	defer srv.db.Close()

	started := make(chan struct{})
	release := make(chan struct{})
	srv.httpClient = &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
			body := `{"ok":true,"result":{"file_path":"music/test.mp3"}}`
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(body)),
				Header:     make(http.Header),
			}, nil
		}),
	}

	ctx1, cancel1 := context.WithCancel(context.Background())
	err1Ch := make(chan error, 1)
	go func() {
		_, err := srv.getTelegramFilePath(ctx1, "fid_shared", false)
		err1Ch <- err
	}()

	<-started

	res2Ch := make(chan string, 1)
	err2Ch := make(chan error, 1)
	go func() {
		p, err := srv.getTelegramFilePath(context.Background(), "fid_shared", false)
		res2Ch <- p
		err2Ch <- err
	}()

	// Give client 2 a moment to join the in-flight singleflight group
	time.Sleep(25 * time.Millisecond)

	// Cancel client 1 — it must return context.Canceled immediately without killing the upstream call
	cancel1()
	if err := <-err1Ch; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled for client 1, got %v", err)
	}

	// Release upstream response — client 2 must succeed
	close(release)
	if err := <-err2Ch; err != nil {
		t.Fatalf("expected client 2 to succeed, got %v", err)
	}
	if p := <-res2Ch; p != "music/test.mp3" {
		t.Fatalf("expected music/test.mp3, got %q", p)
	}
}

func TestDiskLRUCacheRejectsOversizedAudio(t *testing.T) {
	dir := t.TempDir()
	cache, err := NewDiskLRUCache(dir, 10)
	if err != nil {
		t.Fatalf("NewDiskLRUCache: %v", err)
	}

	oversized := bytes.Repeat([]byte("X"), 2048)
	if _, _, err := cache.PutFromReaderLimit("fid_big", bytes.NewReader(oversized), 1024); err == nil {
		t.Fatal("expected error for oversized audio stream")
	}
	if _, ok := cache.Get("fid_big"); ok {
		t.Fatal("oversized truncated audio must not be stored in cache")
	}
}

func TestTailBufferBoundsStderrAndPreservesLUFS(t *testing.T) {
	tb := &tailBuffer{max: 128}
	// Write 10 KB of noisy progress lines, then the final ebur128 summary
	for i := 0; i < 200; i++ {
		_, _ = tb.Write([]byte("[Parsed_ebur128_0] t: 10.0  M: -14.0 S: -14.0     I: -14.0 LUFS\n"))
	}
	_, _ = tb.Write([]byte("Summary:\n  Integrated loudness:\n    I:         -11.2 LUFS\n"))

	if len(tb.buf) > 128 {
		t.Fatalf("tailBuffer exceeded max size: %d", len(tb.buf))
	}
	lufs := parseIntegratedLUFS(tb.String())
	if lufs == nil || *lufs != -11.2 {
		t.Fatalf("expected -11.2 LUFS from tailBuffer, got %v", lufs)
	}
}
