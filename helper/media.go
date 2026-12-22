package main

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
)

var allowedMediaSuffixes = []string{
	"bilivideo.com",
	"bilivideo.cn",
	"bilivideo.net",
	"hdslb.com",
	"akamaized.net",
	"szbdyd.com",
	"mountaintoys.cn",
	"bilicdn1.com",
	"bilicdn2.com",
	"bilicdn3.com",
	"bilicdn4.com",
	"bilicdn5.com",
}

func allowedMediaURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme != "https" || u.User != nil {
		return errors.New("仅允许通过 HTTPS 代理受信任的 B站音频地址")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || net.ParseIP(host) != nil {
		return errors.New("拒绝访问无效或 IP 形式的媒体主机")
	}
	for _, suffix := range allowedMediaSuffixes {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return nil
		}
	}
	return errors.New("媒体域名不在 B站白名单中")
}

func (m *Manager) checkMediaURL(rawURL string) error {
	if m.allowMediaFn != nil {
		return m.allowMediaFn(rawURL)
	}
	return allowedMediaURL(rawURL)
}

func (m *Manager) serveMediaProxy(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("url"))
	if err := m.checkMediaURL(target); err != nil {
		response(w, http.StatusForbidden, nil, err)
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
	if err != nil {
		response(w, http.StatusBadRequest, nil, errors.New("无效的媒体地址"))
		return
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Referer", biliReferer)
	req.Header.Set("Origin", biliOrigin)
	if rng := r.Header.Get("Range"); rng != "" {
		req.Header.Set("Range", rng)
	}
	resp, err := m.mediaClient.Do(req)
	if err != nil {
		response(w, http.StatusBadGateway, nil, errors.New("上游音频请求失败"))
		return
	}
	defer resp.Body.Close()

	ct := resp.Header.Get("Content-Type")
	if ct == "" || strings.HasPrefix(ct, "application/octet-stream") {
		ct = "audio/mp4"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "no-store")
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		w.Header().Set("Content-Length", cl)
	}
	if cr := resp.Header.Get("Content-Range"); cr != "" {
		w.Header().Set("Content-Range", cr)
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (m *Manager) serveConvertedMedia(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("url"))
	if err := m.checkMediaURL(target); err != nil {
		response(w, http.StatusForbidden, nil, err)
		return
	}
	filePath, err := m.convertMedia(r.Context(), target)
	if err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, errFFmpegMissing) {
			status = http.StatusServiceUnavailable
		}
		response(w, status, nil, err)
		return
	}
	w.Header().Set("Content-Type", "audio/mp4")
	w.Header().Set("Cache-Control", "private, max-age=3600")
	http.ServeFile(w, r, filePath)
}
