package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"time"
)

const maxDownloadBytes = 256 << 20

var errFFmpegMissing = errors.New("该 B站老视频无独立 DASH 音轨，需本机安装 FFmpeg 并加入系统 PATH 后才可转封装播放")

func findFFmpeg(exeDir string) string {
	local := filepath.Join(exeDir, "ffmpeg.exe")
	if info, err := os.Stat(local); err == nil && !info.IsDir() {
		return local
	}
	if path, err := exec.LookPath("ffmpeg"); err == nil {
		return path
	}
	return ""
}

func mediaCachePath(cacheDir, rawURL string) string {
	sum := sha256.Sum256([]byte(rawURL))
	return filepath.Join(cacheDir, hex.EncodeToString(sum[:16])+".m4a")
}

func pruneMediaCache(dir string, maxBytes int64, maxAge time.Duration) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	type fileEntry struct {
		path    string
		size    int64
		modTime time.Time
	}
	now := time.Now()
	var kept []fileEntry
	var total int64
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		full := filepath.Join(dir, e.Name())
		if maxAge > 0 && now.Sub(info.ModTime()) > maxAge {
			_ = os.Remove(full)
			continue
		}
		kept = append(kept, fileEntry{path: full, size: info.Size(), modTime: info.ModTime()})
		total += info.Size()
	}
	if maxBytes > 0 && total > maxBytes {
		sort.Slice(kept, func(i, j int) bool { return kept[i].modTime.Before(kept[j].modTime) })
		for _, f := range kept {
			if total <= maxBytes {
				break
			}
			if os.Remove(f.path) == nil {
				total -= f.size
			}
		}
	}
	return nil
}

func (m *Manager) downloadMedia(ctx context.Context, rawURL, dstPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Referer", biliReferer)
	req.Header.Set("Origin", biliOrigin)
	resp, err := m.mediaClient.Do(req)
	if err != nil {
		return errors.New("下载 B站视频音频失败")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return errors.New("上游媒体服务器拒绝访问")
	}
	out, err := os.Create(dstPath)
	if err != nil {
		return err
	}
	defer out.Close()
	written, err := io.Copy(out, io.LimitReader(resp.Body, maxDownloadBytes+1))
	if err != nil {
		return err
	}
	if written > maxDownloadBytes {
		return errors.New("媒体体积超出缓存限制")
	}
	return out.Close()
}

func (m *Manager) convertMedia(ctx context.Context, rawURL string) (string, error) {
	if err := os.MkdirAll(m.cacheDir, 0700); err != nil {
		return "", errors.New("无法创建本地音频缓存目录")
	}
	target := mediaCachePath(m.cacheDir, rawURL)
	if info, err := os.Stat(target); err == nil && info.Size() > 0 {
		now := time.Now()
		_ = os.Chtimes(target, now, now)
		return target, nil
	}

	m.convertMu.Lock()
	if call, ok := m.converting[target]; ok {
		m.convertMu.Unlock()
		select {
		case <-call.done:
			return call.path, call.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	call := &convertCall{done: make(chan struct{})}
	m.converting[target] = call
	m.convertMu.Unlock()

	defer func() {
		close(call.done)
		m.convertMu.Lock()
		delete(m.converting, target)
		m.convertMu.Unlock()
	}()

	ffmpeg := m.ffmpegBin
	if ffmpeg == "" {
		if path, err := exec.LookPath("ffmpeg"); err == nil {
			ffmpeg = path
			m.ffmpegBin = path
		}
	}
	if ffmpeg == "" {
		call.err = errFFmpegMissing
		return "", call.err
	}

	_ = pruneMediaCache(m.cacheDir, maxCacheBytes, maxCacheAge)

	srcTmp := target + ".src.tmp"
	outTmp := target + ".out.tmp"
	defer os.Remove(srcTmp)
	defer os.Remove(outTmp)

	if err := m.downloadMedia(ctx, rawURL, srcTmp); err != nil {
		call.err = err
		return "", err
	}

	// Fast stream copy first; fall back to AAC transcode if container/codec is incompatible with M4A.
	cmdCopy := exec.CommandContext(ctx, ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", srcTmp, "-vn", "-c:a", "copy", "-movflags", "+faststart", "-f", "ipod", outTmp)
	if err := cmdCopy.Run(); err != nil {
		_ = os.Remove(outTmp)
		cmdAAC := exec.CommandContext(ctx, ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", srcTmp, "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-f", "ipod", outTmp)
		if err2 := cmdAAC.Run(); err2 != nil {
			call.err = errors.New("FFmpeg 音频转封装失败")
			return "", call.err
		}
	}

	if err := os.Rename(outTmp, target); err != nil {
		call.err = errors.New("写入本地音频缓存失败")
		return "", call.err
	}
	call.path = target
	return target, nil
}
