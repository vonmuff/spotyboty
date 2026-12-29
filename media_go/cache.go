package main

import (
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DiskLRUCache stores audio files on disk up to maxBytes, evicting least-recently-used files.
type DiskLRUCache struct {
	dir        string
	maxBytes   int64
	mu         sync.Mutex
	totalBytes int64
	fileCount  int
	lastTouch  map[string]int64
	evicting   atomic.Bool
}

type cacheEntry struct {
	path    string
	size    int64
	modTime time.Time
}

func NewDiskLRUCache(dir string, maxMB int64) (*DiskLRUCache, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	c := &DiskLRUCache{
		dir:       dir,
		maxBytes:  maxMB * 1024 * 1024,
		lastTouch: make(map[string]int64),
	}
	c.scanInitial()
	return c, nil
}

func (c *DiskLRUCache) scanInitial() {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	var total int64
	var count int
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		full := filepath.Join(c.dir, name)
		// Clean up interrupted temp downloads from previous crashes
		if strings.Contains(name, ".tmp") {
			_ = os.Remove(full)
			continue
		}
		if !strings.HasSuffix(name, ".mp3") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		total += info.Size()
		count++
	}
	c.mu.Lock()
	c.totalBytes = total
	c.fileCount = count
	c.mu.Unlock()
	if total > c.maxBytes && c.maxBytes > 0 {
		c.triggerEvict()
	}
}

func (c *DiskLRUCache) triggerEvict() {
	if c.evicting.CompareAndSwap(false, true) {
		go func() {
			defer c.evicting.Store(false)
			c.EvictIfNeeded()
		}()
	}
}

func (c *DiskLRUCache) PathFor(fileID string) string {
	return filepath.Join(c.dir, MD5Hex(fileID)+".mp3")
}

// Get returns the cached file path if present and refreshes its LRU timestamp (throttled to 60s).
func (c *DiskLRUCache) Get(fileID string) (string, bool) {
	p := c.PathFor(fileID)
	info, err := os.Stat(p)
	if err != nil || info.IsDir() || info.Size() == 0 {
		return "", false
	}
	now := time.Now()
	nowSec := now.Unix()
	c.mu.Lock()
	prev := c.lastTouch[p]
	shouldTouch := nowSec-prev >= 60
	if shouldTouch {
		c.lastTouch[p] = nowSec
	}
	c.mu.Unlock()
	if shouldTouch {
		_ = os.Chtimes(p, now, now)
	}
	return p, true
}

// PutFromReader atomically writes r into the cache for fileID and triggers LRU eviction if needed.
func (c *DiskLRUCache) PutFromReader(fileID string, r io.Reader) (string, int64, error) {
	return c.PutFromReaderLimit(fileID, r, 0)
}

// PutFromReaderLimit atomically writes r into the cache, rejecting streams larger than maxFileBytes (>0).
func (c *DiskLRUCache) PutFromReaderLimit(fileID string, r io.Reader, maxFileBytes int64) (string, int64, error) {
	finalPath := c.PathFor(fileID)
	tmpFile, err := os.CreateTemp(c.dir, MD5Hex(fileID)+"-*.tmp")
	if err != nil {
		return "", 0, err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	reader := r
	if maxFileBytes > 0 {
		reader = io.LimitReader(r, maxFileBytes+1)
	}
	buf := make([]byte, 32*1024)
	n, err := io.CopyBuffer(tmpFile, reader, buf)
	if err != nil {
		return "", 0, err
	}
	if n == 0 {
		return "", 0, fmt.Errorf("empty audio body")
	}
	if maxFileBytes > 0 && n > maxFileBytes {
		return "", 0, fmt.Errorf("audio exceeds max size (%d bytes)", maxFileBytes)
	}
	if err := tmpFile.Close(); err != nil {
		return "", 0, err
	}

	now := time.Now()
	_ = os.Chtimes(tmpPath, now, now)

	// Perform stat + rename + accounting atomically under c.mu so EvictIfNeeded cannot double-count
	c.mu.Lock()
	var oldSize int64
	if st, statErr := os.Stat(finalPath); statErr == nil && !st.IsDir() {
		oldSize = st.Size()
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		c.mu.Unlock()
		return "", 0, err
	}
	cleanup = false

	if oldSize == 0 {
		c.fileCount++
	}
	c.totalBytes += n - oldSize
	c.lastTouch[finalPath] = now.Unix()
	needEvict := c.maxBytes > 0 && c.totalBytes > c.maxBytes
	c.mu.Unlock()

	if needEvict {
		c.triggerEvict()
	}
	return finalPath, n, nil
}

// EvictIfNeeded trims the cache down to 90% of maxBytes by deleting oldest-mtime files.
func (c *DiskLRUCache) EvictIfNeeded() {
	if c.maxBytes <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	var list []cacheEntry
	var total int64
	present := make(map[string]struct{}, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".mp3") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		full := filepath.Join(c.dir, e.Name())
		present[full] = struct{}{}
		list = append(list, cacheEntry{
			path:    full,
			size:    info.Size(),
			modTime: info.ModTime(),
		})
		total += info.Size()
	}
	for k := range c.lastTouch {
		if _, ok := present[k]; !ok {
			delete(c.lastTouch, k)
		}
	}

	c.totalBytes = total
	c.fileCount = len(list)
	if total <= c.maxBytes {
		return
	}

	// Sort oldest first
	sort.Slice(list, func(i, j int) bool {
		return list[i].modTime.Before(list[j].modTime)
	})

	target := int64(float64(c.maxBytes) * 0.90)
	evicted := 0
	for _, item := range list {
		if total <= target {
			break
		}
		if err := os.Remove(item.path); err == nil {
			total -= item.size
			delete(c.lastTouch, item.path)
			evicted++
		}
	}
	c.totalBytes = total
	c.fileCount = len(list) - evicted
	if evicted > 0 {
		log.Printf("audio_cache LRU evicted %d files (now %.1f MB / %.1f MB)",
			evicted, float64(c.totalBytes)/(1024*1024), float64(c.maxBytes)/(1024*1024))
	}
}

func (c *DiskLRUCache) Stats() (files int, bytes int64, maxBytes int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.fileCount, c.totalBytes, c.maxBytes
}
