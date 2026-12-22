package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type BVInfo struct {
	BVID        string   `json:"bvid"`
	CID         int64    `json:"cid"`
	Page        int      `json:"page"`
	Title       string   `json:"title"`
	Artist      string   `json:"artist"`
	Cover       string   `json:"cover"`
	Duration    int      `json:"duration"`
	AudioUrl    string   `json:"audioUrl"`
	AudioUrls   []string `json:"audioUrls"`
	PreparedUrl string   `json:"preparedUrl,omitempty"`
	IsDash      bool     `json:"isDash"`
}

type ExpandedShortLink struct {
	URL  string `json:"url"`
	BVID string `json:"bvid,omitempty"`
	AID  string `json:"aid,omitempty"`
	Page int    `json:"page"`
}

type parsedBV struct {
	BVID     string
	AID      string
	Page     int
	ShortURL string
}

var (
	bvURLRe     = regexp.MustCompile(`(?i)(?:https?://)?(?:[\w-]+\.)?bilibili\.com/video/(BV[0-9A-Za-z]{10}|av\d{1,20})([^\s<>()\[\]{}【】（）"'，。！？]*)`)
	shortRe     = regexp.MustCompile(`(?i)(?:https?://)?(?:b23\.tv|bili2233\.cn)/[0-9A-Za-z_-]{4,32}`)
	bvTokenRe   = regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9])(BV[0-9A-Za-z]{10})(?:$|[^A-Za-z0-9])`)
	avTokenRe   = regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9])av(\d{1,20})(?:$|[^A-Za-z0-9])`)
	partAfterRe = regexp.MustCompile(`(?i)^[\s\]】）)\"'/]*(?:\?p=|p)(\d{1,4})(?:$|[^A-Za-z0-9])`)
	queryPRe    = regexp.MustCompile(`(?i)[?&]p=(\d{1,4})(?:\D|$)`)
)

func extractPartAfter(tail string) int {
	if m := partAfterRe.FindStringSubmatch(tail); len(m) > 1 {
		return safePageNum(m[1])
	}
	return 1
}

func safePageNum(raw string) int {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < 1 || n > 9999 {
		return 1
	}
	return n
}

func parseBVInput(input string) (parsedBV, bool) {
	text := strings.TrimSpace(input)
	if text == "" {
		return parsedBV{}, false
	}
	if m := bvURLRe.FindStringSubmatch(text); len(m) >= 2 {
		idRaw := m[1]
		suffix := ""
		if len(m) > 2 {
			suffix = m[2]
		}
		page := 1
		if u, err := url.Parse("https://www.bilibili.com/video/" + idRaw + suffix); err == nil {
			if p := u.Query().Get("p"); p != "" {
				page = safePageNum(p)
			}
		} else if pm := queryPRe.FindStringSubmatch(suffix); len(pm) > 1 {
			page = safePageNum(pm[1])
		}
		if strings.HasPrefix(strings.ToUpper(idRaw), "BV") {
			return parsedBV{BVID: "BV" + idRaw[2:], Page: page}, true
		}
		return parsedBV{AID: idRaw[2:], Page: page}, true
	}
	if loc := bvTokenRe.FindStringSubmatchIndex(text); len(loc) >= 4 {
		id := "BV" + text[loc[2]+2:loc[3]]
		return parsedBV{BVID: id, Page: extractPartAfter(text[loc[3]:])}, true
	}
	if loc := avTokenRe.FindStringSubmatchIndex(text); len(loc) >= 4 {
		aid := text[loc[2]:loc[3]]
		return parsedBV{AID: aid, Page: extractPartAfter(text[loc[3]:])}, true
	}
	if m := shortRe.FindString(text); m != "" {
		link := m
		if !strings.HasPrefix(strings.ToLower(link), "http://") && !strings.HasPrefix(strings.ToLower(link), "https://") {
			link = "https://" + link
		}
		return parsedBV{ShortURL: link, Page: 1}, true
	}
	return parsedBV{}, false
}

func allowedShortLinkHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	return h == "b23.tv" || h == "bili2233.cn" || h == "bilibili.com" || strings.HasSuffix(h, ".bilibili.com")
}

func (m *Manager) resolveShortLink(ctx context.Context, raw string) (string, error) {
	current := strings.TrimSpace(raw)
	for hop := 0; hop < 5; hop++ {
		u, err := url.Parse(current)
		if err != nil || u.Scheme != "https" || u.User != nil || !allowedShortLinkHost(u.Hostname()) {
			return "", errors.New("不支持的 B站短链地址")
		}
		if strings.Contains(strings.ToLower(u.Hostname()), "bilibili.com") && strings.Contains(strings.ToLower(u.Path), "/video/") {
			return current, nil
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, current, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("User-Agent", defaultUserAgent)
		resp, err := m.biliClient.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			return "", errors.New("B站短链解析失败")
		}
		resp.Body.Close()
		loc := strings.TrimSpace(resp.Header.Get("Location"))
		if loc == "" {
			return current, nil
		}
		nextURL, err := u.Parse(loc)
		if err != nil {
			return "", errors.New("B站短链跳转地址无效")
		}
		if nextURL.Scheme == "http" && allowedShortLinkHost(nextURL.Hostname()) {
			nextURL.Scheme = "https"
		}
		current = nextURL.String()
	}
	return current, nil
}

func (m *Manager) expandShortLink(ctx context.Context, input string) (*ExpandedShortLink, error) {
	parsed, ok := parseBVInput(input)
	if !ok {
		return nil, errors.New("未识别到有效的 B站视频链接或短链")
	}
	finalURL := ""
	if parsed.ShortURL != "" {
		expanded, err := m.resolveShortLink(ctx, parsed.ShortURL)
		if err != nil {
			return nil, err
		}
		finalURL = expanded
		parsed, ok = parseBVInput(expanded)
		if !ok || (parsed.BVID == "" && parsed.AID == "") {
			return nil, errors.New("该短链未指向可播放的 B站视频")
		}
	} else if parsed.BVID != "" {
		finalURL = fmt.Sprintf("https://www.bilibili.com/video/%s/?p=%d", parsed.BVID, parsed.Page)
	} else if parsed.AID != "" {
		finalURL = fmt.Sprintf("https://www.bilibili.com/video/av%s/?p=%d", parsed.AID, parsed.Page)
	}
	return &ExpandedShortLink{
		URL:  finalURL,
		BVID: parsed.BVID,
		AID:  parsed.AID,
		Page: parsed.Page,
	}, nil
}

func biliCDNRank(raw string) int {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return 3
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	port := u.Port()
	if port != "" && port != "443" {
		return 2
	}
	if strings.Contains(host, "mcdn") ||
		host == "mountaintoys.cn" || strings.HasSuffix(host, ".mountaintoys.cn") ||
		host == "szbdyd.com" || strings.HasSuffix(host, ".szbdyd.com") {
		return 2
	}
	if strings.HasSuffix(host, ".bilivideo.com") && (strings.HasPrefix(host, "upos-") || strings.HasPrefix(host, "cn-")) {
		return 0
	}
	return 1
}

func sortBiliCDNURLs(urls []string) []string {
	out := uniqueStrings(urls)
	sort.SliceStable(out, func(i, j int) bool {
		return biliCDNRank(out[i]) < biliCDNRank(out[j])
	})
	return out
}

func uniqueStrings(items []string) []string {
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, s := range items {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func (m *Manager) resolveBV(ctx context.Context, input string) (*BVInfo, error) {
	parsed, ok := parseBVInput(input)
	if !ok {
		return nil, errors.New("请提供有效的 BV 号、av 号或 B站视频链接")
	}
	if parsed.ShortURL != "" {
		expanded, err := m.resolveShortLink(ctx, parsed.ShortURL)
		if err != nil {
			return nil, err
		}
		parsed, ok = parseBVInput(expanded)
		if !ok || (parsed.BVID == "" && parsed.AID == "") {
			return nil, errors.New("短链未指向有效的 B站视频")
		}
	}

	cacheKey := fmt.Sprintf("%s:%s:%d", parsed.BVID, parsed.AID, parsed.Page)
	m.bvMu.Lock()
	if item, exists := m.bvCache[cacheKey]; exists && time.Now().Before(item.expiresAt) {
		copied := *item.info
		m.bvMu.Unlock()
		return &copied, nil
	}
	m.bvMu.Unlock()

	viewParams := url.Values{}
	if parsed.BVID != "" {
		viewParams.Set("bvid", parsed.BVID)
	} else {
		viewParams.Set("aid", parsed.AID)
	}
	var viewResp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    struct {
			BVID     string `json:"bvid"`
			CID      int64  `json:"cid"`
			Title    string `json:"title"`
			Pic      string `json:"pic"`
			Duration int    `json:"duration"`
			Owner    struct {
				Name string `json:"name"`
			} `json:"owner"`
			Pages []struct {
				CID      int64  `json:"cid"`
				Page     int    `json:"page"`
				Part     string `json:"part"`
				Duration int    `json:"duration"`
			} `json:"pages"`
		} `json:"data"`
	}
	viewURL := strings.TrimRight(m.biliAPIBase, "/") + "/x/web-interface/view?" + viewParams.Encode()
	if err := m.bilibiliGet(ctx, viewURL, "", &viewResp); err != nil {
		return nil, err
	}
	if viewResp.Code != 0 || viewResp.Data.BVID == "" {
		msg := strings.TrimSpace(viewResp.Message)
		if msg == "" {
			msg = "未找到该 B站视频"
		}
		return nil, errors.New(msg)
	}

	cid := viewResp.Data.CID
	pageNum := 1
	duration := viewResp.Data.Duration
	if len(viewResp.Data.Pages) > 0 {
		found := false
		for _, p := range viewResp.Data.Pages {
			if p.Page == parsed.Page {
				cid = p.CID
				pageNum = p.Page
				if p.Duration > 0 {
					duration = p.Duration
				}
				found = true
				break
			}
		}
		if !found && parsed.Page > 1 {
			return nil, errors.New("找不到指定的视频分 P")
		}
	}
	if cid <= 0 {
		return nil, errors.New("无法获取该视频的分 P 信息")
	}

	// Step 1: Prefer DASH audio-only streams (audio/mp4 + mp4a*) — zero FFmpeg needed!
	dashURLs, err := m.fetchDashAudioURLs(ctx, viewResp.Data.BVID, cid)
	isDash := err == nil && len(dashURLs) > 0

	var audioURLs []string
	if isDash {
		audioURLs = dashURLs
	} else {
		// Step 2: Only when Bilibili genuinely has no DASH audio stream, fall back to progressive durl.
		progURLs, progErr := m.fetchProgressiveURLs(ctx, viewResp.Data.BVID, cid)
		if progErr != nil || len(progURLs) == 0 {
			return nil, errors.New("没有解析到可播放的视频音频")
		}
		audioURLs = progURLs
	}

	cover := strings.TrimSpace(viewResp.Data.Pic)
	if strings.HasPrefix(cover, "http://") {
		cover = "https://" + strings.TrimPrefix(cover, "http://")
	}
	info := &BVInfo{
		BVID:      viewResp.Data.BVID,
		CID:       cid,
		Page:      pageNum,
		Title:     strings.TrimSpace(viewResp.Data.Title),
		Artist:    strings.TrimSpace(viewResp.Data.Owner.Name),
		Cover:     cover,
		Duration:  duration,
		AudioUrl:  audioURLs[0],
		AudioUrls: audioURLs,
		IsDash:    isDash,
	}

	m.bvMu.Lock()
	if len(m.bvCache) >= 128 {
		now := time.Now()
		for k, v := range m.bvCache {
			if now.After(v.expiresAt) {
				delete(m.bvCache, k)
			}
		}
		if len(m.bvCache) >= 128 {
			m.bvCache = make(map[string]bvCacheItem)
		}
	}
	copied := *info
	m.bvCache[cacheKey] = bvCacheItem{info: &copied, expiresAt: time.Now().Add(10 * time.Minute)}
	m.bvMu.Unlock()

	return info, nil
}

func (m *Manager) fetchDashAudioURLs(ctx context.Context, bvid string, cid int64) ([]string, error) {
	params := url.Values{
		"bvid":  {bvid},
		"cid":   {strconv.FormatInt(cid, 10)},
		"fnval": {"16"},
		"fnver": {"0"},
	}
	var playResp struct {
		Code int `json:"code"`
		Data struct {
			Dash *struct {
				Audio []struct {
					Bandwidth  int      `json:"bandwidth"`
					MimeType   string   `json:"mimeType"`
					MimeTypeSn string   `json:"mime_type"`
					Codecs     string   `json:"codecs"`
					BaseUrl    string   `json:"baseUrl"`
					BaseUrlSn  string   `json:"base_url"`
					BackupUrl  []string `json:"backupUrl"`
					BackupSn   []string `json:"backup_url"`
				} `json:"audio"`
			} `json:"dash"`
		} `json:"data"`
	}
	endpoint := strings.TrimRight(m.biliAPIBase, "/") + "/x/player/playurl?" + params.Encode()
	if err := m.bilibiliGet(ctx, endpoint, "", &playResp); err != nil {
		return nil, err
	}
	if playResp.Code != 0 || playResp.Data.Dash == nil {
		return nil, errors.New("no dash data")
	}
	type candidate struct {
		bw   int
		urls []string
	}
	var cands []candidate
	for _, s := range playResp.Data.Dash.Audio {
		mime := s.MimeType
		if mime == "" {
			mime = s.MimeTypeSn
		}
		if !strings.EqualFold(mime, "audio/mp4") {
			continue
		}
		codecs := strings.ToLower(strings.TrimSpace(s.Codecs))
		if codecs != "mp4a" && !strings.HasPrefix(codecs, "mp4a.") {
			continue
		}
		var urls []string
		if s.BaseUrl != "" {
			urls = append(urls, s.BaseUrl)
		} else if s.BaseUrlSn != "" {
			urls = append(urls, s.BaseUrlSn)
		}
		urls = append(urls, s.BackupUrl...)
		urls = append(urls, s.BackupSn...)
		filtered := make([]string, 0, len(urls))
		for _, u := range urls {
			if strings.HasPrefix(strings.ToLower(u), "https://") {
				filtered = append(filtered, u)
			}
		}
		if len(filtered) > 0 {
			cands = append(cands, candidate{bw: s.Bandwidth, urls: sortBiliCDNURLs(filtered)})
		}
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].bw > cands[j].bw })
	var out []string
	for _, c := range cands {
		out = append(out, c.urls...)
	}
	return sortBiliCDNURLs(out), nil
}

func (m *Manager) fetchProgressiveURLs(ctx context.Context, bvid string, cid int64) ([]string, error) {
	params := url.Values{
		"bvid":  {bvid},
		"cid":   {strconv.FormatInt(cid, 10)},
		"qn":    {"64"},
		"fnval": {"0"},
	}
	var playResp struct {
		Code int `json:"code"`
		Data struct {
			Durl []struct {
				URL       string   `json:"url"`
				BackupURL []string `json:"backup_url"`
			} `json:"durl"`
		} `json:"data"`
	}
	endpoint := strings.TrimRight(m.biliAPIBase, "/") + "/x/player/playurl?" + params.Encode()
	if err := m.bilibiliGet(ctx, endpoint, "", &playResp); err != nil {
		return nil, err
	}
	if playResp.Code != 0 || len(playResp.Data.Durl) == 0 {
		return nil, errors.New("no progressive durl")
	}
	var out []string
	for _, d := range playResp.Data.Durl {
		if strings.HasPrefix(strings.ToLower(d.URL), "https://") {
			out = append(out, d.URL)
		}
		for _, b := range d.BackupURL {
			if strings.HasPrefix(strings.ToLower(b), "https://") {
				out = append(out, b)
			}
		}
	}
	return sortBiliCDNURLs(out), nil
}
