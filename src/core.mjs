import {lyricIndexAt, lyricStartMs, timelineKeyOf} from './timing.mjs';
import {isBiliQuery} from './bv-source.mjs';

export const QUEUE_ID = 'queue:echo-bili-live';
export const PRESET_LYRIC_FONTS = Object.freeze([
  ['Microsoft YaHei', '微软雅黑'],
  ['SimHei', '黑体'],
  ['HarmonyOS Sans SC', '鸿蒙黑体'],
  ['Noto Sans SC', '思源黑体'],
  ['Arial', 'Arial'],
]);
export const SKIP_POLICIES = Object.freeze([
  ['requester', '主播 / 管理员 / 当前点歌人'],
  ['admin', '仅主播与管理员'],
  ['vote', '投票切歌（满指定人数）'],
  ['all', '所有人可切歌'],
]);

export const DEFAULTS = Object.freeze({
  command: '点歌',
  commandAliases: '',
  accepting: true,
  autoPlay: true,
  resumeBackground: true,
  maxQueue: 30,
  perUser: 5,
  cooldown: 0,
  maxDuration: 900,
  blacklist: '',
  admins: '',
  blockedUsers: '',
  skipPolicy: 'requester',
  skipVoteCount: 3,
  songColor: '#58a1cb',
  songBackground: '#365f6a',
  songAccent: '#08649f',
  songAutoColor: true,
  songHideOnPause: false,
  songRequestNotice: true,
  showLyrics: true,
  lyricSize: 30,
  lyricColor: '#52dfa9',
  lyricNextColor: '#b2c2c9',
  lyricAlign: 'center',
  lyricBold: true,
  lyricShadow: true,
  lyricNext: true,
  lyricTranslation: true,
  lyricFont: 'Microsoft YaHei',
  overlayTransparent: true,
});

export function sanitizeFontName(value) {
  if (typeof value !== 'string') return DEFAULTS.lyricFont;
  const cleaned = value.replace(/[\r\n\t;{}'"<>\\]/g, '').trim().slice(0, 64);
  return cleaned || DEFAULTS.lyricFont;
}

export function settingsOf(input = {}) {
  const out = {...DEFAULTS};
  const boolKeys = [
    'accepting', 'autoPlay', 'resumeBackground', 'showLyrics',
    'lyricBold', 'lyricShadow', 'lyricNext', 'lyricTranslation',
    'overlayTransparent', 'songAutoColor', 'songHideOnPause', 'songRequestNotice',
  ];
  for (const key of boolKeys) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  const intRanges = [
    ['maxQueue', 1, 100],
    ['perUser', 1, 20],
    ['cooldown', 0, 3600],
    ['maxDuration', 30, 3600],
    ['skipVoteCount', 2, 20],
    ['lyricSize', 16, 72],
  ];
  for (const [key, min, max] of intRanges) {
    const n = Number(input[key]);
    if (Number.isFinite(n)) out[key] = Math.max(min, Math.min(max, Math.round(n)));
  }
  for (const key of ['blacklist', 'admins', 'blockedUsers']) {
    if (typeof input[key] === 'string') out[key] = input[key].slice(0, 4000);
  }
  if (typeof input.commandAliases === 'string') {
    const aliases = input.commandAliases
      .split(/[\n,，]/)
      .map(s => s.trim())
      .filter(s => s && !/\s/.test(s))
      .map(s => s.slice(0, 12))
      .slice(0, 10);
    out.commandAliases = [...new Set(aliases)].join(', ');
  }
  for (const key of ['lyricColor', 'lyricNextColor', 'songColor', 'songBackground', 'songAccent']) {
    if (/^#[a-f0-9]{6}$/i.test(input[key])) out[key] = input[key];
  }
  if (['left', 'center', 'right'].includes(input.lyricAlign)) out.lyricAlign = input.lyricAlign;
  if (typeof input.lyricFont === 'string') out.lyricFont = sanitizeFontName(input.lyricFont);
  if (['requester', 'admin', 'vote', 'all'].includes(input.skipPolicy)) out.skipPolicy = input.skipPolicy;
  if (typeof input.command === 'string' && input.command.trim() && !/\s/.test(input.command.trim())) {
    out.command = input.command.trim().slice(0, 12);
  }
  return out;
}

export function formatLimitDuration(seconds) {
  const total = Math.max(1, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total} 秒`;
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return rem ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

export function buildRuleSummary(settingsInput = DEFAULTS) {
  const s = settingsOf(settingsInput);
  const cmd = s.command;
  const aliases = s.commandAliases ? s.commandAliases.split(/[\n,，]/).map(x => x.trim()).filter(Boolean) : [];
  const cmdLine = aliases.length ? `${cmd}（别名：${aliases.join(' / ')}）` : cmd;
  const skipDesc = {
    requester: '切歌：仅主播、管理员或当前点歌人发送「切歌」',
    admin: '切歌：仅主播与管理员发送「切歌」',
    vote: `切歌：发送「切歌」发起投票，满 ${s.skipVoteCount} 人自动切歌`,
    all: '切歌：发送「切歌」或「下一首」跳过当前曲目',
  }[s.skipPolicy];
  const limits = [
    `每人最多 ${s.perUser} 首`,
    s.cooldown > 0 ? `冷却 ${s.cooldown} 秒` : '无冷却',
    `单曲最长 ${formatLimitDuration(s.maxDuration)}`,
    `队列上限 ${s.maxQueue} 首`,
  ];
  return [
    `【直播间点歌规则】`,
    `• 搜歌点播：${cmdLine} 歌名 歌手（例：${cmd} 七里香 周杰伦）`,
    `• B站视频点播：${cmd} BV号 / 视频链接 / b23短链（支持分P）`,
    `• 撤回点歌：发送「取消点歌」撤回最近一首，或「取消全部点歌」`,
    `• ${skipDesc}`,
    `• 限制说明：${limits.join(' · ')}`,
  ].join('\n');
}

const AUDIO_EXT_RE = /\.(?:mp3|flac|wav|m4a|aac|ogg|opus|wma|ape|aiff?|alac)\s*$/i;
export function displayTitle(song) {
  const title = typeof song === 'string' ? song : String(song?.title || song?.name || '');
  return title.replace(AUDIO_EXT_RE, '').trim();
}

const TRAD_OR_JP_KANJI = /[夢籠紅蓮華東側櫻桜聴黒変帰発駅広図楽聲風雲愛時無開門間關見語話誰遠連過運達還邊長閃電頭顏願飛魚鳥鳴點齊龍劍戰鐵鏡鐘燈螢葉戀涙淚記憶終響暁曉銀殘絵繪畫劇詩謳軌跡陽蛍萬與專嚴麗舉義樂鄉書買亂亞親從來優兒興軍農決凍涼減幾鳳凱擊創別動勢勵區醫單賣衛卻壓參雙發變敘嘆聽啟國圍園圓圖團聖場壞塊堅報壯壽夾奪奮獎奧婦學寧實審寫寬寶尋對導爾塵嘗層屬島嶺巖幣師帳帶廣慶庫應廟廢異棄張強彈歸錄總態懷懸戲損搖擔據擴擾攝擺敗敵數斷舊會條楊傑構業榮樓標樹橋機橫歡歲歷殺殼毀畢氣漢湯溫滅滿漁漸潔潛潤澤濃濟濤濱煙煩燒熱營燦燭爐爭為爺牆獨獄獸獻環現當監盤眾睜矯磚碩確碼礙礦禮禱禍祿離種稱穀積穩穫競筆築簡簽簾籃籌約級紀緯純紙紛線組細織絆結絕給統絲經綜綠維綱網緊緒締緣編緩練縛縣縮縱績繞繳續羅罰罷罵習聯聰職肅脅脈腳脫臉臘臟臨臺艦艱艷藝節範蓋藍藥蘆蘇蘋處虛號虧蟲蝕補裝裏製複襲觀規視覽覺計訂認討讓講許論設訪證評識訴詞譯誠誕詢該詳誤說請諸諾讀課調談誼謀謂謎謝謹謠護譽貝負財貢貧貨販貪貫責貯貴貸費貼貿賀賊資賓賜賞賠賢賦質賬賭賴賺賽贈贊贏趙趕趨躍車軒軟較載輔輕輛輝輩輪輯輸轉轟辦辭這進違遲遊遙遜遞適選遺邁鄰釋閉問閒閏鬧閥閣閱闊闌鬱鮮鯉鯨鴉鴻鵝鶴鷹麥麵黃黨齋齒龜]/;
const KEEP_PAREN_EN = /\b(?:ver(?:sion)?|live|remix|mix|edit|acoustic|instrumental|off\s*vocal|inst\.?|karaoke|tv\s*size|short|full|studio|album|single|demo|remaster(?:ed)?|reprise|cover|arrange(?:ment)?|bootleg|extended|unplugged|orchestra|piano|guitar|band|feat\.?|ft\.?|ost|op|ed|bgm|pv|mv|cm|intro|outro|interlude|bonus|track|deluxe|special|session|concert|tour|encore|medley|duet|solo|choir|acapella|a\s*cappella|vip|club|dub|radio|original|official)\b/i;
const KEEP_PAREN_ZH = /(?:[《》]|版|版本|伴奏|纯音乐|消音|和声|现场|演唱会|音乐节|巡演|不插电|翻唱|重制|重置|重录|混音|改编|编曲|合集|串烧|合唱|独唱|对唱|清唱|钢琴|吉他|交响|管弦|原声带?|原唱|试听|完整|精简|短版|加长|剧场版|动画版|电影版|游戏版|电视版|主题曲|片头曲|片尾曲|插曲|印象曲|角色歌|推广曲|宣传曲|片中曲|配乐|国语|粤语|日语|日文|英语|英文|韩语|韩文|中文|闽南语|台语|方言|铃声|彩铃|朗诵|念白|口白|剧情|对话|合作|联动)/;

export function songWidgetTitle(track) {
  if (!track) return '';
  const normKey = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[、,，/&×＋+]+/g, ' ').replace(/\s+/g, ' ').trim();
  const splitArtists = s => String(s || '').split(/[、,，/&×＋+]/).map(x => normKey(x)).filter(Boolean);
  const artistNames = new Set();
  const artistTokens = new Set();
  const addArtist = s => {
    const n = normKey(s);
    if (!n || n === '未知歌手') return;
    artistNames.add(n);
    for (const t of splitArtists(s)) artistTokens.add(t);
  };
  if (typeof track === 'object') {
    addArtist(track.artist);
    addArtist(track.embeddedMetadata?.artist);
    for (const item of [track.artists, track.singers]) {
      if (!Array.isArray(item)) continue;
      const joined = item.map(a => typeof a === 'string' ? a : a?.name).filter(Boolean);
      if (joined.length) addArtist(joined.join('、'));
      for (const a of joined) addArtist(a);
    }
  }
  const stripArtistPrefix = text => {
    const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(text);
    if (!m) return text;
    const prefix = normKey(m[1]), rest = m[2].trim();
    if (!rest) return text;
    if (artistNames.has(prefix)) return rest;
    const pTokens = splitArtists(m[1]);
    if (pTokens.length && artistTokens.size && pTokens.every(t => artistTokens.has(t))) return rest;
    return text;
  };
  const isForeign = base => {
    if (/[\u3040-\u30ff\u31f0-\u31ff\uac00-\ud7af\u0400-\u04ff『』「」]/.test(base)) return true;
    if (/[A-Za-z]/.test(base) && !/[\u4e00-\u9fff]/.test(base)) return true;
    if (TRAD_OR_JP_KANJI.test(base)) return true;
    if (typeof track === 'object') {
      const primaryArtist = String(track.artist || '').trim();
      const s = primaryArtist && primaryArtist !== '未知歌手' ? primaryArtist : String(track.embeddedMetadata?.artist || '').trim();
      if (s && s !== '未知歌手') {
        if (/[\u3040-\u30ff\u31f0-\u31ff\uac00-\ud7af]/.test(s)) return true;
        if (/[A-Za-z]/.test(s) && !/[\u4e00-\u9fff]/.test(s)) return true;
        if (TRAD_OR_JP_KANJI.test(s)) return true;
      }
    }
    return false;
  };
  const isKeepParen = inner => {
    const t = inner.trim();
    if (!t || !/[\u4e00-\u9fff]/.test(t)) return true;
    if (KEEP_PAREN_EN.test(t) || KEEP_PAREN_ZH.test(t)) return true;
    if (/(?:^|[^\d])(?:19|20)\d{2}(?:[^\d]|$)/.test(t)) return true;
    const nk = normKey(t);
    if (artistNames.has(nk) || artistTokens.has(nk)) return true;
    return false;
  };
  const cleanTitle = raw => {
    const extStripped = displayTitle(raw);
    if (!extStripped) return '';
    const noArtist = stripArtistPrefix(extStripped);
    let rest = noArtist;
    const groups = [];
    while (true) {
      const m = /^(.*?)(\s*)([(\（])([^()\（\）]+)[)\）]\s*$/.exec(rest);
      if (!m) break;
      const before = m[1].trimEnd();
      if (!before) break;
      groups.unshift({open: m[3], inner: m[4], close: m[3] === '（' ? '）' : ')'});
      rest = before;
    }
    if (!groups.length) return noArtist;
    const foreign = isForeign(rest);
    const baseKey = normKey(rest);
    const kept = groups.filter(g => {
      if (normKey(g.inner) === baseKey) return false;
      return !foreign || isKeepParen(g.inner);
    });
    const joined = kept.length ? rest + ' ' + kept.map(g => g.open + g.inner + g.close).join(' ') : rest;
    return joined.trim() || noArtist;
  };
  if (typeof track === 'string') return cleanTitle(track);
  const rawName = String(track.name || '').trim();
  const rawTitle = String(track.title || '').trim();
  const primaryRaw = rawName || rawTitle;
  const isUnorganized = !primaryRaw || primaryRaw === '未知歌曲' || AUDIO_EXT_RE.test(primaryRaw);
  if (isUnorganized) {
    const embedded = displayTitle(track.embeddedMetadata?.title || '');
    if (embedded) return cleanTitle(embedded);
  }
  const name = displayTitle(rawName);
  const title = displayTitle(rawTitle);
  if (name && title && name !== title) {
    const strippedTitle = stripArtistPrefix(title);
    if (strippedTitle === name || (stripArtistPrefix(name) === name && strippedTitle !== title)) return cleanTitle(name);
  }
  return cleanTitle(name || title);
}

export function displaySong(song) {
  let title = displayTitle(song), artist = String(song?.artist || '');
  const fileParts = /^(.+?) - (.+)$/.exec(title);
  if (fileParts && (!artist || artist === '未知歌手')) artist = fileParts[1];
  if (fileParts && fileParts[1] === artist) title = fileParts[2];
  const artists = artist && artist !== '未知歌手'
    ? artist.split(/、|,|\//).map(name => ({name: name.trim()})).filter(a => a.name)
    : song?.artists;
  return {...song, title, name: title, artist: artist || '未知歌手', artists, singers: artists || song?.singers};
}

export function mapSong(row) {
  const hash = String(row?.FileHash || row?.hash || '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(hash)) return null;
  const artist = String(row.SingerName || row.singername || row.author_name || '未知歌手');
  let title = String(row.SongName || row.songname || row.FileName || row.filename || row.name || '未知歌曲');
  if (title.startsWith(artist + ' - ')) title = title.slice(artist.length + 3);
  const cover = String(row.Image || row.image || row.img || row.album_sizable_cover || row.trans_param?.union_cover || '')
    .replaceAll('{size}', '400').replace(/^http:/, 'https:');
  const id = String(row.MixSongID || row.mixsongid || row.AlbumAudioID || row.album_audio_id || hash);
  const duration = Number(row.Duration ?? row.duration ?? (row.timelength ? row.timelength / 1000 : 0));
  const album = String(row.AlbumName || row.album_name || row.albumname || '');
  const artists = artist.split(/、|,|\//).map(name => ({name: name.trim()})).filter(x => x.name);
  return {
    id, hash, title, name: title, artist, artists, singers: artists, album, albumName: album,
    albumId: String(row.AlbumID || row.AlbumId || row.album_id || ''), albumAudioId: id,
    mixSongId: Number(row.MixSongID || row.mixsongid || row.AlbumAudioID || row.album_audio_id || 0),
    duration: Number.isFinite(duration) ? duration : 0, cover, coverUrl: cover, audioUrl: '',
    playlistSort: row.PlaylistSort != null && Number.isFinite(Number(row.PlaylistSort)) ? Number(row.PlaylistSort) : undefined,
    privilege: row.AlbumPrivilege ?? row.privilege, payType: row.PayType ?? row.pay_type, oldCpy: row.OldCpy ?? row.old_cpy,
  };
}

export function searchRows(body) {
  if (body?.body) body = body.body;
  if (!body || Number(body.status ?? 1) === 0 || Number(body.error_code ?? body.errcode ?? 0) !== 0) {
    throw new Error(String(body?.msg || body?.message || 'EchoMusic 搜索失败'));
  }
  const rows = body.data?.lists || body.data?.info || body.lists || [];
  if (!Array.isArray(rows)) throw new Error('EchoMusic 搜索响应格式异常');
  return rows.map(mapSong).filter(Boolean);
}

const words = text => String(text).normalize('NFKC').trim().toLowerCase();
const list = text => String(text || '').split(/[\n,，]/).map(words).filter(Boolean);
const bvHash = text => {
  const out = [];
  for (const seed of [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35]) {
    let h = seed >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out.push(h.toString(16).padStart(8, '0'));
  }
  return out.join('');
};

export function initialState(saved = {}) {
  return {
    settings: settingsOf(saved.settings),
    pending: Array.isArray(saved.pending) ? saved.pending.filter(r => r?.song?.hash && r.viewer?.id).slice(0, 100) : [],
    active: null,
    history: Array.isArray(saved.history) ? saved.history.slice(0, 80) : [],
    logs: [],
    requestNotices: [],
    searching: '',
    background: null,
    savedMode: null,
    successes: 0,
    received: 0,
    ready: false,
    helper: {phase: 'offline', connected: false},
    lyric: {trackId: null, lines: [], currentIndex: -1, isLoading: false},
    error: '',
    connection: {service: '', appId: '', room: '', mode: '', hasRoom: false, hasIdentity: false},
    componentBusy: false,
  };
}

export function lyricTimeline(snapshot, track) {
  const identity = String(snapshot?.trackId || '');
  if (!identity || ![track?.hash, track?.id].filter(Boolean).map(String).includes(identity)) {
    return {key: 'empty', trackId: null, offsetMs: 0, lines: []};
  }
  const rows = Array.isArray(snapshot.lines) ? snapshot.lines : [];
  const offsetMs = Number(snapshot.timeOffset) || 0;
  const key = timelineKeyOf(identity, rows, offsetMs);
  return {
    key,
    trackId: identity,
    offsetMs,
    lines: rows.map(line => ({
      time: lyricStartMs(line) / 1000,
      text: String(line.text || ''),
      translated: String(line.translated || ''),
    })),
  };
}

export function lyricView(snapshot, track, time, {includeTimeline = true} = {}) {
  const identity = String(snapshot?.trackId || '');
  if (!identity || ![track?.hash, track?.id].filter(Boolean).map(String).includes(identity)) {
    return {current: '', next: '', translation: '', available: false, loading: false, timelineKey: 'empty', offsetMs: 0};
  }
  const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
  const offsetMs = Number(snapshot.timeOffset) || 0;
  const index = Number.isFinite(time) ? lyricIndexAt(lines, time, offsetMs) : Number(snapshot.currentIndex ?? -1);
  const line = index >= 0 ? lines[index] : null;
  const timelineKey = timelineKeyOf(identity, lines, offsetMs);
  const view = {
    current: String(line?.text || ''),
    next: String(lines[index + 1]?.text || ''),
    translation: String(line?.translated || ''),
    available: lines.length > 0,
    loading: !!snapshot.isLoading,
    timelineKey,
    offsetMs,
  };
  if (includeTimeline) {
    view.timeline = {
      key: timelineKey,
      trackId: identity,
      offsetMs,
      lines: lines.map(row => ({
        time: lyricStartMs(row) / 1000,
        text: String(row.text || ''),
        translated: String(row.translated || ''),
      })),
    };
  }
  return view;
}

export class LiveController {
  constructor(host, state = initialState(), now = () => Date.now()) {
    this.host = host;
    this.state = state;
    this.now = now;
    this.tail = Promise.resolve();
    this.inflight = 0;
    this.seq = 0;
    this.seen = new Map();
    this.cooldowns = new Map();
    this.attempts = new Map();
    this.skipVotes = new Set();
    this.skipVoteTrackId = '';
    this.disposed = false;
  }

  serial(fn) {
    const next = this.tail.then(() => {
      if (!this.disposed) return fn();
    });
    this.tail = next.catch(e => {
      this.log('error', e?.message || '操作失败');
    });
    return next;
  }

  changed() {
    this.host.changed?.(this.state);
  }

  log(kind, text, viewer = '') {
    this.state.logs.unshift({at: this.now(), kind, text: String(text).slice(0, 220), viewer});
    this.state.logs.splice(80);
    this.changed();
  }

  resetSkipVotes(trackId = '') {
    this.skipVotes.clear();
    this.skipVoteTrackId = trackId;
  }

  pruneNotices() {
    const now = this.now();
    if (!Array.isArray(this.state.requestNotices)) this.state.requestNotices = [];
    this.state.requestNotices = this.state.requestNotices.filter(n => n.expiresAt > now).slice(-12);
    return this.state.requestNotices;
  }

  pushNotice(song, viewer) {
    const at = this.now();
    this.pruneNotices();
    this.state.requestNotices.push({
      id: `n${at.toString(36)}-${++this.seq}`,
      title: displayTitle(song),
      artist: String(song.artist || ''),
      viewer: viewer.name,
      at,
      expiresAt: at + 15000,
    });
    if (this.state.requestNotices.length > 12) {
      this.state.requestNotices.splice(0, this.state.requestNotices.length - 12);
    }
  }

  save() {
    return {
      settings: {...this.state.settings},
      pending: this.state.pending.map(r => ({...r})),
      history: this.state.history.slice(0, 80),
      active: this.state.active,
      background: this.state.background,
      savedMode: this.state.savedMode,
    };
  }

  mirror() {
    this.host.mirror([...(this.state.active ? [this.state.active.song] : []), ...this.state.pending.map(r => r.song)]);
  }

  userIsAdmin(m) {
    if (m?.anchor === true) return true;
    const uid = words(m?.uid || '');
    const openId = words(m?.openId || '');
    return list(this.state.settings.admins).some(x => (uid && x === uid) || (openId && x === openId));
  }

  userIsBlocked(m) {
    if (m?.source === 'local-test' || this.userIsAdmin(m)) return false;
    const uid = words(m?.uid || '');
    const openId = words(m?.openId || '');
    return list(this.state.settings.blockedUsers).some(x => (uid && x === uid) || (openId && x === openId));
  }

  enqueue(song, viewer) {
    const request = {id: `r${this.now().toString(36)}-${++this.seq}`, song, viewer, addedAt: this.now()};
    this.state.pending.push(request);
    this.cooldowns.set(viewer.id, this.now());
    this.state.successes++;
    this.pushNotice(song, viewer);
    this.mirror();
    this.log('accepted', `已加入队列：${song.title} · ${song.artist}`, viewer.name);
    return request;
  }

  accept(message) {
    const text = String(message?.text || '').normalize('NFKC').trim();
    const aliases = this.state.settings.commandAliases
      ? this.state.settings.commandAliases.split(/[\n,，]/).map(s => s.trim()).filter(Boolean)
      : [];
    const commands = [...new Set([this.state.settings.command, ...aliases])];
    const prefix = commands.find(c => text.startsWith(c) && /^\s/.test(text.slice(c.length)));
    const bvPrefix = ['点BV', '点视频', '点B站视频'].find(
      c => text.toLowerCase().startsWith(c.toLowerCase()) && (text.length === c.length || /^\s/.test(text.slice(c.length)))
    );
    const isSkip = /^(切歌|下一首|跳过|skip)[!！。.\s]*$/i.test(text);
    const isCancelAll = /^(取消全部点歌|撤回全部点歌|清空我的点歌)[!！。.\s]*$/i.test(text);
    const isCancel = !isCancelAll && /^(取消点歌|撤回点歌|取消点播)[!！。.\s]*$/i.test(text);
    const query = prefix ? text.slice(prefix.length).trim().slice(0, 300) : '';
    const bvInput = bvPrefix ? text.slice(bvPrefix.length).trim() : (prefix && isBiliQuery(query) ? query : '');
    if (!prefix && !isSkip && !bvPrefix && !isCancel && !isCancelAll) return Promise.resolve({ignored: true});
    if (this.inflight >= 100) {
      this.log('rejected', '点歌处理繁忙，请稍后再试');
      return Promise.resolve({ok: false});
    }
    this.inflight++;
    return this.serial(async () => {
      const m = message || {};
      const id = String(m.id || '');
      if (id && this.seen.has(id)) return {duplicate: true};
      if (id) {
        this.seen.set(id, this.now());
        if (this.seen.size > 1000) this.seen.delete(this.seen.keys().next().value);
      }
      const viewer = {id: String(m.openId || m.uid || ''), name: String(m.name || '观众').slice(0, 80)};
      const reject = reason => {
        this.log('rejected', reason, viewer.name);
        return {ok: false, error: reason};
      };
      const isLocalTest = m.source === 'local-test';
      const isAdmin = isLocalTest || this.userIsAdmin(m);
      const s = this.state.settings;

      if (m.time && this.now() - Number(m.time) * 1000 > 120000) return reject('已忽略过期弹幕');
      if (!viewer.id) return reject('未取得观众身份，无法处理指令');
      if (this.userIsBlocked(m)) return reject('该用户已被加入点歌黑名单');

      if (isCancel || isCancelAll) {
        let removedCount = 0;
        let lastTitle = '';
        for (let i = this.state.pending.length - 1; i >= 0; i--) {
          if (this.state.pending[i].viewer.id === viewer.id) {
            const [item] = this.state.pending.splice(i, 1);
            this.history(item, 'removed');
            lastTitle = displayTitle(item.song);
            removedCount++;
            if (!isCancelAll) break;
          }
        }
        if (!removedCount) return reject('待播队列中没有你点的歌曲');
        this.mirror();
        this.log('control', removedCount === 1 ? `已撤回点歌：${lastTitle}` : `已撤回全部 ${removedCount} 首点歌`, viewer.name);
        this.changed();
        return {ok: true, canceled: removedCount};
      }

      if (isSkip) {
        if (!this.state.active && !this.state.pending.length) return reject('当前没有可切歌的歌曲');
        if (!isAdmin) {
          if (!s.accepting) return reject('当前暂停接收点歌与切歌');
          if (s.skipPolicy === 'admin') {
            return reject('仅主播与管理员可切歌');
          }
          if (s.skipPolicy === 'requester') {
            const isRequester = Boolean(this.state.active && this.state.active.viewer.id === viewer.id);
            if (!isRequester) return reject('仅主播、管理员或当前点歌人可切歌');
          }
          const attempt = this.attempts.get(viewer.id);
          if (attempt !== undefined && this.now() - attempt < 3000) return reject('操作太快，请稍后再试');
          this.attempts.set(viewer.id, this.now());

          if (s.skipPolicy === 'vote') {
            const trackKey = this.state.active?.id || this.state.pending[0]?.id || '';
            if (this.skipVoteTrackId !== trackKey) this.resetSkipVotes(trackKey);
            if (this.skipVotes.has(viewer.id)) {
              return reject(`你已投票切歌（${this.skipVotes.size}/${s.skipVoteCount}）`);
            }
            this.skipVotes.add(viewer.id);
            if (this.skipVotes.size < s.skipVoteCount) {
              this.log('control', `投票切歌（${this.skipVotes.size}/${s.skipVoteCount}）`, viewer.name);
              return {ok: true, voted: true, votes: this.skipVotes.size, needed: s.skipVoteCount};
            }
          }
        }
        await this.skipNow();
        return {ok: true};
      }

      this.state.received++;
      if (!s.accepting) return reject('当前暂停接收点歌');
      if (this.state.pending.length >= s.maxQueue) return reject('点歌队列已满');
      const userCount = this.state.pending.filter(r => r.viewer.id === viewer.id).length + (this.state.active?.viewer.id === viewer.id ? 1 : 0);
      if ((!isAdmin || isLocalTest) && userCount >= s.perUser) return reject(`每人最多保留 ${s.perUser} 首待播歌曲`);
      if (!isLocalTest && !this.userIsAdmin(m)) {
        const last = this.cooldowns.get(viewer.id);
        if (last !== undefined && this.now() - last < s.cooldown * 1000) {
          return reject(`点歌冷却中，请等待 ${Math.ceil((s.cooldown * 1000 - this.now() + last) / 1000)} 秒`);
        }
        const attempt = this.attempts.get(viewer.id);
        if (attempt !== undefined && this.now() - attempt < 3000) return reject('操作太快，请稍后再试');
      }

      if (bvInput) {
        const input = bvInput;
        if (!input) return reject('请在「点歌」后填写 BV 号或视频链接');
        this.attempts.set(viewer.id, this.now());
        this.state.searching = 'B站视频 ' + input;
        this.changed();
        let info;
        try {
          info = await this.host.resolveBV(input);
        } catch (e) {
          return reject(e?.message || 'B站视频解析失败');
        } finally {
          this.state.searching = '';
          this.changed();
        }
        if (!info?.audioUrl) return reject('没有解析到可播放的视频音频');
        if (Number(info.duration) > s.maxDuration) {
          return reject(`视频超过 ${formatLimitDuration(s.maxDuration)} 限制`);
        }
        if (list(s.blacklist).some(w => words(String(info.title || '') + ' ' + String(info.artist || '')).includes(w))) {
          return reject('这个视频暂不接受点播');
        }
        const dedupKey = info.bvid ? (info.cid ? `${info.bvid}:${info.cid}` : info.bvid) : input;
        const hash = bvHash(dedupKey);
        if (this.state.active?.song.hash === hash || this.state.pending.some(r => r.song.hash === hash)) {
          return reject('这个视频已在点歌队列中');
        }
        const title = String(info.title || 'B站视频').slice(0, 200);
        const artist = String(info.artist || 'B站视频').slice(0, 120);
        const sourceId = String(info.bvid || hash);
        const trackId = info.cid && info.page > 1 ? `bili:${sourceId}:p${info.page}` : `bili:${sourceId}`;
        const song = {
          id: trackId, hash, title, name: title, artist, artists: [{name: artist}], singers: [{name: artist}],
          album: 'B站视频', albumName: 'B站视频', duration: Number(info.duration) || 0,
          cover: String(info.cover || ''), coverUrl: String(info.cover || ''),
          audioUrl: String(info.audioUrl), source: 'bilibili',
          pluginSource: 'bili-live-requests/bilibili', sourceId,
          bvid: String(info.bvid || ''), cid: Number(info.cid) || 0, biliPage: info.page,
          privilege: 0, payType: 0, oldCpy: 1,
        };
        const request = this.enqueue(song, viewer);
        if (!this.state.active && s.autoPlay && !this.host.isPlaying()) await this.begin();
        this.changed();
        return {ok: true, requestId: request.id, song: {title, artist}};
      }

      if (!query) return reject('请在指令后填写歌名');
      if (list(s.blacklist).some(w => words(query).includes(w))) return reject('这首歌暂不接受点播');
      this.attempts.set(viewer.id, this.now());
      this.state.searching = query;
      this.changed();
      let songs;
      try {
        songs = await this.host.search(query);
      } catch (e) {
        return reject(e?.message || '搜歌失败，请稍后再试');
      } finally {
        this.state.searching = '';
        this.changed();
      }
      const song = songs.find(x => x.hash && x.privilege !== 40 && !(x.privilege === 5 && x.oldCpy !== 1));
      if (!song) return reject('没有找到可播放的歌曲，请补充歌手后重试');
      if (song.duration > s.maxDuration) return reject(`歌曲超过 ${formatLimitDuration(s.maxDuration)} 限制`);
      if (list(s.blacklist).some(w => words(song.title + ' ' + song.artist).includes(w))) return reject('这首歌暂不接受点播');
      if (this.state.active?.song.hash === song.hash || this.state.pending.some(r => r.song.hash === song.hash)) {
        return reject('这首歌已在点歌队列中');
      }
      const request = this.enqueue(song, viewer);
      if (!this.state.active && s.autoPlay && !this.host.isPlaying()) await this.begin();
      this.changed();
      return {ok: true, requestId: request.id, song: {title: song.title, artist: song.artist}};
    }).finally(() => {
      this.inflight--;
    });
  }

  async begin() {
    if (this.state.active || !this.state.pending.length) return;
    if (!this.state.background) this.state.background = this.host.captureBackground();
    if (!this.state.savedMode) this.state.savedMode = this.host.mode();
    let tries = 0;
    while (!this.state.active && this.state.pending.length && tries++ < 3) {
      const current = this.state.pending.shift();
      this.state.active = current;
      current.startedAt = this.now();
      this.resetSkipVotes(current.id);
      this.mirror();
      this.changed();
      try {
        const ok = await this.host.play(current.song, [current.song, ...this.state.pending.map(r => r.song)]);
        if (ok === false) throw new Error('EchoMusic 未能播放这首歌曲');
        this.log('playing', `正在播放：${current.song.title}`, current.viewer.name);
        return;
      } catch (e) {
        this.history(current, 'failed');
        this.state.active = null;
        this.resetSkipVotes();
        this.log('error', `${current.song.title}：${e?.message || '播放失败'}`);
        this.mirror();
      }
    }
    if (!this.state.active && !this.state.pending.length) await this.release();
    else if (!this.state.active) this.log('error', '连续播放失败，请检查 EchoMusic 登录状态后点击开始播放');
  }

  history(request, result) {
    if (!request) return;
    this.state.history.unshift({...request, result, finishedAt: this.now()});
    this.state.history.splice(80);
  }

  async release() {
    const background = this.state.background;
    const mode = this.state.savedMode || background?.mode;
    this.state.background = null;
    this.state.savedMode = null;
    this.state.active = null;
    this.resetSkipVotes();
    this.mirror();
    if (mode) this.host.restoreMode(mode);
    if (background && this.state.settings.resumeBackground) await this.host.restoreBackground(background);
    this.changed();
  }

  start() {
    return this.serial(() => this.begin());
  }

  async skipNow() {
    if (!this.state.active && !this.state.pending.length) {
      this.log('control', '当前没有可切歌的歌曲');
      return;
    }
    this.resetSkipVotes();
    if (this.state.active) {
      this.history(this.state.active, 'skipped');
      this.state.active = null;
    } else if (!this.state.background && !this.host.ownsQueue()) {
      this.state.background = this.host.captureAfterEnd?.() ?? this.host.captureBackground?.() ?? null;
    }
    if (this.state.pending.length) await this.begin();
    else {
      await this.host.stopOwned?.();
      await this.release();
    }
    this.log('control', '已切换到下一首');
  }

  skip() {
    return this.serial(() => this.skipNow());
  }

  handlesPlayerNext() {
    if (this.state.active && this.host.ownsQueue()) return true;
    return Boolean(!this.state.active && this.state.pending.length &&
      this.state.settings.autoPlay && !this.host.ownsQueue());
  }

  skipFromPlayer(fallback) {
    return this.serial(() => this.handlesPlayerNext() ? this.skipNow() : fallback());
  }

  remove(id) {
    return this.serial(() => {
      const i = this.state.pending.findIndex(r => r.id === id);
      if (i < 0) return;
      const r = this.state.pending.splice(i, 1)[0];
      this.history(r, 'removed');
      this.mirror();
      this.changed();
    });
  }

  top(id) {
    return this.serial(() => {
      const i = this.state.pending.findIndex(r => r.id === id);
      if (i > 0) {
        this.state.pending.unshift(this.state.pending.splice(i, 1)[0]);
        this.mirror();
        this.changed();
      }
    });
  }

  move(id, delta) {
    return this.serial(() => {
      const i = this.state.pending.findIndex(r => r.id === id);
      const target = i + Number(delta || 0);
      if (i < 0 || target < 0 || target >= this.state.pending.length || target === i) return;
      const [item] = this.state.pending.splice(i, 1);
      this.state.pending.splice(target, 0, item);
      this.mirror();
      this.changed();
    });
  }

  playNow(id) {
    return this.serial(async () => {
      const i = this.state.pending.findIndex(r => r.id === id);
      if (i < 0) return;
      if (i > 0) this.state.pending.unshift(this.state.pending.splice(i, 1)[0]);
      this.resetSkipVotes();
      if (this.state.active) {
        this.history(this.state.active, 'skipped');
        this.state.active = null;
      } else if (!this.state.background && !this.host.ownsQueue()) {
        this.state.background = this.host.captureBackground?.() ?? null;
      }
      await this.begin();
    });
  }

  clear() {
    return this.serial(() => {
      for (const r of this.state.pending) this.history(r, 'removed');
      this.state.pending.splice(0);
      this.mirror();
      this.changed();
    });
  }

  observeTrack(track) {
    return this.serial(async () => {
      const hash = String(track?.hash || '').toLowerCase();
      if (!hash) return;
      if (this.state.active?.song.hash === hash) return;
      const i = this.state.pending.findIndex(r => r.song.hash === hash);
      if (i >= 0 && this.host.ownsQueue()) {
        this.history(this.state.active, 'played');
        this.state.active = this.state.pending.splice(i, 1)[0];
        this.state.active.startedAt = this.now();
        this.resetSkipVotes(this.state.active.id);
        this.mirror();
        this.log('playing', `正在播放：${this.state.active.song.title}`, this.state.active.viewer.name);
      } else if (this.state.active) {
        this.history(this.state.active, 'interrupted');
        this.state.active = null;
        this.state.background = null;
        this.resetSkipVotes();
        if (this.state.savedMode) this.host.restoreMode(this.state.savedMode);
        this.state.savedMode = null;
        this.log('control', '已切换到其它歌曲，待播点歌仍保留');
      }
      this.changed();
    });
  }

  ended(track) {
    return this.serial(async () => {
      const hash = String(track?.hash || '').toLowerCase();
      if (this.state.active && this.state.active.song.hash === hash) {
        if (this.state.pending.length) {
          if (!this.host.isPlaying()) {
            this.history(this.state.active, 'played');
            this.state.active = null;
            this.resetSkipVotes();
            await this.begin();
          }
        } else {
          this.history(this.state.active, 'played');
          await this.release();
        }
      } else if (!this.state.active && this.state.pending.length && this.state.settings.autoPlay) {
        if (hash && this.host.currentHash() && this.host.currentHash() !== hash && this.host.isPlaying()) return;
        this.state.background = this.host.captureAfterEnd(track);
        await this.begin();
      }
    });
  }

  failed(track) {
    return this.serial(async () => {
      if (!this.state.active || this.state.active.song.hash !== String(track?.hash || '').toLowerCase()) return;
      if (this.host.currentHash() !== this.state.active.song.hash) return;
      this.history(this.state.active, 'failed');
      this.log('error', `${this.state.active.song.title} 播放失败，已跳过`);
      this.state.active = null;
      this.resetSkipVotes();
      if (this.state.pending.length) await this.begin();
      else await this.release();
    });
  }

  updateSettings(values) {
    this.state.settings = settingsOf({...this.state.settings, ...values});
    this.changed();
  }
}
