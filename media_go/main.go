package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"
	_ "modernc.org/sqlite"
)

type tgFilePathEntry struct {
	filePath  string
	expiresAt time.Time
}

type MediaServer struct {
	botToken      string
	signKey       string
	db            *sql.DB
	coversDir     string
	thumbsDir     string
	waveformsDir  string
	audioCache    *DiskLRUCache
	httpClient    *http.Client
	pythonProxy   *httputil.ReverseProxy

	tgPathMu       sync.RWMutex
	tgPathCache    map[string]tgFilePathEntry
	tgPathFlight   singleflight.Group
	audioFlight    singleflight.Group
	waveformFlight singleflight.Group
	waveformSem    chan struct{}
	thumbFlight    singleflight.Group
	thumbSem       chan struct{}

	cacheHits     atomic.Int64
	cacheMisses   atomic.Int64
	coverHits     atomic.Int64
	coverMisses   atomic.Int64
	activeStreams atomic.Int64
}

func NewMediaServer(botToken, dataDir, pythonUpstream string, maxCacheMB int64) (*MediaServer, error) {
	dbPath := filepath.Join(dataDir, "tracks_cache.db")
	dsn := fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(5000)", dbPath)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(2)

	audioCache, err := NewDiskLRUCache(filepath.Join(dataDir, "audio_cache"), maxCacheMB)
	if err != nil {
		return nil, fmt.Errorf("init audio cache: %w", err)
	}

	waveformsDir := filepath.Join(dataDir, "waveforms")
	if err := os.MkdirAll(waveformsDir, 0o755); err != nil {
		return nil, fmt.Errorf("init waveforms dir: %w", err)
	}

	thumbsDir := filepath.Join(dataDir, "covers_cache", "thumbs")
	if err := os.MkdirAll(thumbsDir, 0o755); err != nil {
		return nil, fmt.Errorf("init thumbs dir: %w", err)
	}

	upstreamURL, err := url.Parse(pythonUpstream)
	if err != nil {
		return nil, fmt.Errorf("parse python upstream: %w", err)
	}
	proxy := httputil.NewSingleHostReverseProxy(upstreamURL)

	transport := &http.Transport{
		MaxIdleConns:        64,
		MaxIdleConnsPerHost: 32,
		IdleConnTimeout:     60 * time.Second,
	}

	return &MediaServer{
		botToken:     botToken,
		signKey:      DeriveMediaSignKey(botToken),
		db:           db,
		coversDir:    filepath.Join(dataDir, "covers_cache"),
		thumbsDir:    thumbsDir,
		waveformsDir: waveformsDir,
		audioCache:   audioCache,
		httpClient:   &http.Client{Transport: transport, Timeout: 60 * time.Second},
		pythonProxy:  proxy,
		tgPathCache:  make(map[string]tgFilePathEntry, 256),
		waveformSem:  make(chan struct{}, 1),
		thumbSem:     make(chan struct{}, 2),
	}, nil
}

func (s *MediaServer) resolveFileID(ctx context.Context, r *http.Request) (string, bool) {
	q := r.URL.Query()
	itemID := q.Get("id")
	if !VerifyMediaToken(s.signKey, itemID, q.Get("exp"), q.Get("sig"), nowUnix()) {
		return "", false
	}
	rowid, err := strconv.ParseInt(itemID, 10, 64)
	if err != nil || rowid <= 0 {
		return "", false
	}

	var dbFileID string
	err = s.db.QueryRowContext(ctx, "SELECT file_id FROM playlist WHERE rowid = ?", rowid).Scan(&dbFileID)
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			log.Printf("resolveFileID sqlite error (rowid=%d): %v", rowid, err)
		}
		return "", false
	}
	if dbFileID == "" {
		return "", false
	}
	return dbFileID, true
}

func (s *MediaServer) getTelegramFilePath(ctx context.Context, fileID string, forceRefresh bool) (string, error) {
	if !forceRefresh {
		s.tgPathMu.RLock()
		entry, ok := s.tgPathCache[fileID]
		s.tgPathMu.RUnlock()
		if ok && time.Now().Before(entry.expiresAt) {
			return entry.filePath, nil
		}
	}

	flightKey := fileID
	if forceRefresh {
		flightKey = fileID + ":refresh"
	}

	ch := s.tgPathFlight.DoChan(flightKey, func() (any, error) {
		workCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		apiURL := fmt.Sprintf("https://api.telegram.org/bot%s/getFile?file_id=%s",
			s.botToken, url.QueryEscape(fileID))
		req, err := http.NewRequestWithContext(workCtx, http.MethodGet, apiURL, nil)
		if err != nil {
			return "", err
		}
		resp, err := s.httpClient.Do(req)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()

		var parsed struct {
			OK     bool `json:"ok"`
			Result struct {
				FilePath string `json:"file_path"`
			} `json:"result"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
			return "", err
		}
		if !parsed.OK || parsed.Result.FilePath == "" {
			return "", fmt.Errorf("telegram getFile failed (status %d)", resp.StatusCode)
		}

		s.tgPathMu.Lock()
		if len(s.tgPathCache) >= 1000 {
			clear(s.tgPathCache)
		}
		s.tgPathCache[fileID] = tgFilePathEntry{
			filePath:  parsed.Result.FilePath,
			expiresAt: time.Now().Add(30 * time.Minute),
		}
		s.tgPathMu.Unlock()
		return parsed.Result.FilePath, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return "", res.Err
		}
		return res.Val.(string), nil
	}
}

func (s *MediaServer) ensureAudioCached(ctx context.Context, fileID string) (string, error) {
	if p, ok := s.audioCache.Get(fileID); ok {
		s.cacheHits.Add(1)
		return p, nil
	}

	s.cacheMisses.Add(1)
	ch := s.audioFlight.DoChan(fileID, func() (any, error) {
		// Double-check cache in case another goroutine just finished
		if p, ok := s.audioCache.Get(fileID); ok {
			return p, nil
		}

		// Use detached timeout context so a single client aborting doesn't cancel a shared download
		dlCtx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()

		filePath, err := s.getTelegramFilePath(dlCtx, fileID, false)
		if err != nil {
			return "", err
		}

		tgURL := fmt.Sprintf("https://api.telegram.org/file/bot%s/%s", s.botToken, filePath)
		req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, tgURL, nil)
		if err != nil {
			return "", err
		}
		resp, err := s.httpClient.Do(req)
		if err != nil {
			return "", err
		}
		if resp.StatusCode == http.StatusNotFound {
			resp.Body.Close()
			filePath, err = s.getTelegramFilePath(dlCtx, fileID, true)
			if err != nil {
				return "", err
			}
			tgURL = fmt.Sprintf("https://api.telegram.org/file/bot%s/%s", s.botToken, filePath)
			req, err = http.NewRequestWithContext(dlCtx, http.MethodGet, tgURL, nil)
			if err != nil {
				return "", err
			}
			resp, err = s.httpClient.Do(req)
			if err != nil {
				return "", err
			}
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			return "", fmt.Errorf("telegram cdn status %d", resp.StatusCode)
		}

		cachedPath, _, err := s.audioCache.PutFromReader(fileID, io.LimitReader(resp.Body, 50*1024*1024))
		if err != nil {
			return "", err
		}
		go s.warmTrackAnalysis(fileID)
		return cachedPath, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return "", res.Err
		}
		return res.Val.(string), nil
	}
}

func (s *MediaServer) handleStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	fileID, ok := s.resolveFileID(r.Context(), r)
	if !ok {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	s.activeStreams.Add(1)
	defer s.activeStreams.Add(-1)

	cachedPath, err := s.ensureAudioCached(r.Context(), fileID)
	if err != nil {
		log.Printf("audio cache fallback to python (%s): %v", MD5Hex(fileID)[:8], err)
		s.pythonProxy.ServeHTTP(w, r)
		return
	}

	f, err := os.Open(cachedPath)
	if err != nil {
		s.pythonProxy.ServeHTTP(w, r)
		return
	}
	defer f.Close()

	w.Header().Set("Content-Type", "audio/mpeg")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "private, max-age=1800")
	w.Header().Set("X-Media-Cache", "go-lru")
	// Передаём zero time.Time{}, чтобы не отдавать Last-Modified:
	// WebKitGTK/GStreamer на ПК шлёт If-Range по Last-Modified, который меняется при LRU Chtimes,
	// из-за чего Range-запрос сбрасывается в полную перекачку 200 OK с 0-го байта.
	http.ServeContent(w, r, "track.mp3", time.Time{}, f)
}

func (s *MediaServer) handleCover(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	fileID, ok := s.resolveFileID(r.Context(), r)
	if !ok {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	coverPath := filepath.Join(s.coversDir, MD5Hex(fileID)+".jpg")
	if info, err := os.Stat(coverPath); err == nil && !info.IsDir() && info.Size() > 0 {
		s.coverHits.Add(1)
		if thumbSize := parseAllowedThumbSize(r.URL.Query().Get("w")); thumbSize > 0 {
			if thumbPath, ct, ok := s.getOrCreateCoverThumb(r.Context(), fileID, coverPath, thumbSize, clientAcceptsWebP(r)); ok {
				w.Header().Set("Content-Type", ct)
				w.Header().Set("Vary", "Accept")
				w.Header().Set("Cache-Control", "public, max-age=86400, immutable")
				w.Header().Set("X-Media-Cache", "go-cover-thumb")
				http.ServeFile(w, r, thumbPath)
				return
			}
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Cache-Control", "public, max-age=21600, immutable")
		w.Header().Set("X-Media-Cache", "go-cover")
		http.ServeFile(w, r, coverPath)
		return
	}

	// Cache miss (<1%): proxy once to Python so Pillow extracts and saves the ID3 cover
	s.coverMisses.Add(1)
	s.pythonProxy.ServeHTTP(w, r)
}

func (s *MediaServer) handleWaveform(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	fileID, ok := s.resolveFileID(r.Context(), r)
	if !ok {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	data, err := s.getOrComputeWaveform(r.Context(), fileID)
	if err != nil {
		log.Printf("waveform generation failed (%s): %v", MD5Hex(fileID)[:8], err)
		http.Error(w, "Waveform unavailable", http.StatusServiceUnavailable)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "public, max-age=86400, immutable")
	w.Header().Set("X-Media-Cache", "go-waveform")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func (s *MediaServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	files, bytes, maxBytes := s.audioCache.Stats()
	resp := map[string]any{
		"status":         "ok",
		"service":        "media_go",
		"cache_hits":     s.cacheHits.Load(),
		"cache_misses":   s.cacheMisses.Load(),
		"cache_files":    files,
		"cache_mb":       float64(bytes) / (1024 * 1024),
		"cache_max_mb":   maxBytes / (1024 * 1024),
		"cover_hits":     s.coverHits.Load(),
		"cover_misses":   s.coverMisses.Load(),
		"active_streams": s.activeStreams.Load(),
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func getEnv(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	botToken := getEnv("BOT_TOKEN", "")
	dataDir := getEnv("DATA_DIR", "/app/data")
	pythonUpstream := getEnv("PYTHON_UPSTREAM", "http://127.0.0.1:8080")
	listenAddr := getEnv("MEDIA_LISTEN_ADDR", "127.0.0.1:4100")

	maxCacheMB := int64(2048)
	if raw := getEnv("MEDIA_CACHE_MAX_MB", ""); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed >= 64 {
			maxCacheMB = parsed
		}
	}

	srv, err := NewMediaServer(botToken, dataDir, pythonUpstream, maxCacheMB)
	if err != nil {
		log.Fatalf("failed to initialize media_go: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/stream", srv.handleStream)
	mux.HandleFunc("/api/cover", srv.handleCover)
	mux.HandleFunc("/api/waveform", srv.handleWaveform)
	mux.HandleFunc("/health", srv.handleHealth)

	httpServer := &http.Server{
		Addr:              listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("media_go listening on %s (data=%s, cache_max=%dMB, python=%s)",
		listenAddr, dataDir, maxCacheMB, pythonUpstream)
	if err := httpServer.ListenAndServe(); err != nil {
		log.Fatalf("server stopped: %v", err)
	}
}
