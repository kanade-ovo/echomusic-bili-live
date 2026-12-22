package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	helperVersion    = "1.6.0"
	defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	biliReferer      = "https://www.bilibili.com/"
	biliOrigin       = "https://www.bilibili.com"
	maxCacheBytes    = 500 << 20
	maxCacheAge      = 7 * 24 * time.Hour
)

var digitsOnlyRe = regexp.MustCompile(`^\d{1,20}$`)

type Config struct {
	Service  string `json:"service"`
	AppID    string `json:"appId"`
	Identity string `json:"identity"`
	Room     string `json:"room"`
	Mode     string `json:"mode,omitempty"`
}

type configPatch struct {
	Service       string `json:"service"`
	AppID         string `json:"appId"`
	Identity      string `json:"identity"`
	Room          string `json:"room"`
	Mode          string `json:"mode,omitempty"`
	ClearIdentity bool   `json:"clearIdentity,omitempty"`
}

type Message struct {
	ID     string `json:"id"`
	UID    string `json:"uid"`
	OpenID string `json:"openId"`
	Name   string `json:"name"`
	Text   string `json:"text"`
	Time   int64  `json:"time"`
	Room   int    `json:"room"`
	Anchor bool   `json:"anchor"`
}

type Event struct {
	Seq     int64   `json:"seq"`
	Message Message `json:"message"`
}

type bvCacheItem struct {
	info      *BVInfo
	expiresAt time.Time
}

type Manager struct {
	mu           sync.Mutex
	cfg          Config
	configPath   string
	epoch        string
	cancel       context.CancelFunc
	generation   uint64
	connected    bool
	phase        string
	lastError    string
	room         int
	anchor       string
	seq          int64
	events       []Event
	received     int64
	client       *http.Client
	biliClient   *http.Client
	mediaClient  *http.Client
	wsDialer     *websocket.Dialer
	biliAPIBase  string
	liveAPIBase  string
	bvMu         sync.Mutex
	bvCache      map[string]bvCacheItem
	cacheDir     string
	ffmpegBin    string
	convertMu    sync.Mutex
	converting   map[string]*convertCall
	allowMediaFn func(string) error
}

type convertCall struct {
	done chan struct{}
	path string
	err  error
}

func newManager(path string) (*Manager, error) {
	exeDir := "."
	if exe, err := os.Executable(); err == nil {
		exeDir = filepath.Dir(exe)
	}
	m := &Manager{
		configPath:  path,
		epoch:       strconv.FormatInt(time.Now().UnixNano(), 36),
		phase:       "idle",
		biliAPIBase: "https://api.bilibili.com",
		liveAPIBase: "https://api.live.bilibili.com",
		bvCache:     make(map[string]bvCacheItem),
		cacheDir:    filepath.Join(os.TempDir(), "echo-live-media-cache"),
		ffmpegBin:   findFFmpeg(exeDir),
		converting:  make(map[string]*convertCall),
		client: &http.Client{
			Timeout: 15 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return errors.New("redirects are not permitted")
			},
		},
		biliClient: &http.Client{
			Timeout: 12 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		mediaClient: &http.Client{
			Timeout: 0,
		},
	}
	m.mediaClient.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		return m.checkMediaURL(req.URL.String())
	}
	if b, e := os.ReadFile(path); e == nil {
		if e = json.Unmarshal(b, &m.cfg); e != nil {
			return nil, errors.New("连接配置损坏，请重新保存")
		}
	} else if !os.IsNotExist(e) {
		return nil, e
	}
	go func() { _ = pruneMediaCache(m.cacheDir, maxCacheBytes, maxCacheAge) }()
	return m, nil
}

func effectiveMode(c Config) string {
	switch strings.ToLower(strings.TrimSpace(c.Mode)) {
	case "room":
		return "room"
	case "open":
		return "open"
	}
	if strings.TrimSpace(c.Identity) != "" {
		return "open"
	}
	if strings.TrimSpace(c.Room) != "" {
		return "room"
	}
	return ""
}

func validOpenService(service, appID string) error {
	u, e := url.Parse(service)
	if e != nil || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Hostname() == "" {
		return errors.New("接入服务地址格式不正确")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost")) {
		return errors.New("接入服务必须使用 HTTPS")
	}
	if id, e := strconv.ParseInt(appID, 10, 64); e != nil || id <= 0 {
		return errors.New("应用 ID 应为正整数")
	}
	return nil
}

func validConfig(c Config) error {
	room := strings.TrimSpace(c.Room)
	identity := strings.TrimSpace(c.Identity)
	if room != "" && !digitsOnlyRe.MatchString(room) {
		return errors.New("直播间房间号应为数字")
	}
	mode := effectiveMode(c)
	switch mode {
	case "room":
		if room == "" {
			return errors.New("请填写直播间房间号")
		}
		return nil
	case "open":
		if identity == "" {
			return errors.New("请填写主播身份码")
		}
		return validOpenService(strings.TrimSpace(c.Service), strings.TrimSpace(c.AppID))
	default:
		return errors.New("请填写直播间房间号，或填写主播身份码")
	}
}

func (m *Manager) safeError(e error) string {
	if e == nil {
		return ""
	}
	s := e.Error()
	m.mu.Lock()
	identity := m.cfg.Identity
	m.mu.Unlock()
	if identity != "" {
		s = strings.ReplaceAll(s, identity, "[身份码已隐藏]")
		s = strings.ReplaceAll(s, url.QueryEscape(identity), "[身份码已隐藏]")
	}
	if len(s) > 240 {
		s = s[:240]
	}
	return s
}

func (m *Manager) status() map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	return map[string]any{
		"version":         helperVersion,
		"epoch":           m.epoch,
		"phase":           m.phase,
		"connected":       m.connected,
		"running":         m.cancel != nil,
		"error":           m.lastError,
		"room":            m.room,
		"anchor":          m.anchor,
		"received":        m.received,
		"latestSeq":       m.seq,
		"mode":            effectiveMode(m.cfg),
		"ffmpegAvailable": m.ffmpegBin != "",
	}
}

func (m *Manager) settings() map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	return map[string]any{
		"service":     m.cfg.Service,
		"appId":       m.cfg.AppID,
		"room":        m.cfg.Room,
		"mode":        m.cfg.Mode,
		"hasRoom":     m.cfg.Room != "",
		"hasIdentity": m.cfg.Identity != "",
	}
}

func (m *Manager) save(c Config) error {
	return m.configure(configPatch{
		Service:  c.Service,
		AppID:    c.AppID,
		Identity: c.Identity,
		Room:     c.Room,
		Mode:     c.Mode,
	}, true)
}

func (m *Manager) configure(p configPatch, persist bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		return errors.New("请先断开直播间，再修改连接设置")
	}
	c := Config{
		Service:  strings.TrimRight(strings.TrimSpace(p.Service), "/"),
		AppID:    strings.TrimSpace(p.AppID),
		Identity: strings.TrimSpace(p.Identity),
		Room:     strings.TrimSpace(p.Room),
		Mode:     strings.ToLower(strings.TrimSpace(p.Mode)),
	}
	if c.Mode != "" && c.Mode != "room" && c.Mode != "open" {
		c.Mode = ""
	}
	if c.Service == "" {
		c.Service = m.cfg.Service
	}
	if c.AppID == "" {
		c.AppID = m.cfg.AppID
	}
	if p.ClearIdentity {
		c.Identity = ""
	} else if c.Identity == "" {
		c.Identity = m.cfg.Identity
	}
	if e := validConfig(c); e != nil {
		return e
	}
	if persist {
		b, _ := json.MarshalIndent(c, "", "  ")
		temp := m.configPath + ".tmp"
		if e := os.WriteFile(temp, b, 0600); e != nil {
			return errors.New("无法保存本机连接配置")
		}
		if e := os.Rename(temp, m.configPath); e != nil {
			_ = os.Remove(temp)
			return errors.New("无法替换本机连接配置")
		}
	}
	m.cfg = c
	return nil
}

func (m *Manager) start() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		return nil
	}
	if e := validConfig(m.cfg); e != nil {
		return e
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.generation++
	generation := m.generation
	cfg := m.cfg
	m.phase = "connecting"
	m.lastError = ""
	go m.run(ctx, generation, cfg)
	return nil
}

func (m *Manager) stop() {
	m.mu.Lock()
	cancel := m.cancel
	m.cancel = nil
	m.generation++
	m.connected = false
	m.phase = "idle"
	m.lastError = ""
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (m *Manager) update(g uint64, phase string, connected bool, err error, room int, anchor string) {
	message := m.safeError(err)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.generation != g {
		return
	}
	m.phase = phase
	m.connected = connected
	m.lastError = message
	if room > 0 {
		m.room = room
		m.anchor = anchor
	}
}

func (m *Manager) add(message Message) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.seq++
	m.received++
	m.events = append(m.events, Event{m.seq, message})
	if len(m.events) > 500 {
		m.events = m.events[len(m.events)-500:]
	}
}

func (m *Manager) eventsAfter(after int64) map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Event, 0)
	for _, event := range m.events {
		if event.Seq > after {
			out = append(out, event)
		}
	}
	lost := len(m.events) > 0 && after > 0 && after < m.events[0].Seq-1
	return map[string]any{"epoch": m.epoch, "events": out, "latestSeq": m.seq, "overflow": lost}
}

func response(w http.ResponseWriter, status int, data any, err error) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err != nil {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
	} else {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
	}
}

func tokenMatch(actual, expected string) bool {
	return len(actual) == len(expected) && subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

func (m *Manager) handler(token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		isMediaPath := r.Method == http.MethodGet && (r.URL.Path == "/media" || r.URL.Path == "/media.m4a")
		actual := r.Header.Get("X-Echo-Live-Token")
		if actual == "" && isMediaPath {
			actual = r.URL.Query().Get("token")
		}
		if !tokenMatch(actual, token) {
			response(w, http.StatusForbidden, nil, errors.New("Unauthorized"))
			return
		}
		if r.Method == http.MethodGet {
			switch r.URL.Path {
			case "/status":
				response(w, http.StatusOK, m.status(), nil)
			case "/config":
				response(w, http.StatusOK, m.settings(), nil)
			case "/events":
				after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
				response(w, http.StatusOK, m.eventsAfter(after), nil)
			case "/media":
				m.serveMediaProxy(w, r)
			case "/media.m4a":
				m.serveConvertedMedia(w, r)
			default:
				response(w, http.StatusNotFound, nil, errors.New("Unknown endpoint"))
			}
			return
		}
		if r.Method != http.MethodPost {
			response(w, http.StatusMethodNotAllowed, nil, errors.New("Method not allowed"))
			return
		}
		switch r.URL.Path {
		case "/connect":
			if err := m.start(); err != nil {
				response(w, http.StatusBadRequest, nil, err)
			} else {
				response(w, http.StatusOK, m.status(), nil)
			}
		case "/disconnect":
			m.stop()
			response(w, http.StatusOK, m.status(), nil)
		case "/config", "/session-config":
			var patch configPatch
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
			dec.DisallowUnknownFields()
			if e := dec.Decode(&patch); e != nil {
				response(w, http.StatusBadRequest, nil, errors.New("连接设置格式不正确"))
				return
			}
			if e := m.configure(patch, r.URL.Path == "/config"); e != nil {
				response(w, http.StatusBadRequest, nil, e)
			} else {
				response(w, http.StatusOK, m.settings(), nil)
			}
		case "/bv/expand":
			var req struct {
				Input string `json:"input"`
			}
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
			if e := dec.Decode(&req); e != nil {
				response(w, http.StatusBadRequest, nil, errors.New("请求格式不正确"))
				return
			}
			out, err := m.expandShortLink(r.Context(), req.Input)
			if err != nil {
				response(w, http.StatusBadRequest, nil, err)
			} else {
				response(w, http.StatusOK, out, nil)
			}
		case "/bv/resolve":
			var req struct {
				Input string `json:"input"`
			}
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
			if e := dec.Decode(&req); e != nil {
				response(w, http.StatusBadRequest, nil, errors.New("请求格式不正确"))
				return
			}
			info, err := m.resolveBV(r.Context(), req.Input)
			if err != nil {
				response(w, http.StatusBadRequest, nil, err)
			} else {
				response(w, http.StatusOK, info, nil)
			}
		default:
			response(w, http.StatusNotFound, nil, errors.New("Unknown endpoint"))
		}
	})
}

func main() {
	config := flag.String("config", "connection.json", "local connection configuration")
	port := flag.Int("port", 29637, "loopback listener port")
	parent := flag.Int("parent-pid", 0, "exit when this process exits")
	auto := flag.Bool("connect", false, "connect after starting")
	flag.Parse()
	if *parent == 0 && os.Getenv("ECHO_LIVE_PARENT_WATCH") == "1" {
		*parent = os.Getppid()
	}
	token := os.Getenv("ECHO_LIVE_TOKEN")
	if len(token) != 64 {
		fmt.Fprintln(os.Stderr, "Missing local authentication token")
		os.Exit(2)
	}
	absolute, e := filepath.Abs(*config)
	if e != nil {
		os.Exit(2)
	}
	m, e := newManager(absolute)
	if e != nil {
		fmt.Fprintln(os.Stderr, "Cannot load connection configuration")
		os.Exit(2)
	}
	listener, e := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", *port))
	if e != nil {
		fmt.Fprintln(os.Stderr, "Live helper port is already in use")
		os.Exit(2)
	}
	server := &http.Server{
		Handler:           m.handler(token),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    8192,
	}
	if *parent > 0 {
		go func() {
			p, e := os.FindProcess(*parent)
			if e == nil {
				_, _ = p.Wait()
				m.stop()
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				_ = server.Shutdown(ctx)
			}
		}()
	}
	if *auto {
		_ = m.start()
	}
	fmt.Println("EchoMusic live helper is ready")
	if e = server.Serve(listener); e != nil && !errors.Is(e, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "Helper stopped unexpectedly")
	}
	m.stop()
}
