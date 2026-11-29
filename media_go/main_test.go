package main

import (
	"bytes"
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
