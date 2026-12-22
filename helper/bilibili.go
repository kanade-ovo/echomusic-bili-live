package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/gorilla/websocket"
)

type session struct {
	Game struct {
		ID string `json:"game_id"`
	} `json:"game_info"`
	WS struct {
		Auth  string   `json:"auth_body"`
		Links []string `json:"wss_link"`
	} `json:"websocket_info"`
	Anchor struct {
		Room int    `json:"room_id"`
		UID  int64  `json:"uid"`
		Name string `json:"uname"`
	} `json:"anchor_info"`
}

func (m *Manager) api(ctx context.Context, cfg Config, path string, args url.Values) (*session, error) {
	endpoint := strings.TrimRight(cfg.Service, "/") + "/api/blivedm/openblive/" + path + "?" + args.Encode()
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if e != nil {
		return nil, errors.New("接入服务地址无效")
	}
	resp, e := m.client.Do(req)
	if e != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("无法连接弹幕接入服务，请检查网络或代理")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("弹幕接入服务返回 HTTP %d", resp.StatusCode)
	}
	var wrapper struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			Result *session `json:"result"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		} `json:"data"`
	}
	if e = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&wrapper); e != nil {
		return nil, errors.New("接入服务返回格式不正确")
	}
	if wrapper.Code != 0 {
		return nil, fmt.Errorf("接入服务错误 %d：%s", wrapper.Code, wrapper.Msg)
	}
	if wrapper.Data.Error != nil && wrapper.Data.Error.Code != 0 {
		return nil, fmt.Errorf("直播连接错误 %d：%s", wrapper.Data.Error.Code, wrapper.Data.Error.Message)
	}
	return wrapper.Data.Result, nil
}

func (m *Manager) run(ctx context.Context, generation uint64, cfg Config) {
	delay := 2 * time.Second
	for ctx.Err() == nil {
		m.update(generation, "connecting", false, nil, 0, "")
		err := m.runSession(ctx, generation, cfg)
		if ctx.Err() != nil {
			return
		}
		m.update(generation, "reconnecting", false, err, 0, "")
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		if delay < 30*time.Second {
			delay *= 2
			if delay > 30*time.Second {
				delay = 30 * time.Second
			}
		}
	}
}

func (m *Manager) runSession(ctx context.Context, g uint64, cfg Config) error {
	if effectiveMode(cfg) == "room" {
		return m.runRoomSession(ctx, g, cfg)
	}
	return m.runOpenSession(ctx, g, cfg)
}

func packet(op uint32, data []byte) []byte {
	out := make([]byte, 16+len(data))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	binary.BigEndian.PutUint16(out[4:6], 16)
	binary.BigEndian.PutUint16(out[6:8], 1)
	binary.BigEndian.PutUint32(out[8:12], op)
	binary.BigEndian.PutUint32(out[12:16], 1)
	copy(out[16:], data)
	return out
}

type frame struct {
	op   uint32
	data []byte
}

type readResult struct {
	frames []frame
	err    error
}

func parseFrames(data []byte, depth int) ([]frame, error) {
	budget := 16 << 20
	return parseFramesBudget(data, depth, &budget)
}

func parseFramesBudget(data []byte, depth int, budget *int) ([]frame, error) {
	if depth > 3 {
		return nil, errors.New("compressed packet nesting limit")
	}
	var output []frame
	for len(data) > 0 {
		if len(data) < 16 {
			return nil, errors.New("incomplete frame")
		}
		size := int(binary.BigEndian.Uint32(data[:4]))
		header := int(binary.BigEndian.Uint16(data[4:6]))
		version := binary.BigEndian.Uint16(data[6:8])
		op := binary.BigEndian.Uint32(data[8:12])
		if size < header || header < 16 || size > len(data) || size > 4<<20 {
			return nil, errors.New("invalid frame length")
		}
		body := data[header:size]
		if version == 2 || version == 3 {
			var reader io.Reader
			if version == 2 {
				z, e := zlib.NewReader(bytes.NewReader(body))
				if e != nil {
					return nil, e
				}
				defer z.Close()
				reader = z
			} else {
				reader = brotli.NewReader(bytes.NewReader(body))
			}
			uncompressed, e := io.ReadAll(io.LimitReader(reader, (8<<20)+1))
			if e != nil || len(uncompressed) > 8<<20 {
				return nil, errors.New("compressed frame too large")
			}
			*budget -= len(uncompressed)
			if *budget < 0 {
				return nil, errors.New("decompression budget exceeded")
			}
			nested, e := parseFramesBudget(uncompressed, depth+1, budget)
			if e != nil {
				return nil, e
			}
			output = append(output, nested...)
		} else {
			output = append(output, frame{op, append([]byte(nil), body...)})
		}
		if len(output) > 1000 {
			return nil, errors.New("too many frames")
		}
		data = data[size:]
	}
	return output, nil
}

func normalizeDanmaku(data []byte, anchorID int64) (Message, bool) {
	var envelope struct {
		Cmd  string `json:"cmd"`
		Data struct {
			ID        string `json:"msg_id"`
			UID       int64  `json:"uid"`
			OpenID    string `json:"open_id"`
			Name      string `json:"uname"`
			Text      string `json:"msg"`
			Timestamp int64  `json:"timestamp"`
			Room      int    `json:"room_id"`
		} `json:"data"`
	}
	if json.Unmarshal(data, &envelope) != nil || envelope.Cmd != "LIVE_OPEN_PLATFORM_DM" {
		return Message{}, false
	}
	d := envelope.Data
	if d.Text == "" || len(d.Text) > 4096 || (d.OpenID == "" && d.UID == 0) {
		return Message{}, false
	}
	uid := ""
	if d.UID > 0 {
		uid = strconv.FormatInt(d.UID, 10)
	}
	return Message{
		ID:     d.ID,
		UID:    uid,
		OpenID: d.OpenID,
		Name:   d.Name,
		Text:   d.Text,
		Time:   d.Timestamp,
		Room:   d.Room,
		Anchor: anchorID > 0 && d.UID == anchorID,
	}, true
}

func (m *Manager) runOpenSession(ctx context.Context, g uint64, cfg Config) error {
	start, e := m.api(ctx, cfg, "app_start", url.Values{"code": {cfg.Identity}, "app_id": {cfg.AppID}})
	if e != nil {
		return e
	}
	if start == nil || len(start.WS.Links) == 0 || start.WS.Auth == "" {
		return errors.New("接入服务未返回有效的直播连接信息")
	}
	defer func() {
		if start.Game.ID != "" {
			endctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, _ = m.api(endctx, cfg, "app_end", url.Values{"app_id": {cfg.AppID}, "game_id": {start.Game.ID}})
		}
	}()
	var conn *websocket.Conn
	dialer := m.wsDialer
	if dialer == nil {
		dialer = &websocket.Dialer{Proxy: http.ProxyFromEnvironment, HandshakeTimeout: 10 * time.Second}
	}
	for _, link := range start.WS.Links {
		u, e := url.Parse(link)
		if e != nil || u.Scheme != "wss" || u.User != nil {
			continue
		}
		conn, _, e = dialer.DialContext(ctx, link, nil)
		if e == nil {
			break
		}
	}
	if conn == nil {
		return errors.New("无法连接 B站弹幕服务器")
	}
	defer conn.Close()
	conn.SetReadLimit(4 << 20)
	write := func(op uint32, body []byte) error {
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		return conn.WriteMessage(websocket.BinaryMessage, packet(op, body))
	}
	if e = write(7, []byte(start.WS.Auth)); e != nil {
		return errors.New("发送弹幕连接认证失败")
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
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	authTimer := time.NewTimer(15 * time.Second)
	defer authTimer.Stop()
	authed := false
	heartbeatErrors := 0
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-authTimer.C:
			if !authed {
				return errors.New("B站弹幕认证超时")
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
						return errors.New("B站弹幕认证未通过")
					}
					authed = true
					authTimer.Stop()
					m.update(g, "connected", true, nil, start.Anchor.Room, start.Anchor.Name)
					continue
				}
				if authed && (f.op == 4 || f.op == 5) {
					if message, ok := normalizeDanmaku(f.data, start.Anchor.UID); ok {
						m.add(message)
					}
				}
			}
		case <-tick.C:
			if e = write(2, []byte("{}")); e != nil {
				return errors.New("弹幕心跳发送失败")
			}
			if start.Game.ID != "" {
				_, e = m.api(ctx, cfg, "heartbeat", url.Values{"game_id": {start.Game.ID}})
				if e != nil {
					heartbeatErrors++
				} else {
					heartbeatErrors = 0
				}
				if heartbeatErrors >= 3 {
					return errors.New("直播会话心跳失败")
				}
			}
		}
	}
}
