const BILI_API_TIMEOUT_MS = 4500;
const BILI_VIDEO_URL_RE = /(?:https?:\/\/)?(?:[\w-]+\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]{10}|av\d{1,20})([^\s<>()[\]{}【】（）"'，。！？]*)/i;
const BILI_SHORT_URL_RE = /(?:https?:\/\/)?(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z_-]{4,32}/i;
const BILI_BV_TOKEN_RE = /(?<![A-Za-z0-9])(BV[0-9A-Za-z]{10})(?![A-Za-z0-9])(?:[\s\]】）)"'/]*(?:\?p=|p)(\d{1,4})(?![A-Za-z0-9]))?/i;
const BILI_AV_TOKEN_RE = /(?<![A-Za-z0-9])av(\d{1,20})(?![A-Za-z0-9])(?:[\s\]】）)"'/]*(?:\?p=|p)(\d{1,4})(?![A-Za-z0-9]))?/i;

function safePage(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 9999 ? num : 1;
}

export function extractBiliShortUrl(input) {
  const text = String(input || '').trim();
  const match = BILI_SHORT_URL_RE.exec(text);
  if (!match) return null;
  const raw = match[0];
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

export function parseBiliVideo(input) {
  const text = String(input || '').trim();
  if (!text) return null;

  const urlMatch = BILI_VIDEO_URL_RE.exec(text);
  if (urlMatch) {
    const [, idRaw, suffix = ''] = urlMatch;
    let part = null;
    try {
      const parsed = new URL(`https://www.bilibili.com/video/${idRaw}${suffix}`);
      part = parsed.searchParams.get('p');
    } catch {
      const pMatch = /[?&]p=(\d{1,4})\b/i.exec(suffix);
      part = pMatch ? pMatch[1] : null;
    }
    const bv = /^BV/i.test(idRaw);
    const id = bv ? 'BV' + idRaw.slice(2) : idRaw.slice(2);
    return {params: bv ? {bvid: id} : {aid: id}, page: safePage(part)};
  }

  const bvMatch = BILI_BV_TOKEN_RE.exec(text);
  if (bvMatch) {
    const id = 'BV' + bvMatch[1].slice(2);
    return {params: {bvid: id}, page: safePage(bvMatch[2])};
  }

  const avMatch = BILI_AV_TOKEN_RE.exec(text);
  if (avMatch) {
    return {params: {aid: avMatch[1]}, page: safePage(avMatch[2])};
  }

  return null;
}

export function isBiliQuery(input) {
  return Boolean(parseBiliVideo(input) || extractBiliShortUrl(input));
}

function biliCdnRank(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (u.port && u.port !== '443') return 2;
    if (host.includes('mcdn') || /(?:^|\.)(?:mountaintoys\.cn|szbdyd\.com)$/.test(host)) return 2;
    if (/^(?:upos-|cn-).*\.bilivideo\.com$/.test(host)) return 0;
    return 1;
  } catch {
    return 3;
  }
}

export function preferStableBiliUrls(urls) {
  const unique = [...new Set((Array.isArray(urls) ? urls : []).filter(u => /^https:\/\//i.test(u || '')))];
  return unique
    .map((url, index) => ({url, index, rank: biliCdnRank(url)}))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(item => item.url);
}

export async function resolveBiliDash(request, video, savedCid) {
  const headers = {Referer: 'https://www.bilibili.com/'};
  async function get(path, params) {
    const url = `https://api.bilibili.com${path}?${new URLSearchParams(params)}`;
    const response = await request({url, headers, responseType: 'json', timeoutMs: BILI_API_TIMEOUT_MS});
    if (response.status !== 200 || response.data?.code !== 0) {
      throw new Error(response.data?.message || 'B 站接口暂不可用');
    }
    return response.data.data;
  }

  const view = await get('/x/web-interface/view', video.params);
  const parts = view.pages || [];
  const part = parts.find(item => savedCid && item.cid === Number(savedCid)) ||
    parts.find(item => item.page === video.page);
  const cid = part?.cid ?? (video.page === 1 ? view.cid : null);
  if (!cid) throw new Error('找不到指定的视频分 P');
  const play = await get('/x/player/playurl', {bvid: view.bvid, cid, fnval: 16, fnver: 0});
  const streams = (play.dash?.audio || []).filter(stream =>
    (stream.mimeType ?? stream.mime_type) === 'audio/mp4' && /^mp4a(?:\.|$)/i.test(stream.codecs || '')
  ).sort((a, b) => b.bandwidth - a.bandwidth);
  const audioUrls = [...new Set(streams.flatMap(stream => preferStableBiliUrls([
    stream.baseUrl || stream.base_url,
    ...(stream.backupUrl || stream.backup_url || []),
  ])))];
  return {
    bvid: view.bvid, cid, page: part?.page || 1,
    title: view.title, artist: view.owner?.name, cover: view.pic,
    duration: part?.duration || view.duration, audioUrls, audioUrl: audioUrls[0],
    isDash: Boolean(audioUrls[0]),
  };
}

export function createBiliSource({request, helper, proxyMedia, measure}) {
  return async (input, savedCid) => {
    const text = String(input || '').trim();
    let video = parseBiliVideo(text);
    const shortUrl = video ? null : extractBiliShortUrl(text);
    let info;

    // Expand b23.tv / bili2233.cn short links first so they also take the fast
    // DASH audio-only /media path without invoking FFmpeg.
    if (!video && shortUrl) {
      try {
        const expanded = await helper('/bv/expand', {input: shortUrl}, 6000);
        if (expanded?.bvid) {
          video = {params: {bvid: expanded.bvid}, page: safePage(expanded.page)};
        } else if (expanded?.aid) {
          video = {params: {aid: String(expanded.aid)}, page: safePage(expanded.page)};
        } else if (expanded?.url) {
          video = parseBiliVideo(expanded.url);
        }
      } catch {}
    }

    if (video) {
      try {
        info = await resolveBiliDash(request, video, savedCid);
      } catch {}
    }

    let dash = Boolean(info?.audioUrl && info?.isDash !== false);
    if (!dash) {
      const legacyInput = video?.params?.bvid
        ? (video.page > 1 ? `https://www.bilibili.com/video/${video.params.bvid}/?p=${video.page}` : video.params.bvid)
        : (video?.params?.aid
          ? (video.page > 1 ? `https://www.bilibili.com/video/av${video.params.aid}/?p=${video.page}` : `av${video.params.aid}`)
          : (shortUrl || text));
      try {
        info = await helper('/bv/resolve', {input: legacyInput}, video ? 8000 : 20000);
      } catch (error) {
        if (/ETIMEDOUT|timeout|timed out/i.test(error?.message || '')) {
          throw new Error('B 站音源响应超时，请稍后重试');
        }
        throw error;
      }
      // Helper also prefers DASH audio-only streams; only fall back to /media.m4a
      // when Bilibili genuinely provides no DASH audio stream.
      dash = Boolean(info?.isDash);
    }

    if (!info?.audioUrl) throw new Error('没有解析到视频音频');

    const raw = (info.audioUrls?.length ? info.audioUrls : [info.audioUrl]).map(String);
    const prepared = String(info.preparedUrl || '');
    const ordered = dash ? raw : [
      ...(prepared ? [prepared] : []),
      ...raw.filter(url => url !== prepared && /\.mp4(?:\?|$)/i.test(url)),
      ...raw.filter(url => url !== prepared && !/\.mp4(?:\?|$)/i.test(url)),
    ];
    const proxyUrls = ordered.map(url => proxyMedia(url, dash ? '/media' : '/media.m4a'));
    const resolved = {
      ...info,
      isDash: dash,
      directUrl: ordered[0],
      proxyUrl: proxyUrls[0],
      proxyUrls,
      audioUrl: proxyUrls[0],
    };
    void measure(resolved);
    return resolved;
  };
}
