package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
)

const testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func buildFrame(version uint16, op uint32, body []byte) []byte {
	out := make([]byte, 16+len(body))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	binary.BigEndian.PutUint16(out[4:6], 16)
	binary.BigEndian.PutUint16(out[6:8], version)
	binary.BigEndian.PutUint32(out[8:12], op)
	binary.BigEndian.PutUint32(out[12:16], 1)
	copy(out[16:], body)
	return out
}

func TestParseFramesZlibAndBrotli(t *testing.T) {
	inner := buildFrame(0, 5, []byte(`{"cmd":"DANMU_MSG"}`))

	var zbuf bytes.Buffer
	zw := zlib.NewWriter(&zbuf)
	_, _ = zw.Write(inner)
	_ = zw.Close()

	frames, err := parseFrames(buildFrame(2, 5, zbuf.Bytes()), 0)
	if err != nil || len(frames) != 1 || string(frames[0].data) != `{"cmd":"DANMU_MSG"}` {
		t.Fatalf("zlib parse failed: err=%v frames=%v", err, frames)
	}

	var bbuf bytes.Buffer
	bw := brotli.NewWriter(&bbuf)
	_, _ = bw.Write(inner)
	_ = bw.Close()

	frames, err = parseFrames(buildFrame(3, 5, bbuf.Bytes()), 0)
	if err != nil || len(frames) != 1 || string(frames[0].data) != `{"cmd":"DANMU_MSG"}` {
		t.Fatalf("brotli parse failed: err=%v frames=%v", err, frames)
	}
}

func TestParseFramesRejectsNestingBomb(t *testing.T) {
	payload := buildFrame(0, 5, []byte(`{"cmd":"TEST"}`))
	for i := 0; i < 5; i++ {
		var zbuf bytes.Buffer
		zw := zlib.NewWriter(&zbuf)
		_, _ = zw.Write(payload)
		_ = zw.Close()
		payload = buildFrame(2, 5, zbuf.Bytes())
	}
	if _, err := parseFrames(payload, 0); err == nil {
		t.Fatal("expected nesting depth error")
	}
}

func TestNormalizeOpenAndRoomDanmaku(t *testing.T) {
	openRaw := []byte(`{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"msg_id":"m1","uid":42,"open_id":"op42","uname":"主播","msg":"点歌 晴天","timestamp":1700000000,"room_id":1001}}`)
	msg, ok := normalizeDanmaku(openRaw, 42)
	if !ok || !msg.Anchor || msg.OpenID != "op42" || msg.Text != "点歌 晴天" {
		t.Fatalf("unexpected open dm: ok=%v msg=%+v", ok, msg)
	}

	roomRaw := []byte(`{"cmd":"DANMU_MSG:4:0:2:2:2:0","info":[[0,1,25,16777215,1700000000123],"点歌 七里香",[99,"观众A",0,0,0,10000,1,""],[],[],[],[],[],[],{"ct":"ct-99"}]}`)
	msg2, ok := normalizeRoomDanmaku(roomRaw, 21452505, 100)
	if !ok || msg2.Anchor || msg2.UID != "99" || msg2.ID != "ct-99" || msg2.Time != 1700000000 || msg2.Room != 21452505 {
		t.Fatalf("unexpected room dm: ok=%v msg=%+v", ok, msg2)
	}
}

func TestWBISignatureMatchesSpec(t *testing.T) {
	mixin := wbiMixinKey("7cd084941338484aae1ad9425b84077c", "4932caff0ff746eab6f01bf08b70ac45")
	if mixin != "ea1db124af3c7062474693fa704f4ff8" {
		t.Fatalf("unexpected mixin key: %s", mixin)
	}
	q := wbiQuery(map[string]string{"foo": "114", "bar": "514", "zab": "1919810"}, mixin, 1702204169)
	if !strings.Contains(q, "w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4") {
		t.Fatalf("unexpected wbi query: %s", q)
	}
}

func TestParseBVInputFromNoisyDanmaku(t *testing.T) {
	cases := []struct {
		input string
		bvid  string
		aid   string
		page  int
		short string
	}{
		{"听一下 BV1GJ411x7h7 很好听", "BV1GJ411x7h7", "", 1, ""},
		{"【BV1GJ411x7h7】 p3 推荐！", "BV1GJ411x7h7", "", 3, ""},
		{"经典老番av170001哈哈哈", "", "170001", 1, ""},
		{"点歌 https://www.bilibili.com/video/BV1GJ411x7h7/?p=2&vd_source=abc 快来听", "BV1GJ411x7h7", "", 2, ""},
		{"【分享视频】 https://b23.tv/AbCd123 快听", "", "", 1, "https://b23.tv/AbCd123"},
	}
	for _, tc := range cases {
		got, ok := parseBVInput(tc.input)
		if !ok {
			t.Fatalf("failed to parse %q", tc.input)
		}
		if got.BVID != tc.bvid || got.AID != tc.aid || got.Page != tc.page || got.ShortURL != tc.short {
			t.Fatalf("input %q: got %+v, want %+v", tc.input, got, tc)
		}
	}
	if _, ok := parseBVInput("favorite song wav123"); ok {
		t.Fatal("should not falsely match English words containing av")
	}
}

func TestAllowedMediaURLWhitelist(t *testing.T) {
	allowed := []string{
		"https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/audio.m4s",
		"https://cn-sh-fx-01-01.bilivideo.cn/audio.m4s",
		"https://xy123x45x67x89xy.mcdn.bilivideo.cn:4483/v1/resource/audio.m4s",
		"https://xy116x196x140x49xy.edge.mountaintoys.cn:8082/v1/resource/audio.m4s",
		"https://i0.hdslb.com/bfs/archive/cover.jpg",
	}
	for _, u := range allowed {
		if err := allowedMediaURL(u); err != nil {
			t.Fatalf("expected %q to be allowed, got: %v", u, err)
		}
	}
	blocked := []string{
		"http://upos-sz-mirrorcos.bilivideo.com/audio.m4s",
		"https://127.0.0.1/secret",
		"https://169.254.169.254/latest/meta-data/",
		"https://evil.example.com/bilivideo.com/a.m4s",
		"https://user:pass@upos-sz-mirrorcos.bilivideo.com/a.m4s",
		"file:///etc/passwd",
	}
	for _, u := range blocked {
		if err := allowedMediaURL(u); err == nil {
			t.Fatalf("expected %q to be blocked", u)
		}
	}
}

func TestResolveBVPrefersDashAndAvoidsFFmpeg(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":     "BV1GJ411x7h7",
					"cid":      101,
					"title":    "Test Song",
					"pic":      "http://i0.hdslb.com/cover.jpg",
					"duration": 180,
					"owner":    map[string]any{"name": "UP主"},
					"pages": []map[string]any{
						{"cid": 101, "page": 1, "duration": 180},
						{"cid": 102, "page": 2, "duration": 210},
					},
				},
			})
		case "/x/player/playurl":
			if r.URL.Query().Get("fnval") == "16" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"dash": map[string]any{
							"audio": []map[string]any{
								{
									"bandwidth": 64000,
									"mimeType":  "audio/mp4",
									"codecs":    "mp4a.40.2",
									"baseUrl":   "https://low.bilivideo.com/low.m4s",
								},
								{
									"bandwidth": 192000,
									"mimeType":  "audio/mp4",
									"codecs":    "mp4a.40.2",
									"baseUrl":   "https://xy116x196x140x49xy.edge.mountaintoys.cn:8082/hi.m4s",
									"backupUrl": []string{"https://upos-sz-mirrorhw.bilivideo.com/hi.m4s", "https://cn-jsnt-ct-01-02.bilivideo.com/hi.m4s"},
								},
							},
						},
					},
				})
				return
			}
			t.Fatalf("unexpected non-dash playurl call: %s", r.URL.RawQuery)
		}
	}))
	defer srv.Close()

	m, err := newManager(filepath.Join(t.TempDir(), "connection.json"))
	if err != nil {
		t.Fatal(err)
	}
	m.biliAPIBase = srv.URL
	m.ffmpegBin = "" // prove DASH works with zero FFmpeg

	info, err := m.resolveBV(context.Background(), "点歌 推荐 BV1GJ411x7h7 p2 太好听了")
	if err != nil {
		t.Fatalf("resolveBV failed: %v", err)
	}
	if !info.IsDash || info.CID != 102 || info.Page != 2 || info.Duration != 210 {
		t.Fatalf("unexpected info: %+v", info)
	}
	if info.AudioUrl != "https://upos-sz-mirrorhw.bilivideo.com/hi.m4s" {
		t.Fatalf("expected official mirror CDN before PCDN, got %q (all=%v)", info.AudioUrl, info.AudioUrls)
	}
	if !strings.HasPrefix(info.Cover, "https://") {
		t.Fatalf("expected https cover, got %q", info.Cover)
	}
}

func TestAuthAndConfigPrivacy(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "connection.json")
	m, err := newManager(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	m.ffmpegBin = ""
	h := m.handler(testToken)

	// Unauthenticated request must fail 403
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/status", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", rec.Code)
	}

	// Save identity and confirm GET /config never exposes it, and safeError masks it
	body := `{"service":"https://src-api.biliaudiobot.com:9443","appId":"1661006726438","identity":"SECRET_ID_12345","room":"21452505","mode":"open"}`
	req := httptest.NewRequest(http.MethodPost, "/config", strings.NewReader(body))
	req.Header.Set("X-Echo-Live-Token", testToken)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("config save failed: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "SECRET_ID_12345") {
		t.Fatal("identity leaked in /config response")
	}
	masked := m.safeError(os.ErrInvalid)
	_ = masked
	if got := m.safeError(http.ErrAbortHandler); got == "" {
		t.Fatal("unexpected empty safeError")
	}
	errWithSecret := m.safeError(&url.Error{Op: "Get", URL: "https://x/?code=SECRET_ID_12345", Err: os.ErrPermission})
	if strings.Contains(errWithSecret, "SECRET_ID_12345") {
		t.Fatalf("secret leaked in safeError: %s", errWithSecret)
	}

	// Missing FFmpeg returns 503 on /media.m4a
	m.allowMediaFn = func(string) error { return nil }
	req = httptest.NewRequest(http.MethodGet, "/media.m4a?url=https://a.bilivideo.com/x.mp4&token="+testToken, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when ffmpeg is missing, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestPruneMediaCacheEvictsOldAndOversize(t *testing.T) {
	dir := t.TempDir()
	oldFile := filepath.Join(dir, "old.m4a")
	f1 := filepath.Join(dir, "a.m4a")
	f2 := filepath.Join(dir, "b.m4a")
	_ = os.WriteFile(oldFile, make([]byte, 100), 0600)
	_ = os.WriteFile(f1, make([]byte, 300), 0600)
	_ = os.WriteFile(f2, make([]byte, 300), 0600)
	now := time.Now()
	_ = os.Chtimes(oldFile, now.Add(-10*24*time.Hour), now.Add(-10*24*time.Hour))
	_ = os.Chtimes(f1, now.Add(-2*time.Hour), now.Add(-2*time.Hour))
	_ = os.Chtimes(f2, now.Add(-1*time.Hour), now.Add(-1*time.Hour))

	if err := pruneMediaCache(dir, 400, 7*24*time.Hour); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(oldFile); !os.IsNotExist(err) {
		t.Fatal("expected expired file to be evicted")
	}
	if _, err := os.Stat(f1); !os.IsNotExist(err) {
		t.Fatal("expected older file to be evicted to fit maxBytes")
	}
	if _, err := os.Stat(f2); err != nil {
		t.Fatal("expected newest file to be retained")
	}
}

func TestMediaProxyRangeStreaming(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Referer") != biliReferer {
			t.Errorf("missing bilibili referer: %q", r.Header.Get("Referer"))
		}
		if r.Header.Get("Range") == "bytes=0-3" {
			w.Header().Set("Content-Range", "bytes 0-3/10")
			w.Header().Set("Content-Type", "audio/mp4")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte("ABCD"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ABCDEFGHIJ"))
	}))
	defer upstream.Close()

	m, err := newManager(filepath.Join(t.TempDir(), "connection.json"))
	if err != nil {
		t.Fatal(err)
	}
	m.allowMediaFn = func(raw string) error {
		if !strings.HasPrefix(raw, upstream.URL) {
			return http.ErrNotSupported
		}
		return nil
	}
	h := m.handler(testToken)

	req := httptest.NewRequest(http.MethodGet, "/media?url="+url.QueryEscape(upstream.URL+"/track.m4s")+"&token="+testToken, nil)
	req.Header.Set("Range", "bytes=0-3")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "ABCD" {
		t.Fatalf("unexpected proxy range response: %d %q", rec.Code, rec.Body.String())
	}

	// Blocked external URL must fail 403
	req2 := httptest.NewRequest(http.MethodGet, "/media?url="+url.QueryEscape("https://evil.example.com/x.m4s")+"&token="+testToken, nil)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed host, got %d", rec2.Code)
	}
}

func TestResolveBVFallbackToProgressiveOnlyWhenNoDash(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid": "BV1xx411c7mD", "cid": 77, "title": "Legacy", "duration": 90,
					"owner": map[string]any{"name": "OldUP"},
				},
			})
		case "/x/player/playurl":
			if r.URL.Query().Get("fnval") == "16" {
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"durl": []map[string]any{{"url": "https://legacy.bilivideo.com/old.mp4"}},
				},
			})
		}
	}))
	defer srv.Close()

	m, err := newManager(filepath.Join(t.TempDir(), "connection.json"))
	if err != nil {
		t.Fatal(err)
	}
	m.biliAPIBase = srv.URL

	info, err := m.resolveBV(context.Background(), "BV1xx411c7mD")
	if err != nil {
		t.Fatalf("resolveBV progressive fallback failed: %v", err)
	}
	if info.IsDash || info.AudioUrl != "https://legacy.bilivideo.com/old.mp4" {
		t.Fatalf("unexpected progressive info: %+v", info)
	}
}
