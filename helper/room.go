package main

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

var wbiMixinKeyEncTab = [64]int{
	46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
	27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
	37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
	22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
}

type danmuHost struct {
	Host    string `json:"host"`
	Port    int    `json:"port"`
	WSSPort int    `json:"wss_port"`
	WSPort  int    `json:"ws_port"`
}

type roomInfo struct {
	RoomID    int
	AnchorUID int64
	Anchor    string
}

func (m *Manager) bilibiliGet(ctx context.Context, rawURL string, cookie string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Referer", biliReferer)
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	resp, err := m.biliClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("无法访问 B站接口，请检查网络或代理")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("B站接口返回 HTTP %d", resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(dst); err != nil {
		return errors.New("B站接口返回格式不正确")
	}
	return nil
}

func (m *Manager) resolveRoom(ctx context.Context, rawRoom string) (roomInfo, error) {
	if !digitsOnlyRe.MatchString(rawRoom) {
		return roomInfo{}, errors.New("直播间房间号应为数字")
	}
	var initResp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    struct {
			RoomID int   `json:"room_id"`
			UID    int64 `json:"uid"`
		} `json:"data"`
	}
	endpoint := strings.TrimRight(m.liveAPIBase, "/") + "/room/v1/Room/room_init?id=" + url.QueryEscape(rawRoom)
	if err := m.bilibiliGet(ctx, endpoint, "", &initResp); err != nil {
		return roomInfo{}, err
	}
	if initResp.Code != 0 || initResp.Data.RoomID <= 0 {
		msg := strings.TrimSpace(initResp.Message)
		if msg == "" {
			msg = "未找到该直播间"
		}
		return roomInfo{}, errors.New(msg)
	}
	info := roomInfo{RoomID: initResp.Data.RoomID, AnchorUID: initResp.Data.UID}
	if info.AnchorUID > 0 {
		var anchorResp struct {
			Code int `json:"code"`
			Data struct {
				Info struct {
					Uname string `json:"uname"`
				} `json:"info"`
			} `json:"data"`
		}
		anchorURL := strings.TrimRight(m.liveAPIBase, "/") + "/live_user/v1/Master/info?uid=" + strconv.FormatInt(info.AnchorUID, 10)
		if m.bilibiliGet(ctx, anchorURL, "", &anchorResp) == nil && anchorResp.Code == 0 {
			info.Anchor = strings.TrimSpace(anchorResp.Data.Info.Uname)
		}
	}
	return info, nil
}

func (m *Manager) buvidCookie(ctx context.Context) string {
	var spi struct {
		Code int `json:"code"`
		Data struct {
			B3 string `json:"b_3"`
		} `json:"data"`
	}
	endpoint := strings.TrimRight(m.biliAPIBase, "/") + "/x/frontend/finger/spi"
	if err := m.bilibiliGet(ctx, endpoint, "", &spi); err != nil || spi.Code != 0 {
		return ""
	}
	return strings.TrimSpace(spi.Data.B3)
}

func wbiKeyFromURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	base := path.Base(u.Path)
	if dot := strings.LastIndex(base, "."); dot > 0 {
		return base[:dot]
	}
	return base
}

func wbiMixinKey(imgKey, subKey string) string {
	orig := imgKey + subKey
	if len(orig) == 0 {
		return ""
	}
	var b strings.Builder
	b.Grow(32)
	for _, idx := range wbiMixinKeyEncTab {
		if idx < len(orig) {
			b.WriteByte(orig[idx])
			if b.Len() >= 32 {
				break
			}
		}
	}
	return b.String()
}

func wbiFilterValue(v string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case '!', '\'', '(', ')', '*':
			return -1
		default:
			return r
		}
	}, v)
}

func wbiQuery(params map[string]string, mixinKey string, wts int64) string {
	merged := make(map[string]string, len(params)+1)
	keys := make([]string, 0, len(params)+1)
	for k, v := range params {
		merged[k] = wbiFilterValue(v)
		keys = append(keys, k)
	}
	merged["wts"] = strconv.FormatInt(wts, 10)
	keys = append(keys, "wts")
	sort.Strings(keys)

	var encoded strings.Builder
	for i, k := range keys {
		if i > 0 {
			encoded.WriteByte('&')
		}
		encoded.WriteString(url.QueryEscape(k))
		encoded.WriteByte('=')
		encoded.WriteString(strings.ReplaceAll(url.QueryEscape(merged[k]), "+", "%20"))
	}
	sum := md5.Sum([]byte(encoded.String() + mixinKey))
	return encoded.String() + "&w_rid=" + hex.EncodeToString(sum[:])
}

func (m *Manager) wbiKeys(ctx context.Context, cookie string) (string, error) {
	var nav struct {
		Data struct {
			WbiImg struct {
				ImgURL string `json:"img_url"`
				SubURL string `json:"sub_url"`
			} `json:"wbi_img"`
		} `json:"data"`
	}
	endpoint := strings.TrimRight(m.biliAPIBase, "/") + "/x/web-interface/nav"
	if err := m.bilibiliGet(ctx, endpoint, cookie, &nav); err != nil {
		return "", err
	}
	mixin := wbiMixinKey(wbiKeyFromURL(nav.Data.WbiImg.ImgURL), wbiKeyFromURL(nav.Data.WbiImg.SubURL))
	if len(mixin) < 32 {
		return "", errors.New("无法获取 WBI 签名参数")
	}
	return mixin, nil
}

func (m *Manager) fetchDanmuConfig(ctx context.Context, roomID int, buvid string) (string, []danmuHost, error) {
	cookie := ""
	if buvid != "" {
		cookie = "buvid3=" + buvid
	}
	base := strings.TrimRight(m.liveAPIBase, "/") + "/xlive/web-room/v1/index/getDanmuInfo?"
	params := map[string]string{
		"id":   strconv.Itoa(roomID),
		"type": "0",
	}
	var endpoint string
	if mixin, err := m.wbiKeys(ctx, cookie); err == nil {
		endpoint = base + wbiQuery(params, mixin, time.Now().Unix())
	} else {
		endpoint = base + fmt.Sprintf("id=%d&type=0", roomID)
	}
	var resp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    struct {
			Token    string      `json:"token"`
			HostList []danmuHost `json:"host_list"`
		} `json:"data"`
	}
	if err := m.bilibiliGet(ctx, endpoint, cookie, &resp); err != nil {
		return "", nil, err
	}
	if resp.Code != 0 {
		msg := strings.TrimSpace(resp.Message)
		if msg == "" {
			msg = fmt.Sprintf("获取直播弹幕配置失败 (%d)", resp.Code)
		}
		return "", nil, errors.New(msg)
	}
	hosts := resp.Data.HostList
	if len(hosts) == 0 {
		hosts = []danmuHost{{Host: "broadcastlv.chat.bilibili.com", WSSPort: 443}}
	}
	return resp.Data.Token, hosts, nil
}

func normalizeRoomDanmaku(data []byte, roomID int, anchorID int64) (Message, bool) {
	var envelope struct {
		Cmd  string            `json:"cmd"`
		Info []json.RawMessage `json:"info"`
	}
	if json.Unmarshal(data, &envelope) != nil {
		return Message{}, false
	}
	if envelope.Cmd != "DANMU_MSG" && !strings.HasPrefix(envelope.Cmd, "DANMU_MSG:") {
		return Message{}, false
	}
	if len(envelope.Info) < 3 {
		return Message{}, false
	}
	var text string
	if json.Unmarshal(envelope.Info[1], &text) != nil || text == "" || len(text) > 4096 {
		return Message{}, false
	}
	var userArr []json.RawMessage
	if json.Unmarshal(envelope.Info[2], &userArr) != nil || len(userArr) < 2 {
		return Message{}, false
	}
	var uid int64
	var uname string
	_ = json.Unmarshal(userArr[0], &uid)
	_ = json.Unmarshal(userArr[1], &uname)
	var ts int64
	var meta []json.RawMessage
	if json.Unmarshal(envelope.Info[0], &meta) == nil && len(meta) > 4 {
		var rawTS int64
		if json.Unmarshal(meta[4], &rawTS) == nil {
			if rawTS > 1e12 {
				ts = rawTS / 1000
			} else {
				ts = rawTS
			}
		}
	}
	if ts == 0 {
		ts = time.Now().Unix()
	}
	msgID := ""
	if len(envelope.Info) > 9 {
		var extra struct {
			CT string `json:"ct"`
		}
		if json.Unmarshal(envelope.Info[9], &extra) == nil && extra.CT != "" {
			msgID = extra.CT
		}
	}
	uidStr := ""
	if uid > 0 {
		uidStr = strconv.FormatInt(uid, 10)
	}
	openID := ""
	if uidStr == "" && uname != "" {
		sum := md5.Sum([]byte("room-anon:" + uname))
		openID = "anon-" + hex.EncodeToString(sum[:8])
	}
	if uidStr == "" && openID == "" {
		return Message{}, false
	}
	if msgID == "" {
		sum := md5.Sum([]byte(fmt.Sprintf("%d:%s:%s:%d:%s", roomID, uidStr, openID, ts, text)))
		msgID = "dm-" + hex.EncodeToString(sum[:10])
	}
	return Message{
		ID:     msgID,
		UID:    uidStr,
		OpenID: openID,
		Name:   uname,
		Text:   text,
		Time:   ts,
		Room:   roomID,
		Anchor: anchorID > 0 && uid == anchorID,
	}, true
}

func (m *Manager) runRoomSession(ctx context.Context, g uint64, cfg Config) error {
	info, err := m.resolveRoom(ctx, strings.TrimSpace(cfg.Room))
	if err != nil {
		return err
	}
	buvid := m.buvidCookie(ctx)
	token, hosts, err := m.fetchDanmuConfig(ctx, info.RoomID, buvid)
	if err != nil {
		return err
	}
	dialer := m.wsDialer
	if dialer == nil {
		dialer = &websocket.Dialer{Proxy: http.ProxyFromEnvironment, HandshakeTimeout: 10 * time.Second}
	}
	var conn *websocket.Conn
	headers := http.Header{
		"User-Agent": []string{defaultUserAgent},
		"Origin":     []string{"https://live.bilibili.com"},
	}
	for _, h := range hosts {
		if h.Host == "" {
			continue
		}
		port := h.WSSPort
		if port <= 0 {
			port = 443
		}
		link := fmt.Sprintf("wss://%s:%d/sub", h.Host, port)
		c, _, dialErr := dialer.DialContext(ctx, link, headers)
		if dialErr == nil {
			conn = c
			break
		}
	}
	if conn == nil {
		return errors.New("无法连接 B站直播弹幕服务器")
	}
	defer conn.Close()
	conn.SetReadLimit(4 << 20)

	write := func(op uint32, body []byte) error {
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		return conn.WriteMessage(websocket.BinaryMessage, packet(op, body))
	}

	authPayload, _ := json.Marshal(map[string]any{
		"uid":      0,
		"roomid":   info.RoomID,
		"protover": 3,
		"buvid":    buvid,
		"platform": "web",
		"type":     2,
		"key":      token,
	})
	if err := write(7, authPayload); err != nil {
		return errors.New("发送直播间认证失败")
	}

	incoming := make(chan readResult, 8)
	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		for {
			_ = conn.SetReadDeadline(time.Now().Add(75 * time.Second))
			kind, b, e := conn.ReadMessage()
			if e != nil {
				select {
				case incoming <- readResult{err: e}:
				case <-sessionCtx.Done():
				}
				return
			}
			if kind != websocket.BinaryMessage {
				continue
			}
			f, e := parseFrames(b, 0)
			select {
			case incoming <- readResult{f, e}:
			case <-sessionCtx.Done():
				return
			}
		}
	}()

	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	authTimer := time.NewTimer(15 * time.Second)
	defer authTimer.Stop()
	authed := false
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-authTimer.C:
			if !authed {
				return errors.New("B站直播间弹幕认证超时")
			}
		case result := <-incoming:
			if result.err != nil {
				return errors.New("弹幕连接中断，正在重新连接")
			}
			for _, f := range result.frames {
				if f.op == 8 {
					var auth struct {
						Code int `json:"code"`
					}
					if json.Unmarshal(f.data, &auth) != nil || auth.Code != 0 {
						return errors.New("B站直播间弹幕认证未通过")
					}
					authed = true
					authTimer.Stop()
					m.update(g, "connected", true, nil, info.RoomID, info.Anchor)
					continue
				}
				if authed && (f.op == 4 || f.op == 5) {
					if message, ok := normalizeRoomDanmaku(f.data, info.RoomID, info.AnchorUID); ok {
						m.add(message)
					}
				}
			}
		case <-tick.C:
			if err := write(2, []byte("[object Object]")); err != nil {
				return errors.New("弹幕心跳发送失败")
			}
		}
	}
}
