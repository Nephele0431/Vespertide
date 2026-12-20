import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type {
  AccountProfile,
  BilibiliSourceMode,
  ConfigurableMediaSource,
  LocalPlatformSource,
  LocalPlaybackPolicy,
  MediaSource,
  MediaTrack,
  SearchResultItem,
  SearchSourceFilter,
  TrackVersionTag,
} from '../src/types.ts';
import {
  classifyTrackVersionTag,
  isDurationCompatible,
  searchFoliaStageDetailed,
  stripVersionDecorators,
  triggerFoliaStagePlay,
} from './foliaBridge.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MAINLAND_CHINA_IPS = [
  '218.75.111.114',
  '111.206.176.1',
  '112.12.12.12',
  '119.29.29.29',
  '223.5.5.5',
  '211.161.244.70',
] as const;

export function getChinaMainlandHeaders(): Record<string, string> {
  const ip = MAINLAND_CHINA_IPS[Math.floor(Math.random() * MAINLAND_CHINA_IPS.length)];
  return {
    'X-Real-IP': ip,
    'X-Forwarded-For': ip,
  };
}

const ALLOWED_MEDIA_HOST_SUFFIXES = [
  '.bilivideo.com',
  '.bilivideo.cn',
  '.hdslb.com',
  '.bilibili.com',
  '.biliapi.net',
  '.akamaized.net',
  '.music.126.net',
  '.vod.126.net',
  '.music.163.com',
  'music.163.com',
  '.qq.com',
  '.gtimg.cn',
  '.qqmusic.qq.com',
];

export interface ProviderAuthContext {
  bilibili?: string;
  netease?: string;
  qqmusic?: string;
  folia?: {
    enabled: boolean;
    baseUrl: string;
    token?: string;
  };
}

let cachedBuvid3 = '';
let cachedBuvidAt = 0;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  return false;
}

export function isAllowedProxyUrl(rawUrl: string): { ok: boolean; url?: URL; reason?: string } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, reason: 'Unsupported URL protocol' };
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      return { ok: false, reason: 'Private network hosts are blocked' };
    }
    const host = parsed.hostname.toLowerCase();
    const allowed = ALLOWED_MEDIA_HOST_SUFFIXES.some((suffix) =>
      suffix.startsWith('.') ? host.endsWith(suffix) || host === suffix.slice(1) : host === suffix,
    );
    if (!allowed) {
      return { ok: false, reason: `Host not in allowlist: ${host}` };
    }
    return { ok: true, url: parsed };
  } catch {
    return { ok: false, reason: 'Invalid URL' };
  }
}

export function normalizeCoverUrl(rawUrl?: string): string {
  if (!rawUrl) return '';
  const cleaned = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl.replace(/^http:\/\//i, 'https://');
  if (cleaned.startsWith('/src/assets/')) return cleaned;
  const check = isAllowedProxyUrl(cleaned);
  if (check.ok) {
    return `/api/proxy/image?url=${encodeURIComponent(cleaned)}`;
  }
  return '';
}

function stripHtmlTags(input: string): string {
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function parseDurationText(dur: string | number): number {
  if (typeof dur === 'number') return Math.max(0, Math.round(dur));
  const parts = String(dur)
    .split(':')
    .map((p) => Number(p) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

export async function getBiliBuvidCookie(): Promise<string> {
  if (cachedBuvid3 && Date.now() - cachedBuvidAt < 30 * 60 * 1000) {
    return `buvid3=${cachedBuvid3}`;
  }
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: {
        ...getChinaMainlandHeaders(),
        'User-Agent': UA,
        Referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: { b_3?: string } };
      if (json.data?.b_3) {
        cachedBuvid3 = json.data.b_3;
        cachedBuvidAt = Date.now();
        return `buvid3=${cachedBuvid3}`;
      }
    }
  } catch {
    // fallback synthetic buvid3 format
  }
  return 'buvid3=00000000-0000-0000-0000-000000000000infoc';
}

function buildBiliHeaders(biliCookie?: string): Record<string, string> {
  return {
    ...getChinaMainlandHeaders(),
    'User-Agent': UA,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    ...(biliCookie ? { Cookie: biliCookie } : {}),
  };
}

function buildNetEaseCookieHeader(neteaseCookie?: string): string {
  const cookieMap = new Map<string, string>([
    ['os', 'pc'],
    ['appver', '8.10.90'],
  ]);
  if (neteaseCookie) {
    const trimmed = neteaseCookie.trim();
    const normalized = trimmed.includes('=') ? trimmed : `MUSIC_U=${trimmed}`;
    for (const part of normalized.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key && val) {
        cookieMap.set(key, val);
      }
    }
  }
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function encryptNetEaseEapi(apiPath: string, payload: Record<string, unknown>): string {
  const text = JSON.stringify(payload);
  const message = `nobody${apiPath}use${text}md5forencrypt`;
  const digest = crypto.createHash('md5').update(message).digest('hex');
  const data = `${apiPath}-36cd479b6b5-${text}-36cd479b6b5-${digest}`;
  const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8'), null);
  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()])
    .toString('hex')
    .toUpperCase();
  return `params=${encrypted}`;
}

async function resolveNetEaseAuthenticatedUrl(
  songId: string,
  neteaseCookie?: string,
): Promise<{
  fullUrl?: string;
  trialUrl?: string;
  code?: number;
  fee?: number;
}> {
  const numericId = Number(songId);
  if (!Number.isFinite(numericId) || numericId <= 0) return {};

  const cookieHeader = buildNetEaseCookieHeader(neteaseCookie);
  const apiPath = '/api/song/enhance/player/url/v1';
  const eapiHosts = ['https://interface3.music.163.com', 'https://interface.music.163.com'];
  const levels = ['exhigh', 'standard'] as const;

  let trialUrl: string | undefined;
  let lastCode: number | undefined;
  let lastFee: number | undefined;

  for (const level of levels) {
    const body = encryptNetEaseEapi(apiPath, {
      ids: JSON.stringify([numericId]),
      level,
      encodeType: 'mp3',
      header: JSON.stringify({
        os: 'pc',
        appver: '8.10.90',
        channel: 'netease',
      }),
    });

    for (const host of eapiHosts) {
      try {
        const res = await fetch(`${host}/eapi/song/enhance/player/url/v1`, {
          method: 'POST',
          headers: {
            ...getChinaMainlandHeaders(),
            'User-Agent': UA,
            Referer: 'https://music.163.com/',
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: cookieHeader,
          },
          body,
          signal: AbortSignal.timeout(7000),
        });
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          continue;
        }
        const json = (await res.json()) as {
          code?: number;
          data?: Array<{
            id?: number;
            url?: string | null;
            code?: number;
            fee?: number;
            freeTrialInfo?: { start?: number; end?: number } | null;
          }>;
        };
        const item = json.data?.[0];
        if (!item) continue;
        lastCode = item.code;
        lastFee = item.fee;

        if (item.url && isAllowedProxyUrl(item.url).ok) {
          const isTrial = Boolean(
            item.freeTrialInfo &&
              typeof item.freeTrialInfo.end === 'number' &&
              item.freeTrialInfo.end > 0,
          );
          if (!isTrial) {
            return { fullUrl: item.url, code: item.code, fee: item.fee };
          }
          if (!trialUrl) trialUrl = item.url;
        }
      } catch {
        // try next host / level
      }
    }
  }

  // Secondary authenticated endpoint: /api/song/enhance/player/url
  try {
    const res = await fetch('https://music.163.com/api/song/enhance/player/url', {
      method: 'POST',
      headers: {
        ...getChinaMainlandHeaders(),
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader,
      },
      body: `ids=${encodeURIComponent(JSON.stringify([numericId]))}&br=320000`,
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<{
          url?: string | null;
          code?: number;
          fee?: number;
          freeTrialInfo?: { start?: number; end?: number } | null;
        }>;
      };
      const item = json.data?.[0];
      if (item?.url && isAllowedProxyUrl(item.url).ok) {
        const isTrial = Boolean(
          item.freeTrialInfo &&
            typeof item.freeTrialInfo.end === 'number' &&
            item.freeTrialInfo.end > 0,
        );
        if (!isTrial) {
          return { fullUrl: item.url, code: item.code, fee: item.fee };
        }
        if (!trialUrl) trialUrl = item.url;
      }
    } else {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    // fall through
  }

  return { trialUrl, code: lastCode, fee: lastFee };
}

export async function searchNetEase(keyword: string, limit = 10, _neteaseCookie?: string): Promise<SearchResultItem[]> {
  const query = keyword.trim();
  if (!query) return [];

  const endpoints = [
    `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(query)}&type=1&limit=${limit}&offset=0`,
    `https://music.163.com/api/search/get/web?s=${encodeURIComponent(query)}&type=1&limit=${limit}&offset=0`,
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...getChinaMainlandHeaders(),
          'User-Agent': UA,
          Referer: 'https://music.163.com/',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: buildNetEaseCookieHeader(),
        },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        result?: {
          songs?: Array<{
            id: number;
            name: string;
            dt?: number;
            duration?: number;
            fee?: number;
            ar?: Array<{ name: string }>;
            artists?: Array<{ name: string }>;
            al?: { name?: string; picUrl?: string };
            album?: { name?: string; picUrl?: string };
          }>;
        };
      };
      const songs = data.result?.songs;
      if (!Array.isArray(songs) || songs.length === 0) continue;

      return songs.slice(0, limit).map((s) => {
        const artists = (s.ar || s.artists || []).map((a) => a.name).join(' / ') || '未知歌手';
        const albumObj = s.al || s.album;
        const durationSec = Math.round((s.dt || s.duration || 0) / 1000);
        const isVip = s.fee === 1 || s.fee === 4;
        return {
          sourceId: String(s.id),
          source: 'netease' as MediaSource,
          mediaKind: 'audio' as const,
          title: s.name || '未知歌曲',
          artist: artists,
          album: albumObj?.name,
          coverUrl: normalizeCoverUrl(albumObj?.picUrl),
          durationSec,
          isVip,
        };
      });
    } catch {
      // try next endpoint
    }
  }
  return [];
}

export async function getNetEaseSongById(songId: string, neteaseCookie?: string): Promise<SearchResultItem | null> {
  const cleanId = songId.replace(/\D/g, '');
  if (!cleanId) return null;
  const cookieHeader = buildNetEaseCookieHeader(neteaseCookie);
  try {
    const res = await fetch(
      `https://music.163.com/api/song/detail/?id=${cleanId}&ids=[${cleanId}]`,
      {
        headers: {
          ...getChinaMainlandHeaders(),
          'User-Agent': UA,
          Referer: 'https://music.163.com/',
          Cookie: cookieHeader,
        },
        signal: AbortSignal.timeout(7000),
      },
    );
    if (res.ok) {
      const data = (await res.json()) as {
        songs?: Array<{
          id: number;
          name: string;
          duration?: number;
          fee?: number;
          artists?: Array<{ name: string }>;
          album?: { name?: string; picUrl?: string };
        }>;
      };
      const s = data.songs?.[0];
      if (s?.name) {
        return {
          sourceId: String(s.id),
          source: 'netease',
          mediaKind: 'audio',
          title: s.name,
          artist: (s.artists || []).map((a) => a.name).join(' / ') || '未知歌手',
          album: s.album?.name,
          coverUrl: normalizeCoverUrl(s.album?.picUrl),
          durationSec: Math.round((s.duration || 0) / 1000),
          isVip: s.fee === 1 || s.fee === 4,
        };
      }
    } else {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    // try v3 detail fallback
  }

  try {
    const res = await fetch('https://music.163.com/api/v3/song/detail', {
      method: 'POST',
      headers: {
        ...getChinaMainlandHeaders(),
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader,
      },
      body: `c=${encodeURIComponent(JSON.stringify([{ id: Number(cleanId) }]))}`,
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await res.json()) as {
      songs?: Array<{
        id: number;
        name: string;
        dt?: number;
        fee?: number;
        ar?: Array<{ name: string }>;
        al?: { name?: string; picUrl?: string };
      }>;
    };
    const s = data.songs?.[0];
    if (!s?.name) return null;
    return {
      sourceId: String(s.id),
      source: 'netease',
      mediaKind: 'audio',
      title: s.name,
      artist: (s.ar || []).map((a) => a.name).join(' / ') || '未知歌手',
      album: s.al?.name,
      coverUrl: normalizeCoverUrl(s.al?.picUrl),
      durationSec: Math.round((s.dt || 0) / 1000),
      isVip: s.fee === 1 || s.fee === 4,
    };
  } catch {
    return null;
  }
}

export async function searchBilibiliVideo(
  keyword: string,
  limit = 10,
  biliCookie?: string,
): Promise<SearchResultItem[]> {
  const query = keyword.trim();
  if (!query) return [];
  const baseCookie = await buildBiliSessionCookie(biliCookie);

  try {
    const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}&page=1&page_size=${limit}`;
    const res = await fetch(url, {
      headers: buildBiliHeaders(baseCookie),
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      code?: number;
      data?: {
        result?: Array<{
          bvid?: string;
          aid?: number;
          title?: string;
          author?: string;
          pic?: string;
          duration?: string;
          play?: number;
        }>;
      };
    };
    if (data.code !== 0 || !Array.isArray(data.data?.result)) return [];
    return data.data.result
      .filter((item) => Boolean(item.bvid))
      .slice(0, limit)
      .map((item) => ({
        sourceId: item.bvid!,
        bvid: item.bvid!,
        source: 'bilibili_video' as MediaSource,
        mediaKind: 'video' as const,
        title: stripHtmlTags(item.title || item.bvid || 'B站视频'),
        artist: item.author || 'B站UP主',
        coverUrl: normalizeCoverUrl(item.pic),
        durationSec: parseDurationText(item.duration || '0:00'),
        playCount: item.play,
        embedUrl: `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(item.bvid!)}&autoplay=1&high_quality=1&danmaku=0`,
      }));
  } catch {
    return [];
  }
}

export async function getBilibiliVideoInfo(
  idOrBvid: string,
  biliCookie?: string,
): Promise<SearchResultItem | null> {
  const bvMatch = idOrBvid.match(/(BV[0-9A-Za-z]{10})/i);
  const avMatch = idOrBvid.match(/av(\d+)/i);
  if (!bvMatch && !avMatch) return null;

  const queryParam = bvMatch ? `bvid=${bvMatch[1]}` : `aid=${avMatch![1]}`;
  const baseCookie = await buildBiliSessionCookie(biliCookie);

  try {
    const res = await fetch(`https://api.bilibili.com/x/web-interface/view?${queryParam}`, {
      headers: buildBiliHeaders(baseCookie),
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      code?: number;
      data?: {
        bvid?: string;
        cid?: number;
        title?: string;
        pic?: string;
        duration?: number;
        owner?: { name?: string };
        stat?: { view?: number };
      };
    };
    if (json.code !== 0 || !json.data?.bvid) return null;
    const bvid = json.data.bvid;
    const d = json.data;
    return {
      sourceId: bvid,
      bvid,
      cid: d.cid,
      source: 'bilibili_video',
      mediaKind: 'video',
      title: d.title || bvid,
      artist: d.owner?.name || 'B站UP主',
      coverUrl: normalizeCoverUrl(d.pic),
      durationSec: d.duration || 0,
      playCount: d.stat?.view,
      embedUrl: `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&cid=${d.cid || ''}&autoplay=1&high_quality=1&danmaku=0`,
    };
  } catch {
    return null;
  }
}

export async function getBilibiliAudioInfo(
  auIdRaw: string,
  biliCookie?: string,
): Promise<SearchResultItem | null> {
  const sid = auIdRaw.replace(/^au/i, '').replace(/\D/g, '');
  if (!sid) return null;
  const baseCookie = await buildBiliSessionCookie(biliCookie);
  try {
    const res = await fetch(
      `https://www.bilibili.com/audio/music-service-c/web/song/info?sid=${sid}`,
      {
        headers: buildBiliHeaders(baseCookie),
        signal: AbortSignal.timeout(7000),
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      code?: number;
      data?: {
        id?: number;
        title?: string;
        author?: string;
        uname?: string;
        cover?: string;
        duration?: number;
      };
    };
    if (json.code !== 0 || !json.data) return null;
    const d = json.data;
    return {
      sourceId: `au${sid}`,
      source: 'bilibili_audio',
      mediaKind: 'audio',
      title: d.title || `au${sid}`,
      artist: d.author || d.uname || 'B站音乐人',
      coverUrl: normalizeCoverUrl(d.cover),
      durationSec: d.duration || 0,
    };
  } catch {
    return null;
  }
}

function extractQqUinFromCookie(cookie?: string): string {
  if (!cookie) return '0';
  const m = cookie.match(/(?:^|;\s*)(?:uin|p_uin|o_cookie|ptui_loginuin|wxuin)=o?(\d+)/i);
  return m?.[1] || '0';
}

function extractQqAuthKeyFromCookie(cookie?: string): string {
  if (!cookie) return '';
  const m = cookie.match(/(?:^|;\s*)(?:qqmusic_key|qm_keyst|psrf_qqaccess_token|p_skey)=([^;\s]+)/i);
  return m?.[1]?.trim() || '';
}

async function buildBiliSessionCookie(biliCookie?: string): Promise<string> {
  if (!biliCookie || !biliCookie.trim()) {
    return getBiliBuvidCookie();
  }
  const trimmed = biliCookie.trim();
  const normalized = trimmed.includes('SESSDATA=') ? trimmed : `SESSDATA=${trimmed}`;
  if (/buvid3=/i.test(normalized)) {
    return normalized;
  }
  const buvid = await getBiliBuvidCookie();
  return `${normalized}; ${buvid}`;
}

function buildQqAlbumCover(albumMid?: string): string {
  const clean = (albumMid || '').trim();
  if (!clean) return '';
  return normalizeCoverUrl(`https://y.gtimg.cn/music/photo_new/T002R300x300M000${clean}.jpg`);
}

export async function getQQMusicSongByMid(
  songmidOrId: string,
  qqCookie?: string,
): Promise<SearchResultItem | null> {
  const cleanRef = songmidOrId.trim();
  if (!/^[a-zA-Z0-9]+$/.test(cleanRef)) return null;
  const isNumericId = /^\d+$/.test(cleanRef);
  const uin = extractQqUinFromCookie(qqCookie);
  const authst = extractQqAuthKeyFromCookie(qqCookie);
  try {
    const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        ...getChinaMainlandHeaders(),
        'User-Agent': UA,
        Referer: 'https://y.qq.com/',
        Origin: 'https://y.qq.com',
        'Content-Type': 'application/json',
        ...(qqCookie ? { Cookie: qqCookie } : {}),
      },
      body: JSON.stringify({
        comm: {
          ct: 24,
          cv: 4747474,
          format: 'json',
          uin,
          ...(authst ? { authst } : {}),
        },
        songinfo: {
          method: 'get_song_detail_yqq',
          module: 'music.pf_song_detail_svr',
          param: isNumericId ? { song_id: Number(cleanRef) } : { song_mid: cleanRef },
        },
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        songinfo?: {
          data?: {
            track_info?: {
              mid?: string;
              name?: string;
              interval?: number;
              pay?: { pay_play?: number };
              singer?: Array<{ name?: string }>;
              album?: { mid?: string; name?: string };
            };
          };
        };
      };
      const info = json.songinfo?.data?.track_info;
      if (info?.mid && info.name) {
        return {
          sourceId: info.mid,
          extraId: info.album?.mid || undefined,
          source: 'qqmusic',
          mediaKind: 'audio',
          title: info.name,
          artist: (info.singer || []).map((s) => s.name).filter(Boolean).join(' / ') || 'QQ音乐歌手',
          album: info.album?.name || '',
          coverUrl: buildQqAlbumCover(info.album?.mid),
          durationSec: Math.max(0, Math.round(info.interval || 0)),
          isVip: info.pay?.pay_play === 1,
        };
      }
    } else {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    // fall through to fcg_play_single_song.fcg
  }

  // Fallback for numeric songid or legacy songmid pages
  try {
    const param = isNumericId
      ? `songid=${encodeURIComponent(cleanRef)}`
      : `songmid=${encodeURIComponent(cleanRef)}`;
    const res = await fetch(
      `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?${param}&tpl=yqq_song_detail&format=json`,
      {
        headers: {
          ...getChinaMainlandHeaders(),
          'User-Agent': UA,
          Referer: 'https://y.qq.com/',
          ...(qqCookie ? { Cookie: qqCookie } : {}),
        },
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const json = (await res.json()) as {
      data?: Array<{
        mid?: string;
        name?: string;
        interval?: number;
        pay?: { pay_play?: number };
        singer?: Array<{ name?: string }>;
        album?: { mid?: string; name?: string };
      }>;
    };
    const info = json.data?.[0];
    if (!info?.mid || !info.name) return null;
    return {
      sourceId: info.mid,
      extraId: info.album?.mid || undefined,
      source: 'qqmusic',
      mediaKind: 'audio',
      title: info.name,
      artist: (info.singer || []).map((s) => s.name).filter(Boolean).join(' / ') || 'QQ音乐歌手',
      album: info.album?.name || '',
      coverUrl: buildQqAlbumCover(info.album?.mid),
      durationSec: Math.max(0, Math.round(info.interval || 0)),
      isVip: info.pay?.pay_play === 1,
    };
  } catch {
    return null;
  }
}

export async function searchQQMusic(
  keyword: string,
  limit = 10,
  _qqCookie?: string,
): Promise<SearchResultItem[]> {
  const query = keyword.trim();
  if (!query) return [];

  // 1. Primary: QQ Music Desktop SearchCgiServer (anonymous public search — never sends user cookies)
  try {
    const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        ...getChinaMainlandHeaders(),
        'User-Agent': UA,
        Referer: 'https://y.qq.com/',
        Origin: 'https://y.qq.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        comm: {
          ct: 24,
          cv: 4747474,
          format: 'json',
          inCharset: 'utf-8',
          outCharset: 'utf-8',
          notice: 0,
          platform: 'yqq.json',
          needNewCode: 1,
          uin: '0',
        },
        req: {
          method: 'DoSearchForQQMusicDesktop',
          module: 'music.search.SearchCgiServer',
          param: {
            remoteplace: 'txt.yqq.song',
            query,
            search_type: 0,
            num_per_page: limit,
            page_num: 1,
            grp: 1,
          },
        },
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        req?: {
          data?: {
            body?: {
              song?: {
                list?: Array<{
                  mid?: string;
                  name?: string;
                  interval?: number;
                  pay?: { pay_play?: number };
                  singer?: Array<{ name?: string }>;
                  album?: { mid?: string; name?: string };
                }>;
              };
            };
          };
        };
      };
      const list = json.req?.data?.body?.song?.list || [];
      if (list.length > 0) {
        return list
          .filter((s) => Boolean(s.mid && s.name))
          .slice(0, limit)
          .map((s) => ({
            sourceId: String(s.mid),
            extraId: s.album?.mid || undefined,
            source: 'qqmusic' as const,
            mediaKind: 'audio' as const,
            title: String(s.name),
            artist: (s.singer || []).map((a) => a.name).filter(Boolean).join(' / ') || 'QQ音乐歌手',
            album: s.album?.name || '',
            coverUrl: buildQqAlbumCover(s.album?.mid),
            durationSec: Math.max(0, Math.round(s.interval || 0)),
            isVip: s.pay?.pay_play === 1,
          }));
      }
    } else {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    // fall through to smartbox_new.fcg
  }

  // 2. Fallback: QQ Music smartbox_new.fcg + detail enrichment (anonymous public search)
  try {
    const res = await fetch(
      `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?is_xml=0&format=json&key=${encodeURIComponent(query)}`,
      {
        headers: {
          ...getChinaMainlandHeaders(),
          'User-Agent': UA,
          Referer: 'https://y.qq.com/',
        },
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return [];
    }
    const json = (await res.json()) as {
      data?: {
        song?: {
          itemlist?: Array<{ mid?: string; name?: string; singer?: string }>;
        };
      };
    };
    const items = (json.data?.song?.itemlist || []).filter((i) => Boolean(i.mid && i.name)).slice(0, Math.min(limit, 6));
    if (items.length === 0) return [];

    const enriched = await Promise.all(
      items.map(async (item) => {
        const detail = await getQQMusicSongByMid(String(item.mid));
        if (detail) return detail;
        return {
          sourceId: String(item.mid),
          source: 'qqmusic' as const,
          mediaKind: 'audio' as const,
          title: String(item.name),
          artist: item.singer || 'QQ音乐歌手',
          coverUrl: '',
          durationSec: 0,
        };
      }),
    );
    return enriched;
  } catch {
    return [];
  }
}

export interface SearchRankOptions {
  preferredSource: SearchSourceFilter;
  enabledLocalSources: LocalPlatformSource[];
  sourcePriority: LocalPlatformSource[];
  bilibiliMode: BilibiliSourceMode;
  mergeResults?: boolean;
  preferOriginal?: boolean;
  perSourceTimeoutMs?: number;
  limit?: number;
}

const DEFAULT_LOCAL_PRIORITY: LocalPlatformSource[] = ['netease', 'qqmusic', 'bilibili'];

function normalizeTextForMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[（(【\[][^）)\]】]*[）)\]】]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePrimaryArtist(artist: string): string {
  const primary = artist.split(/\s*[/／、,&，]\s*/)[0] || artist;
  return primary
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function sourceToPlatform(source: MediaSource): LocalPlatformSource | null {
  if (source === 'netease') return 'netease';
  if (source === 'qqmusic') return 'qqmusic';
  if (source === 'bilibili_video' || source === 'bilibili_audio') return 'bilibili';
  return null;
}

function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, Math.max(500, timeoutMs));
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

function computeSearchRelevanceScore(
  query: string,
  item: SearchResultItem,
  priorityIndex: number,
  preferOriginal: boolean,
): { relevance: number; priorityBonus: number; total: number } {
  const qLower = query.trim().toLowerCase();
  const qNorm = normalizeTextForMatch(query);
  const qBase = stripVersionDecorators(query).toLowerCase().trim();
  const titleNorm = normalizeTextForMatch(item.title);
  const titleBase = stripVersionDecorators(item.title).toLowerCase().trim();
  const artistNorm = normalizeTextForMatch(item.artist);
  const queryVersion = classifyTrackVersionTag(query);
  const itemVersion = item.versionTag || classifyTrackVersionTag(item.title, item.artist, item.album);

  let relevance = 0;

  if (titleBase && qBase && titleBase === qBase) {
    relevance += 90;
  } else if (titleNorm && qNorm && titleNorm === qNorm) {
    relevance += 85;
  } else if (titleBase && qLower && qLower.includes(titleBase) && titleBase.length >= 2) {
    relevance += 68;
  } else if (titleNorm && qNorm && titleNorm.includes(qNorm)) {
    relevance += 62;
  } else {
    const qTokens = qNorm.split(' ').filter((t) => t.length >= 1);
    const haystack = `${titleNorm} ${artistNorm}`;
    let matchedTokens = 0;
    for (const tok of qTokens) {
      if (haystack.includes(tok)) matchedTokens += 1;
    }
    if (qTokens.length > 0) {
      relevance += Math.round((matchedTokens / qTokens.length) * 65);
    }
  }

  // Artist credit match when user writes "周杰伦 晴天" or "晴天 周杰伦"
  const primaryArtist = normalizePrimaryArtist(item.artist);
  if (primaryArtist.length >= 2 && qNorm.replace(/\s+/g, '').includes(primaryArtist)) {
    relevance += 32;
  }

  // Version tag alignment
  if (queryVersion !== 'original') {
    if (itemVersion === queryVersion) {
      relevance += 26;
    } else {
      relevance -= 22;
    }
  } else if (preferOriginal) {
    if (itemVersion === 'original') {
      relevance += 18;
    } else {
      relevance -= 16;
    }
  }

  // Prefer official audio platforms slightly over noisy long Bilibili clips (>15 min) when duration is extreme
  if (item.source === 'bilibili_video' && item.durationSec > 900) {
    relevance -= 20;
  }

  // Small tie-breaking bonus from user priority order (within near-tie window of ~14 pts)
  const priorityBonus = Math.max(0, 12 - priorityIndex * 4);
  return { relevance, priorityBonus, total: relevance + priorityBonus };
}

function mergeRankedSearchResults(
  items: SearchResultItem[],
  priorityOrder: LocalPlatformSource[],
): SearchResultItem[] {
  const rankIdx = (src: MediaSource): number => {
    const plat = sourceToPlatform(src);
    if (!plat) return 99;
    const idx = priorityOrder.indexOf(plat);
    return idx === -1 ? 50 : idx;
  };

  const groups = new Map<string, SearchResultItem[]>();
  const orderedKeys: string[] = [];

  for (const item of items) {
    const versionTag: TrackVersionTag =
      item.versionTag || classifyTrackVersionTag(item.title, item.artist, item.album);
    const baseTitle = normalizeTextForMatch(stripVersionDecorators(item.title));
    const baseArtist = normalizePrimaryArtist(item.artist);
    // Keep Original / Cover / Live / Instrumental / Remix strictly separated
    const mergeKey =
      baseTitle && baseArtist
        ? `${baseTitle}::${baseArtist}::${versionTag}`
        : `unique:${item.source}:${item.sourceId}`;

    const bucket = groups.get(mergeKey);
    if (bucket) {
      bucket.push({ ...item, versionTag });
    } else {
      groups.set(mergeKey, [{ ...item, versionTag }]);
      orderedKeys.push(mergeKey);
    }
  }

  const merged: SearchResultItem[] = [];
  for (const key of orderedKeys) {
    const bucket = groups.get(key)!;
    if (bucket.length === 1) {
      const single = bucket[0];
      merged.push({
        ...single,
        mergedSources: [single.source],
      });
      continue;
    }

    // Deduplicate same platform inside one merged group, keeping first (highest scored) per platform
    const bySource = new Map<string, SearchResultItem>();
    for (const cand of bucket) {
      const k = `${cand.source}:${cand.sourceId}`;
      if (!bySource.has(k)) {
        bySource.set(k, cand);
      }
    }
    const distinct = Array.from(bySource.values());
    const primary = distinct[0];
    const alternates = distinct
      .slice(1)
      .sort((a, b) => rankIdx(a.source) - rankIdx(b.source))
      .map((alt) => ({
        source: alt.source,
        sourceId: alt.sourceId,
        extraId: alt.extraId,
        bvid: alt.bvid,
        cid: alt.cid,
        title: alt.title,
        artist: alt.artist,
        durationSec: alt.durationSec,
        coverUrl: alt.coverUrl,
        mediaKind: alt.mediaKind,
        embedUrl: alt.embedUrl,
      }));

    const mergedSources: MediaSource[] = [];
    for (const c of [primary, ...alternates]) {
      if (!mergedSources.includes(c.source)) {
        mergedSources.push(c.source);
      }
    }

    merged.push({
      ...primary,
      mergedSources,
      alternateCandidates: alternates.length > 0 ? alternates : undefined,
    });
  }

  return merged;
}

export async function searchAndRankTracks(
  rawInput: string,
  cookies: ProviderAuthContext,
  options: SearchRankOptions,
): Promise<SearchResultItem[]> {
  const input = rawInput.trim();
  if (!input) return [];

  const limit = Math.max(1, Math.min(30, options.limit || 12));
  const perSourceTimeoutMs = Math.max(1500, Math.min(12000, options.perSourceTimeoutMs || 5500));
  const bilibiliMode = options.bilibiliMode || 'aggregate_and_fallback';
  const mergeResults = options.mergeResults !== false;
  const preferOriginal = options.preferOriginal !== false;

  const priorityOrder: LocalPlatformSource[] = [];
  for (const p of options.sourcePriority || DEFAULT_LOCAL_PRIORITY) {
    if ((p === 'netease' || p === 'qqmusic' || p === 'bilibili') && !priorityOrder.includes(p)) {
      priorityOrder.push(p);
    }
  }
  for (const p of DEFAULT_LOCAL_PRIORITY) {
    if (!priorityOrder.includes(p)) priorityOrder.push(p);
  }

  const enabledLocal = Array.isArray(options.enabledLocalSources)
    ? options.enabledLocalSources.filter(
        (p): p is LocalPlatformSource => p === 'netease' || p === 'qqmusic' || p === 'bilibili',
      )
    : [];

  // Reject Kugou links / hashes / explicit source cleanly with ZERO network calls
  if (/kugou\.com/i.test(input) || options.preferredSource === ('kugou' as SearchSourceFilter)) {
    throw new Error('酷狗音源已下架，请改用歌名搜索或重新匹配其他平台曲目。');
  }

  // 0. Expand allowlisted mainland short links & mobile share codes (SSRF-safe, no cookies sent)
  let effectiveInput = input;
  const qqShortCodeMatch = input.match(/^(?:base\/fcgi-bin\/)?u\?__=([a-zA-Z0-9_-]{6,24})$/i);
  if (qqShortCodeMatch) {
    effectiveInput = `https://c6.y.qq.com/base/fcgi-bin/u?__=${encodeURIComponent(qqShortCodeMatch[1])}`;
  }

  if (/https?:\/\//i.test(effectiveInput)) {
    const candidateUrl = extractCandidatePlaylistUrl(effectiveInput);
    if (/kugou\.com/i.test(candidateUrl)) {
      throw new Error('酷狗音源已下架，请改用歌名搜索或重新匹配其他平台曲目。');
    }
    const check = isAllowedPlaylistUrl(candidateUrl);
    if (check.ok && check.url && SHORTLINK_RESOLVE_HOSTS.has(check.url.hostname.toLowerCase())) {
      const expanded = await resolveShortPlaylistUrl(candidateUrl);
      if (expanded && isAllowedPlaylistUrl(expanded).ok) {
        effectiveInput = expanded;
      }
    }
  }

  // 1. Direct BV / AV video link or ID (respects bilibiliMode === 'disabled')
  if (/BV[0-9A-Za-z]{10}/i.test(effectiveInput) || /\bav\d+\b/i.test(effectiveInput)) {
    if (bilibiliMode === 'disabled') {
      throw new Error('已禁用哔哩哔哩音乐音源，如需点播 BV/AV 请在「账号与音源」中启用。');
    }
    const info = await getBilibiliVideoInfo(effectiveInput, cookies.bilibili);
    if (info) {
      return [{ ...info, versionTag: classifyTrackVersionTag(info.title, info.artist) }];
    }
  }

  // 2. Direct Bilibili Audio ID (au12345) (respects bilibiliMode === 'disabled')
  if (/\bau\d+\b/i.test(effectiveInput)) {
    if (bilibiliMode === 'disabled') {
      throw new Error('已禁用哔哩哔哩音乐音源，如需点播 AU 音频请在「账号与音源」中启用。');
    }
    const match = effectiveInput.match(/\bau(\d+)\b/i);
    if (match) {
      const info = await getBilibiliAudioInfo(match[1], cookies.bilibili);
      if (info) {
        return [{ ...info, versionTag: classifyTrackVersionTag(info.title, info.artist) }];
      }
    }
  }

  // 3. NetEase song link or explicit ID shorthand
  const neMatch =
    effectiveInput.match(/music\.163\.com\/.*(?:song\?[^#\s]*\bid=|song\/)(\d+)/i) ||
    input.match(/^(?:id=|ncm:)(\d{4,15})$/i);
  if (neMatch) {
    const info = await getNetEaseSongById(neMatch[1], cookies.netease);
    if (info) {
      return [{ ...info, versionTag: classifyTrackVersionTag(info.title, info.artist, info.album) }];
    }
  }

  // 4. QQ Music songDetail / songmid / numeric songid link
  const qqMatch =
    effectiveInput.match(/y\.qq\.com\/.*(?:songDetail\/|songmid=|mid=)([a-zA-Z0-9]+)/i) ||
    effectiveInput.match(/y\.qq\.com\/.*[?&]songid=(\d+)/i);
  if (qqMatch) {
    const info = await getQQMusicSongByMid(qqMatch[1], cookies.qqmusic);
    if (info) {
      return [{ ...info, versionTag: classifyTrackVersionTag(info.title, info.artist, info.album) }];
    }
  }

  // 5. Direct audio/video URL
  if (/^https?:\/\/.+\.(mp3|m4a|ogg|wav|mp4|webm)(\?.*)?$/i.test(input)) {
    const isVideo = /\.(mp4|webm)(\?.*)?$/i.test(input);
    const filename = decodeURIComponent(input.split('/').pop()?.split('?')[0] || '外部直链音源');
    return [
      {
        sourceId: input,
        source: 'direct',
        mediaKind: isVideo ? 'video' : 'audio',
        title: filename.replace(/\.\w+$/, ''),
        artist: '自定义外部直链',
        coverUrl: '',
        durationSec: 0,
        directUrl: input,
        versionTag: 'original',
      },
    ];
  }

  // 6. Targeted single-platform search (explicit source never swaps or merges across platforms)
  const pref = options.preferredSource;
  if (pref === 'folia') {
    if (!cookies.folia?.enabled) {
      throw new Error('Folia 舞台联动尚未开启，请先在「Folia 舞台」中开启并连接本地 Folia。');
    }
    const foliaRes = await searchFoliaStageDetailed(
      input,
      cookies.folia.baseUrl,
      cookies.folia.token,
      limit,
    );
    if (!foliaRes.ok) {
      throw new Error(foliaRes.errorMessage || 'Folia 曲库搜索失败');
    }
    return foliaRes.items.map((item) => ({
      ...item,
      versionTag: classifyTrackVersionTag(item.title, item.artist, item.album),
    }));
  }

  if (pref === 'netease') {
    if (!enabledLocal.includes('netease')) return [];
    const items = await withSoftTimeout(searchNetEase(input, limit, cookies.netease), perSourceTimeoutMs, []);
    return items.map((item) => ({
      ...item,
      versionTag: classifyTrackVersionTag(item.title, item.artist, item.album),
    }));
  }

  if (pref === 'qqmusic') {
    if (!enabledLocal.includes('qqmusic')) return [];
    const items = await withSoftTimeout(searchQQMusic(input, limit, cookies.qqmusic), perSourceTimeoutMs, []);
    return items.map((item) => ({
      ...item,
      versionTag: classifyTrackVersionTag(item.title, item.artist, item.album),
    }));
  }

  if (pref === 'bilibili' || pref === 'bilibili_video' || pref === 'bilibili_audio') {
    if (bilibiliMode === 'disabled') return [];
    const items = await withSoftTimeout(
      searchBilibiliVideo(input, limit, cookies.bilibili),
      perSourceTimeoutMs,
      [],
    );
    return items.map((item) => ({
      ...item,
      versionTag: classifyTrackVersionTag(item.title, item.artist, item.album),
    }));
  }

  // 7. Auto multi-platform aggregate search (STRICTLY local platforms only; Folia is a separate tab)
  const activePlatforms = priorityOrder.filter((plat) => {
    if (!enabledLocal.includes(plat)) return false;
    if (plat === 'bilibili' && bilibiliMode !== 'aggregate_and_fallback') return false;
    return true;
  });

  // Never silently re-enable platforms when user has no active local sources!
  if (activePlatforms.length === 0) {
    return [];
  }

  const perPlatformLimit = Math.max(5, Math.min(10, Math.ceil(limit / Math.max(1, activePlatforms.length)) + 3));

  const platformResults = await Promise.all(
    activePlatforms.map(async (plat) => {
      let raw: SearchResultItem[] = [];
      if (plat === 'netease') {
        raw = await withSoftTimeout(
          searchNetEase(input, perPlatformLimit, cookies.netease),
          perSourceTimeoutMs,
          [],
        );
      } else if (plat === 'qqmusic') {
        raw = await withSoftTimeout(
          searchQQMusic(input, perPlatformLimit, cookies.qqmusic),
          perSourceTimeoutMs,
          [],
        );
      } else if (plat === 'bilibili') {
        raw = await withSoftTimeout(
          searchBilibiliVideo(input, perPlatformLimit, cookies.bilibili),
          perSourceTimeoutMs,
          [],
        );
      }
      const pIndex = priorityOrder.indexOf(plat);
      return raw.map((item) => {
        const versionTag = classifyTrackVersionTag(item.title, item.artist, item.album);
        const enriched: SearchResultItem = { ...item, versionTag };
        const score = computeSearchRelevanceScore(input, enriched, pIndex, preferOriginal);
        return { item: enriched, score, pIndex };
      });
    }),
  );

  const flat = platformResults.flat();
  // L1 / D04: Strictly transitive, deterministic total order (relevance desc -> sourcePriority asc -> stable ID asc)
  flat.sort((a, b) => {
    if (a.score.relevance !== b.score.relevance) {
      return b.score.relevance - a.score.relevance;
    }
    if (a.pIndex !== b.pIndex) {
      return a.pIndex - b.pIndex;
    }
    const aKey = `${a.item.source}:${a.item.sourceId}`;
    const bKey = `${b.item.source}:${b.item.sourceId}`;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });

  const orderedItems = flat.map((entry) => entry.item);
  const finalItems = mergeResults
    ? mergeRankedSearchResults(orderedItems, priorityOrder)
    : orderedItems;

  return finalItems.slice(0, limit);
}

export async function parseDirectInputOrSearch(
  rawInput: string,
  preferredSource: SearchSourceFilter,
  cookies: ProviderAuthContext,
  enabledSources?: ConfigurableMediaSource[],
): Promise<SearchResultItem[]> {
  const localSet = new Set<LocalPlatformSource>();
  let bilibiliMode: BilibiliSourceMode = 'disabled';

  if (Array.isArray(enabledSources)) {
    for (const s of enabledSources) {
      if (s === 'netease') localSet.add('netease');
      if (s === 'qqmusic') localSet.add('qqmusic');
      if (s === 'bilibili_video' || s === 'bilibili_audio') {
        localSet.add('bilibili');
        bilibiliMode = 'aggregate_and_fallback';
      }
    }
  } else {
    localSet.add('netease');
    localSet.add('qqmusic');
    localSet.add('bilibili');
    bilibiliMode = 'aggregate_and_fallback';
  }

  return searchAndRankTracks(rawInput, cookies, {
    preferredSource,
    enabledLocalSources: Array.from(localSet),
    sourcePriority: DEFAULT_LOCAL_PRIORITY,
    bilibiliMode,
    mergeResults: true,
    preferOriginal: true,
  });
}

// ==========================================
// Playlist URL Import (Idle Playlist)
// ==========================================

export interface ImportedPlaylistResult {
  platform: 'netease' | 'qqmusic' | 'bilibili_video' | 'bilibili_audio';
  platformLabel: string;
  playlistId: string;
  playlistName: string;
  totalCount: number;
  tracks: SearchResultItem[];
}

const ALLOWED_PLAYLIST_HOST_SUFFIXES = [
  '.163.com',
  '163.com',
  '.163cn.tv',
  '163cn.tv',
  '.qq.com',
  'qq.com',
  '.bilibili.com',
  'bilibili.com',
  '.b23.tv',
  'b23.tv',
  '.bili2233.cn',
  'bili2233.cn',
];

const SHORTLINK_RESOLVE_HOSTS = new Set([
  '163cn.tv',
  'b23.tv',
  'bili2233.cn',
  'c.y.qq.com',
  'c6.y.qq.com',
]);

function isAllowedPlaylistUrl(rawUrl: string): { ok: boolean; url?: URL } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false };
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      return { ok: false };
    }
    const host = parsed.hostname.toLowerCase();
    const allowed = ALLOWED_PLAYLIST_HOST_SUFFIXES.some((suffix) =>
      suffix.startsWith('.') ? host.endsWith(suffix) || host === suffix.slice(1) : host === suffix,
    );
    return allowed ? { ok: true, url: parsed } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function extractCandidatePlaylistUrl(rawInput: string): string {
  const trimmed = rawInput.trim();
  const match = trimmed.match(/https?:\/\/[^\s<>'"\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/i);
  if (match) {
    return match[0].replace(/[),.;!?]+$/, '');
  }
  return trimmed;
}

async function resolveShortPlaylistUrl(rawUrl: string): Promise<string> {
  const initialCheck = isAllowedPlaylistUrl(rawUrl);
  if (!initialCheck.ok || !initialCheck.url) {
    return rawUrl;
  }
  const initialHost = initialCheck.url.hostname.toLowerCase();
  if (!SHORTLINK_RESOLVE_HOSTS.has(initialHost)) {
    return initialCheck.url.toString();
  }

  let current = initialCheck.url.toString();
  for (let hop = 0; hop < 3; hop++) {
    const check = isAllowedPlaylistUrl(current);
    if (!check.ok || !check.url) break;
    try {
      const res = await fetch(check.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          ...getChinaMainlandHeaders(),
          'User-Agent': UA,
        },
        signal: AbortSignal.timeout(6000),
      });
      void res.body?.cancel().catch(() => {});
      const loc = res.headers.get('location');
      if (loc && res.status >= 300 && res.status < 400) {
        const nextUrl = new URL(loc, check.url).toString();
        const nextCheck = isAllowedPlaylistUrl(nextUrl);
        if (!nextCheck.ok || !nextCheck.url) {
          break;
        }
        current = nextCheck.url.toString();
        continue;
      }
      break;
    } catch {
      break;
    }
  }
  return current;
}

async function fetchNetEasePlaylist(
  playlistId: string,
  limit: number,
  neteaseCookie?: string,
): Promise<ImportedPlaylistResult> {
  const cookieHeader = buildNetEaseCookieHeader(neteaseCookie);
  const res = await fetch(
    `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(playlistId)}&n=${Math.min(limit, 100)}`,
    {
      headers: {
        ...getChinaMainlandHeaders(),
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        Cookie: cookieHeader,
      },
      signal: AbortSignal.timeout(9000),
    },
  );
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`网易云歌单接口返回异常 (${res.status})`);
  }
  const json = (await res.json()) as {
    code?: number;
    message?: string;
    playlist?: {
      name?: string;
      trackCount?: number;
      trackIds?: Array<{ id?: number }>;
      tracks?: Array<{
        id?: number;
        name?: string;
        dt?: number;
        fee?: number;
        ar?: Array<{ name?: string }>;
        al?: { name?: string; picUrl?: string };
      }>;
    };
  };

  if (json.code && json.code !== 200) {
    throw new Error(json.message || '网易云歌单无法访问，若为私密歌单请先登录网易云账号');
  }

  const pl = json.playlist;
  if (!pl) {
    throw new Error('未找到对应的网易云歌单，请检查链接是否正确');
  }

  const mapSong = (s: {
    id?: number;
    name?: string;
    dt?: number;
    fee?: number;
    ar?: Array<{ name?: string }>;
    al?: { name?: string; picUrl?: string };
  }): SearchResultItem | null => {
    if (!s.id || !s.name) return null;
    return {
      sourceId: String(s.id),
      source: 'netease',
      mediaKind: 'audio',
      title: s.name,
      artist: (s.ar || []).map((a) => a.name).filter(Boolean).join(' / ') || '未知歌手',
      album: s.al?.name || '',
      coverUrl: normalizeCoverUrl(s.al?.picUrl),
      durationSec: Math.round((s.dt || 0) / 1000),
      isVip: s.fee === 1,
    };
  };

  const trackIds = (pl.trackIds || [])
    .map((t) => Number(t.id))
    .filter((id) => Number.isFinite(id) && id > 0);
  const directTracks = (pl.tracks || []).map(mapSong).filter((x): x is SearchResultItem => Boolean(x));

  let tracks: SearchResultItem[] = directTracks.slice(0, limit);
  const targetCount = Math.min(limit, trackIds.length || directTracks.length);

  // If unauthenticated detail truncated tracks, batch-fetch missing IDs via /api/v3/song/detail
  if (tracks.length < targetCount && trackIds.length > tracks.length) {
    const existingMap = new Map(tracks.map((t) => [t.sourceId, t]));
    const wantedIds = trackIds.slice(0, targetCount);
    const missingIds = wantedIds.filter((id) => !existingMap.has(String(id)));

    for (let i = 0; i < missingIds.length; i += 50) {
      const chunk = missingIds.slice(i, i + 50);
      try {
        const detailRes = await fetch('https://music.163.com/api/v3/song/detail', {
          method: 'POST',
          headers: {
            ...getChinaMainlandHeaders(),
            'User-Agent': UA,
            Referer: 'https://music.163.com/',
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: cookieHeader,
          },
          body: `c=${encodeURIComponent(JSON.stringify(chunk.map((id) => ({ id }))))}`,
          signal: AbortSignal.timeout(9000),
        });
        if (!detailRes.ok) {
          void detailRes.body?.cancel().catch(() => {});
          continue;
        }
        const detailJson = (await detailRes.json()) as {
          songs?: Array<{
            id?: number;
            name?: string;
            dt?: number;
            fee?: number;
            ar?: Array<{ name?: string }>;
            al?: { name?: string; picUrl?: string };
          }>;
        };
        for (const song of detailJson.songs || []) {
          const mapped = mapSong(song);
          if (mapped) existingMap.set(mapped.sourceId, mapped);
        }
      } catch {
        // Keep partial results if one batch times out
      }
    }

    tracks = wantedIds
      .map((id) => existingMap.get(String(id)))
      .filter((x): x is SearchResultItem => Boolean(x));
  }

  return {
    platform: 'netease',
    platformLabel: '网易云歌单',
    playlistId,
    playlistName: pl.name || `网易云歌单 #${playlistId}`,
    totalCount: pl.trackCount || trackIds.length || tracks.length,
    tracks,
  };
}

async function fetchQQMusicPlaylist(
  disstid: string,
  limit: number,
  qqCookie?: string,
): Promise<ImportedPlaylistResult> {
  // 1. Primary: QQ Music fcg_ucc_getcdinfo_byids_cp
  try {
    const res = await fetch(
      `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&disstid=${encodeURIComponent(disstid)}&format=json&inCharset=utf8&outCharset=utf-8`,
      {
        headers: {
          ...getChinaMainlandHeaders(),
          'User-Agent': UA,
          Referer: 'https://y.qq.com/',
          Origin: 'https://y.qq.com',
          ...(qqCookie ? { Cookie: qqCookie } : {}),
        },
        signal: AbortSignal.timeout(9000),
      },
    );
    if (res.ok) {
      const json = (await res.json()) as {
        code?: number;
        cdlist?: Array<{
          dissname?: string;
          total_song_num?: number;
          songlist?: Array<{
            songmid?: string;
            songname?: string;
            albummid?: string;
            albumname?: string;
            interval?: number;
            pay?: { payplay?: number };
            singer?: Array<{ name?: string }>;
          }>;
        }>;
      };
      const cd = json.cdlist?.[0];
      const list = cd?.songlist || [];
      if (list.length > 0) {
        const tracks: SearchResultItem[] = list
          .filter((s) => Boolean(s.songmid && s.songname))
          .slice(0, limit)
          .map((s) => ({
            sourceId: String(s.songmid),
            extraId: s.albummid || undefined,
            source: 'qqmusic',
            mediaKind: 'audio',
            title: stripHtmlTags(String(s.songname)),
            artist: (s.singer || []).map((a) => a.name).filter(Boolean).join(' / ') || 'QQ音乐歌手',
            album: s.albumname || '',
            coverUrl: buildQqAlbumCover(s.albummid),
            durationSec: Math.max(0, Math.round(s.interval || 0)),
            isVip: s.pay?.payplay === 1,
          }));
        return {
          platform: 'qqmusic',
          platformLabel: 'QQ音乐歌单',
          playlistId: disstid,
          playlistName: stripHtmlTags(cd?.dissname || `QQ音乐歌单 #${disstid}`),
          totalCount: cd?.total_song_num || list.length,
          tracks,
        };
      }
    } else {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    // fall through to musicu.fcg
  }

  // 2. Fallback: u.y.qq.com musicu uniform_get_Dissinfo
  const uin = extractQqUinFromCookie(qqCookie);
  const authst = extractQqAuthKeyFromCookie(qqCookie);
  const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: {
      ...getChinaMainlandHeaders(),
      'User-Agent': UA,
      Referer: 'https://y.qq.com/',
      Origin: 'https://y.qq.com',
      'Content-Type': 'application/json',
      ...(qqCookie ? { Cookie: qqCookie } : {}),
    },
    body: JSON.stringify({
      comm: {
        ct: 24,
        cv: 4747474,
        format: 'json',
        uin,
        ...(authst ? { authst } : {}),
      },
      req: {
        module: 'music.srfDissInfo.aiDissInfo',
        method: 'uniform_get_Dissinfo',
        param: {
          disstid: Number(disstid),
          song_begin: 0,
          song_num: Math.min(limit, 100),
          onlysonglist: 0,
        },
      },
    }),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`QQ音乐歌单接口返回异常 (${res.status})`);
  }
  const json = (await res.json()) as {
    req?: {
      code?: number;
      data?: {
        dirinfo?: { title?: string; songnum?: number };
        songlist?: Array<{
          mid?: string;
          name?: string;
          interval?: number;
          pay?: { pay_play?: number };
          singer?: Array<{ name?: string }>;
          album?: { mid?: string; name?: string };
        }>;
      };
    };
  };
  const data = json.req?.data;
  const list = data?.songlist || [];
  if (list.length === 0) {
    throw new Error('未能读取到 QQ音乐歌单曲目，请确认歌单为公开状态或先登录 QQ音乐账号');
  }

  const tracks: SearchResultItem[] = list
    .filter((s) => Boolean(s.mid && s.name))
    .slice(0, limit)
    .map((s) => ({
      sourceId: String(s.mid),
      extraId: s.album?.mid || undefined,
      source: 'qqmusic',
      mediaKind: 'audio',
      title: stripHtmlTags(String(s.name)),
      artist: (s.singer || []).map((a) => a.name).filter(Boolean).join(' / ') || 'QQ音乐歌手',
      album: s.album?.name || '',
      coverUrl: buildQqAlbumCover(s.album?.mid),
      durationSec: Math.max(0, Math.round(s.interval || 0)),
      isVip: s.pay?.pay_play === 1,
    }));

  return {
    platform: 'qqmusic',
    platformLabel: 'QQ音乐歌单',
    playlistId: disstid,
    playlistName: stripHtmlTags(data?.dirinfo?.title || `QQ音乐歌单 #${disstid}`),
    totalCount: data?.dirinfo?.songnum || tracks.length,
    tracks,
  };
}

async function fetchBilibiliFavPlaylist(
  mediaId: string,
  limit: number,
  biliCookie?: string,
): Promise<ImportedPlaylistResult> {
  const cookie = await buildBiliSessionCookie(biliCookie);
  const tracks: SearchResultItem[] = [];
  let playlistName = `B站收藏夹 #${mediaId}`;
  let totalCount = 0;

  const maxPages = Math.min(5, Math.ceil(limit / 20));
  for (let pn = 1; pn <= maxPages && tracks.length < limit; pn++) {
    const res = await fetch(
      `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(mediaId)}&pn=${pn}&ps=20&platform=web`,
      {
        headers: buildBiliHeaders(cookie),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      if (pn === 1) throw new Error(`B站收藏夹接口返回异常 (${res.status})`);
      break;
    }
    const json = (await res.json()) as {
      code?: number;
      message?: string;
      data?: {
        info?: { title?: string; media_count?: number };
        has_more?: boolean;
        medias?: Array<{
          bvid?: string;
          title?: string;
          cover?: string;
          duration?: number;
          attr?: number;
          upper?: { name?: string };
          ugc?: { first_cid?: number };
          cnt_info?: { play?: number };
        }>;
      };
    };
    if (json.code !== 0) {
      if (pn === 1) {
        throw new Error(json.message || 'B站收藏夹无法读取，若为私密收藏夹请先登录B站账号');
      }
      break;
    }
    if (pn === 1) {
      if (json.data?.info?.title) playlistName = json.data.info.title;
      totalCount = json.data?.info?.media_count || 0;
    }
    const medias = json.data?.medias || [];
    for (const m of medias) {
      if (!m.bvid || !m.title || m.attr === 9 || m.title === '已失效视频') continue;
      tracks.push({
        sourceId: m.bvid,
        bvid: m.bvid,
        cid: m.ugc?.first_cid,
        source: 'bilibili_video',
        mediaKind: 'video',
        title: stripHtmlTags(m.title),
        artist: m.upper?.name || 'B站 UP 主',
        coverUrl: normalizeCoverUrl(m.cover),
        durationSec: Math.max(0, Math.round(m.duration || 0)),
        playCount: m.cnt_info?.play,
      });
      if (tracks.length >= limit) break;
    }
    if (!json.data?.has_more || medias.length === 0) break;
  }

  if (tracks.length === 0) {
    throw new Error('该 B站收藏夹暂无可导入的有效视频');
  }

  return {
    platform: 'bilibili_video',
    platformLabel: 'B站收藏夹',
    playlistId: mediaId,
    playlistName,
    totalCount: totalCount || tracks.length,
    tracks,
  };
}

async function fetchBilibiliSeasonPlaylist(
  mid: string,
  seasonId: string,
  limit: number,
  biliCookie?: string,
): Promise<ImportedPlaylistResult> {
  const cookie = await buildBiliSessionCookie(biliCookie);
  const tracks: SearchResultItem[] = [];
  let playlistName = `B站合集 #${seasonId}`;
  let totalCount = 0;

  const maxPages = Math.min(4, Math.ceil(limit / 30));
  for (let pn = 1; pn <= maxPages && tracks.length < limit; pn++) {
    const res = await fetch(
      `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${encodeURIComponent(mid)}&season_id=${encodeURIComponent(seasonId)}&sort_reverse=false&page_num=${pn}&page_size=30`,
      {
        headers: buildBiliHeaders(cookie),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      if (pn === 1) throw new Error(`B站合集接口返回异常 (${res.status})`);
      break;
    }
    const json = (await res.json()) as {
      code?: number;
      message?: string;
      data?: {
        meta?: { name?: string; total?: number };
        archives?: Array<{
          bvid?: string;
          title?: string;
          pic?: string;
          duration?: number;
          stat?: { view?: number };
        }>;
      };
    };
    if (json.code !== 0) {
      if (pn === 1) throw new Error(json.message || 'B站视频合集读取失败');
      break;
    }
    if (pn === 1) {
      if (json.data?.meta?.name) playlistName = json.data.meta.name;
      totalCount = json.data?.meta?.total || 0;
    }
    const archives = json.data?.archives || [];
    for (const a of archives) {
      if (!a.bvid || !a.title) continue;
      tracks.push({
        sourceId: a.bvid,
        bvid: a.bvid,
        source: 'bilibili_video',
        mediaKind: 'video',
        title: stripHtmlTags(a.title),
        artist: playlistName,
        coverUrl: normalizeCoverUrl(a.pic),
        durationSec: Math.max(0, Math.round(a.duration || 0)),
        playCount: a.stat?.view,
      });
      if (tracks.length >= limit) break;
    }
    if (archives.length < 30) break;
  }

  if (tracks.length === 0) {
    throw new Error('该 B站合集暂无可导入的视频');
  }

  return {
    platform: 'bilibili_video',
    platformLabel: 'B站视频合集',
    playlistId: seasonId,
    playlistName,
    totalCount: totalCount || tracks.length,
    tracks,
  };
}

async function fetchBilibiliAudioMenu(
  amId: string,
  limit: number,
  biliCookie?: string,
): Promise<ImportedPlaylistResult> {
  const cookie = await buildBiliSessionCookie(biliCookie);
  const res = await fetch(
    `https://www.bilibili.com/audio/music-service-c/web/song/of-menu?sid=${encodeURIComponent(amId)}&pn=1&ps=${Math.min(limit, 100)}`,
    {
      headers: buildBiliHeaders(cookie),
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`B站音频歌单接口返回异常 (${res.status})`);
  }
  const json = (await res.json()) as {
    code?: number;
    msg?: string;
    data?: {
      totalSize?: number;
      data?: Array<{
        id?: number;
        title?: string;
        author?: string;
        uname?: string;
        cover?: string;
        duration?: number;
      }>;
    };
  };
  if (json.code !== 0 || !json.data?.data?.length) {
    throw new Error(json.msg || '未能读取到 B站音频歌单曲目');
  }
  const tracks: SearchResultItem[] = json.data.data
    .filter((item) => Boolean(item.id && item.title))
    .slice(0, limit)
    .map((item) => ({
      sourceId: String(item.id),
      source: 'bilibili_audio',
      mediaKind: 'audio',
      title: stripHtmlTags(String(item.title)),
      artist: item.author || item.uname || 'B站音乐人',
      coverUrl: normalizeCoverUrl(item.cover),
      durationSec: Math.max(0, Math.round(item.duration || 0)),
    }));

  return {
    platform: 'bilibili_audio',
    platformLabel: 'B站音频歌单',
    playlistId: amId,
    playlistName: `B站音频歌单 am${amId}`,
    totalCount: json.data.totalSize || tracks.length,
    tracks,
  };
}

export async function importPlaylistFromUrl(
  rawInput: string,
  cookies: ProviderAuthContext,
  rawLimit = 50,
  options?: { bilibiliMode?: BilibiliSourceMode },
): Promise<ImportedPlaylistResult> {
  const limit = Math.max(1, Math.min(100, Math.round(Number(rawLimit) || 50)));
  const candidate = extractCandidatePlaylistUrl(rawInput);
  const bilibiliDisabled = options?.bilibiliMode === 'disabled';
  const bilibiliDisabledError =
    '当前已禁用哔哩哔哩音乐音源，无法导入 B站收藏夹、视频合集或音频歌单；如需导入请先在「账号与音源」中启用 B站音源。';

  if (!candidate) {
    throw new Error('请输入有效的歌单链接');
  }

  if (/kugou\.com/i.test(candidate)) {
    throw new Error('酷狗音源已下架，暂不支持导入酷狗歌单。请改用网易云、QQ音乐或 B站歌单。');
  }

  // Allow shorthand Bilibili audio menu ID like "am12345" or "ml12345"
  const directAm = candidate.match(/^am(\d+)$/i);
  if (directAm) {
    if (bilibiliDisabled) throw new Error(bilibiliDisabledError);
    return fetchBilibiliAudioMenu(directAm[1], limit, cookies.bilibili);
  }
  const directMl = candidate.match(/^ml(\d+)$/i);
  if (directMl) {
    if (bilibiliDisabled) throw new Error(bilibiliDisabledError);
    return fetchBilibiliFavPlaylist(directMl[1], limit, cookies.bilibili);
  }

  if (!/^https?:\/\//i.test(candidate)) {
    throw new Error('请粘贴完整的歌单链接（支持网易云、QQ音乐歌单与 B站收藏夹/合集）');
  }

  const urlCheck = isAllowedPlaylistUrl(candidate);
  if (!urlCheck.ok || !urlCheck.url) {
    throw new Error(
      '暂不支持该域名链接。目前支持：网易云音乐歌单、QQ音乐歌单、B站收藏夹 / 视频合集 / 音频歌单。',
    );
  }

  // L4 / D04: Block Bilibili music playlist/fav/season/short-link imports BEFORE any outbound network request
  const initialHost = urlCheck.url.hostname.toLowerCase();
  if (
    bilibiliDisabled &&
    (initialHost === 'bilibili.com' ||
      initialHost.endsWith('.bilibili.com') ||
      initialHost === 'b23.tv' ||
      initialHost.endsWith('.b23.tv') ||
      initialHost === 'bili2233.cn' ||
      initialHost.endsWith('.bili2233.cn'))
  ) {
    throw new Error(bilibiliDisabledError);
  }

  const resolvedUrl = await resolveShortPlaylistUrl(candidate);
  const parsedCheck = isAllowedPlaylistUrl(resolvedUrl);
  if (!parsedCheck.ok || !parsedCheck.url) {
    throw new Error('短链解析后的目标域名不受支持，请直接复制歌单网页链接重试');
  }

  const full = parsedCheck.url.toString();
  const host = parsedCheck.url.hostname.toLowerCase();

  // 1. NetEase Cloud Music playlist / toplist
  if (host.endsWith('163.com')) {
    const neMatch =
      full.match(/(?:playlist|toplist)[^0-9]*[?&]id=(\d+)/i) ||
      full.match(/\/playlist\/(\d+)/i);
    if (neMatch) {
      return fetchNetEasePlaylist(neMatch[1], limit, cookies.netease);
    }
  }

  // 2. QQ Music playlist
  if (host.endsWith('qq.com')) {
    const qqMatch =
      full.match(/\/playlist\/(\d+)/i) ||
      full.match(/[?&](?:id|disstid|tid)=(\d+)/i);
    if (qqMatch) {
      return fetchQQMusicPlaylist(qqMatch[1], limit, cookies.qqmusic);
    }
  }

  // 3. Bilibili Favorites / Video Season / Audio Menu
  if (host.endsWith('bilibili.com')) {
    if (bilibiliDisabled) {
      throw new Error(bilibiliDisabledError);
    }
    const amMatch = full.match(/\/audio\/am(\d+)/i);
    if (amMatch) {
      return fetchBilibiliAudioMenu(amMatch[1], limit, cookies.bilibili);
    }

    const favMatch =
      full.match(/\/(?:medialist\/detail|list)\/ml(\d+)/i) ||
      full.match(/[?&](?:fid|media_id)=(\d+)/i);
    if (favMatch) {
      return fetchBilibiliFavPlaylist(favMatch[1], limit, cookies.bilibili);
    }

    const seasonMatch =
      full.match(/space\.bilibili\.com\/(\d+)\/channel\/collectiondetail[^#]*[?&]sid=(\d+)/i) ||
      full.match(/space\.bilibili\.com\/(\d+)\/lists\/(\d+)/i);
    if (seasonMatch) {
      return fetchBilibiliSeasonPlaylist(seasonMatch[1], seasonMatch[2], limit, cookies.bilibili);
    }
  }

  throw new Error(
    '未能从该链接识别出歌单 ID。请确认链接是网易云歌单、QQ音乐歌单或 B站收藏夹/合集页面链接。',
  );
}

export interface ResolvedPlayback {
  streamUrl?: string;
  mediaKind: 'audio' | 'video';
  embedUrl?: string;
  warning?: string;
  fallbackBvid?: string;
  fallbackTitle?: string;
  failoverSource?: MediaSource;
  failoverSourceId?: string;
  failoverNote?: string;
  playbackEngine?: 'local' | 'folia';
  externalPlaybackStarted?: boolean;
  playbackError?: string;
  foliaSongRef?: string;
  foliaErrorCode?: string;
  triedKeys?: string[];
  failoverAttemptsUsed?: number;
}

export interface LocalPlaybackResolveOptions {
  preferVideoMode: boolean;
  bilibiliMode: BilibiliSourceMode;
  enabledLocalSources: LocalPlatformSource[];
  sourcePriority: LocalPlatformSource[];
  policy: LocalPlaybackPolicy;
  excludeKeys?: Set<string>;
  skipPrimary?: boolean;
}

const GENERIC_LOCAL_ARTISTS = new Set([
  '',
  '未知歌手',
  '群星',
  'variousartists',
  'various',
  'b站up主',
  'b站音乐人',
  '自定义外部直链',
  '网易云空闲背景源',
  'vespertidestudio',
  'vespertide空闲背景源',
]);

function extractArtistTokens(rawArtist?: string): string[] {
  if (!rawArtist || typeof rawArtist !== 'string') return [];
  const cleaned = rawArtist
    .replace(/\b(?:feat\.?|ft\.?|featuring)\b/gi, '/')
    .replace(/[（(][^）)]*[）)]/g, (m) => `/${m.slice(1, -1)}/`);
  const parts = cleaned
    .split(/[/／、,&，;；+×]|(?:\s+[xX]\s+)/)
    .map((p) => normalizeTextForMatch(p).replace(/\s+/g, ''))
    .filter((p) => p.length >= 2 && !GENERIC_LOCAL_ARTISTS.has(p));
  return Array.from(new Set(parts));
}

export function isCompatibleLocalFailover(
  original: Pick<MediaTrack, 'title' | 'artist' | 'durationSec' | 'versionTag'>,
  candidate: Pick<SearchResultItem, 'title' | 'artist' | 'durationSec' | 'versionTag'>,
): boolean {
  const origBase = normalizeTextForMatch(stripVersionDecorators(original.title));
  const candBase = normalizeTextForMatch(stripVersionDecorators(candidate.title));
  if (!origBase || !candBase) return false;

  const titleSimilar =
    origBase === candBase ||
    candBase.includes(origBase) ||
    origBase.includes(candBase);
  if (!titleSimilar) return false;

  // L2 / A09: Strictly separate original vs cover / live / instrumental / remix
  const origVer = original.versionTag || classifyTrackVersionTag(original.title, original.artist);
  const candVer = candidate.versionTag || classifyTrackVersionTag(candidate.title, candidate.artist);
  if (origVer !== candVer) return false;

  if (original.durationSec > 0 && candidate.durationSec > 0) {
    if (!isDurationCompatible(original.durationSec, candidate.durationSec)) {
      return false;
    }
  }

  // L2 / A08: NEVER allow conflicting artists (e.g. Alice vs Bob) even when titles match identically!
  const origTokens = extractArtistTokens(original.artist);
  if (origTokens.length > 0) {
    const candArtistTokens = extractArtistTokens(candidate.artist);
    const candTitleCompact = normalizeTextForMatch(candidate.title).replace(/\s+/g, '');
    const artistOverlap = origTokens.some((ot) =>
      candArtistTokens.some((ct) => ct === ot || (ot.length >= 2 && ct.length >= 2 && (ct.includes(ot) || ot.includes(ct)))),
    );
    if (!artistOverlap) {
      // Allow Bilibili uploader style only when candidate's title explicitly names the original artist
      const titleMentionsArtist = origTokens.some((ot) => candTitleCompact.includes(ot));
      if (!titleMentionsArtist) {
        return false;
      }
    }
  }

  return true;
}

async function probePlayableStream(
  rawUrl: string,
  referer?: string,
  cookie?: string,
): Promise<{ ok: boolean; finalUrl: string }> {
  let initialUrl: URL;
  try {
    initialUrl = new URL(rawUrl);
  } catch {
    return { ok: false, finalUrl: rawUrl };
  }
  if (
    (initialUrl.protocol !== 'https:' && initialUrl.protocol !== 'http:') ||
    isPrivateOrLoopbackHost(initialUrl.hostname)
  ) {
    return { ok: false, finalUrl: rawUrl };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let currentUrl = initialUrl;

  try {
    for (let hop = 0; hop < 4; hop++) {
      const useChinaHeaders = isAllowedProxyUrl(currentUrl.toString()).ok;
      // Security: NEVER transmit user cookies over plaintext HTTP or across origins on redirect
      const allowCookie =
        Boolean(cookie) &&
        currentUrl.protocol === 'https:' &&
        currentUrl.origin === initialUrl.origin;

      const res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          ...(useChinaHeaders ? getChinaMainlandHeaders() : {}),
          'User-Agent': UA,
          Range: 'bytes=0-1024',
          ...(referer ? { Referer: referer } : {}),
          ...(allowCookie ? { Cookie: cookie } : {}),
        },
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        void res.body?.cancel().catch(() => {});
        if (!loc) return { ok: false, finalUrl: currentUrl.toString() };
        let nextUrl: URL;
        try {
          nextUrl = new URL(loc, currentUrl);
        } catch {
          return { ok: false, finalUrl: currentUrl.toString() };
        }
        if (
          (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') ||
          isPrivateOrLoopbackHost(nextUrl.hostname)
        ) {
          return { ok: false, finalUrl: currentUrl.toString() };
        }
        currentUrl = nextUrl;
        continue;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const finalUrl = currentUrl.toString();
      void res.body?.cancel().catch(() => {});
      const isMediaContent =
        contentType.includes('audio') ||
        contentType.includes('video') ||
        contentType.includes('octet-stream') ||
        contentType.includes('mpegurl') ||
        contentType === '';
      const ok = res.ok && isMediaContent && !finalUrl.includes('/404');
      return { ok, finalUrl };
    }
    return { ok: false, finalUrl: currentUrl.toString() };
  } catch {
    return { ok: false, finalUrl: currentUrl.toString() };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSingleLocalTrackDirect(
  track: Pick<MediaTrack, 'source' | 'sourceId' | 'extraId' | 'bvid' | 'cid' | 'mediaKind' | 'directUrl'>,
  preferVideoMode: boolean,
  bilibiliMode: BilibiliSourceMode,
  cookies: ProviderAuthContext,
): Promise<ResolvedPlayback> {
  // Retired Kugou: ZERO network calls
  if (track.source === 'kugou') {
    return {
      mediaKind: 'audio',
      warning: '该曲目来自已下架的酷狗音源，请点击「重新匹配」替换为其他平台曲目。',
      playbackError: '音源已下架，可重新匹配',
    };
  }

  // Direct track (validate http/https URL; browser <audio>/<video> handles playback & runtime onError)
  if (track.source === 'direct' && track.directUrl) {
    try {
      const parsed = new URL(track.directUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          streamUrl: track.directUrl,
          mediaKind: track.mediaKind,
        };
      }
    } catch {
      // fall through
    }
    return {
      mediaKind: track.mediaKind,
      playbackError: '外部直链地址格式无效',
      warning: '外部直链地址格式无效',
    };
  }

  // Bilibili Audio
  if (track.source === 'bilibili_audio') {
    if (bilibiliMode === 'disabled') {
      return {
        mediaKind: 'audio',
        playbackError: '已禁用哔哩哔哩音乐音源，无法播放 B站曲目',
        warning: '已禁用哔哩哔哩音乐音源，请在「账号与音源」中启用后重试。',
      };
    }
    const sid = track.sourceId.replace(/^au/i, '').replace(/\D/g, '');
    const baseCookie = await buildBiliSessionCookie(cookies.bilibili);
    const qualities = cookies.bilibili ? [3, 2] : [2];
    for (const quality of qualities) {
      try {
        const res = await fetch(
          `https://www.bilibili.com/audio/music-service-c/web/url?sid=${sid}&privilege=2&quality=${quality}`,
          {
            headers: buildBiliHeaders(baseCookie),
            signal: AbortSignal.timeout(7000),
          },
        );
        if (res.ok) {
          const json = (await res.json()) as {
            code?: number;
            data?: { cdns?: string[] };
          };
          const cdnUrl = json.data?.cdns?.[0];
          if (cdnUrl && isAllowedProxyUrl(cdnUrl).ok) {
            const probe = await probePlayableStream(cdnUrl, 'https://www.bilibili.com/', baseCookie);
            if (probe.ok && isAllowedProxyUrl(probe.finalUrl).ok) {
              return {
                streamUrl: `/api/proxy/media?url=${encodeURIComponent(probe.finalUrl)}`,
                mediaKind: 'audio',
              };
            }
          }
        } else {
          void res.body?.cancel().catch(() => {});
        }
      } catch {
        // try next quality
      }
    }
    return {
      mediaKind: 'audio',
      playbackError: 'B站音频直链解析失败或受限',
      warning: cookies.bilibili
        ? '已使用你的B站账号请求音频直链，但该曲目暂不可用或受地区限制。'
        : 'B站音频直链解析受限，请扫码登录B站账号或允许自动换源。',
    };
  }

  // Bilibili Video
  if (track.source === 'bilibili_video') {
    if (bilibiliMode === 'disabled') {
      return {
        mediaKind: 'video',
        playbackError: '已禁用哔哩哔哩音乐音源，无法播放 B站曲目',
        warning: '已禁用哔哩哔哩音乐音源，请在「账号与音源」中启用后重试。',
      };
    }
    return resolveBilibiliVideoStream(track.bvid || track.sourceId, track.cid, preferVideoMode, cookies.bilibili);
  }

  // QQ Music (skipping 30s RS02 preview clips)
  if (track.source === 'qqmusic') {
    const songmid = track.sourceId.trim();
    const uin = extractQqUinFromCookie(cookies.qqmusic);
    const authst = extractQqAuthKeyFromCookie(cookies.qqmusic);
    const hasQqAuth = Boolean(cookies.qqmusic && (authst || uin !== '0'));
    const guid = '2796982635';

    const filenameCandidates: Array<string[] | undefined> = hasQqAuth
      ? [[`M800${songmid}.mp3`], [`M500${songmid}.mp3`], [`C400${songmid}.m4a`], undefined]
      : [[`C400${songmid}.m4a`], undefined];

    for (const filename of filenameCandidates) {
      try {
        const vkeyRes = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
          method: 'POST',
          headers: {
            ...getChinaMainlandHeaders(),
            'User-Agent': UA,
            Referer: 'https://y.qq.com/',
            Origin: 'https://y.qq.com',
            'Content-Type': 'application/json',
            ...(cookies.qqmusic ? { Cookie: cookies.qqmusic } : {}),
          },
          body: JSON.stringify({
            comm: {
              uin,
              format: 'json',
              ct: 24,
              cv: 4747474,
              platform: 'yqq.json',
              ...(authst ? { authst } : {}),
            },
            req_0: {
              module: 'vkey.GetVkeyServer',
              method: 'CgiGetVkey',
              param: {
                guid,
                songmid: [songmid],
                songtype: [0],
                uin,
                loginflag: 1,
                platform: '20',
                ...(filename ? { filename } : {}),
              },
            },
          }),
          signal: AbortSignal.timeout(7000),
        });
        if (!vkeyRes.ok) {
          void vkeyRes.body?.cancel().catch(() => {});
          continue;
        }
        const vj = (await vkeyRes.json()) as {
          req_0?: {
            data?: {
              sip?: string[];
              midurlinfo?: Array<{ purl?: string; filename?: string }>;
            };
          };
        };
        const info = vj.req_0?.data?.midurlinfo?.[0];
        const purl = info?.purl || '';
        const sip =
          vj.req_0?.data?.sip?.find((s) => s.startsWith('https://')) ||
          vj.req_0?.data?.sip?.[0] ||
          'https://isure.stream.qqmusic.qq.com/';
        const isPreview = /^RS02/i.test(info?.filename || '') || /\/RS02/i.test(purl);
        if (purl && !isPreview) {
          const fullUrl = `${sip.replace(/\/$/, '')}/${purl.replace(/^\//, '')}`;
          if (isAllowedProxyUrl(fullUrl).ok) {
            const probe = await probePlayableStream(fullUrl, 'https://y.qq.com/', cookies.qqmusic);
            if (probe.ok && isAllowedProxyUrl(probe.finalUrl).ok) {
              return {
                streamUrl: `/api/proxy/media?url=${encodeURIComponent(probe.finalUrl)}`,
                mediaKind: 'audio',
              };
            }
          }
        }
      } catch {
        // try next quality candidate
      }
    }

    return {
      mediaKind: 'audio',
      playbackError: hasQqAuth
        ? 'QQ音乐未返回完整直链（可能需绿钻/数字专辑或地区受限）'
        : 'QQ音乐音源需绿钻VIP或版权受限',
      warning: hasQqAuth
        ? '已使用你的 QQ 音乐凭证请求音源，但该曲目仍受数字专辑、绿钻权限或地区限制。'
        : '该 QQ 音乐曲目需要 VIP 凭证或受版权限制，可扫码登录 QQ 音乐或允许自动换源。',
    };
  }

  // NetEase Cloud Music (authenticated EAPI first; never accepts 30s trial clips)
  if (track.source === 'netease') {
    const cleanId = track.sourceId.replace(/\D/g, '');
    const hasNetEaseAuth = Boolean(cookies.netease && cookies.netease.trim());
    const neCookieHeader = buildNetEaseCookieHeader(cookies.netease);

    const eapiResult = await resolveNetEaseAuthenticatedUrl(cleanId, cookies.netease);
    if (eapiResult.fullUrl && isAllowedProxyUrl(eapiResult.fullUrl).ok) {
      const probe = await probePlayableStream(eapiResult.fullUrl, 'https://music.163.com/', neCookieHeader);
      if (probe.ok && isAllowedProxyUrl(probe.finalUrl).ok) {
        return {
          streamUrl: `/api/proxy/media?url=${encodeURIComponent(probe.finalUrl)}`,
          mediaKind: 'audio',
        };
      }
    }

    const outerUrl = `https://music.163.com/song/media/outer/url?id=${cleanId}.mp3`;
    const outerProbe = await probePlayableStream(outerUrl, 'https://music.163.com/', neCookieHeader);
    if (outerProbe.ok && isAllowedProxyUrl(outerProbe.finalUrl).ok) {
      return {
        streamUrl: `/api/proxy/media?url=${encodeURIComponent(outerProbe.finalUrl)}`,
        mediaKind: 'audio',
      };
    }

    return {
      mediaKind: 'audio',
      playbackError: hasNetEaseAuth
        ? '网易云未返回完整版权直链（可能版权下架、数字专辑或地区受限）'
        : '网易云音源为 VIP 或版权受限曲目',
      warning: hasNetEaseAuth
        ? '已使用你的网易云账号请求音源，但该曲目仍受版权或地区限制。'
        : '该网易云歌曲需要 VIP 权限或受版权限制，可扫码登录网易云或允许自动换源。',
    };
  }

  return {
    mediaKind: 'audio',
    playbackError: '未能解析该曲目的有效音频流',
    warning: '未能解析该曲目的有效音频流。',
  };
}

export async function resolveLocalTrackWithPolicy(
  track: MediaTrack,
  cookies: ProviderAuthContext,
  options: LocalPlaybackResolveOptions,
): Promise<ResolvedPlayback> {
  const timeoutMs = Math.max(3000, Math.min(30000, (options.policy?.resolveTimeoutSec || 10) * 1000));
  const triedKeys = new Set<string>(options.excludeKeys ? Array.from(options.excludeKeys) : []);
  const primaryKey = `${track.source}:${track.sourceId}`;

  const isSourceAllowedAtPlayback = (src: MediaSource): boolean => {
    if (src === 'kugou' || src === 'unknown' || src === 'folia') return false;
    if (src === 'direct') return true;
    if (src === 'bilibili_video' || src === 'bilibili_audio') {
      return options.bilibiliMode !== 'disabled';
    }
    if (src === 'netease') return options.enabledLocalSources.includes('netease');
    if (src === 'qqmusic') return options.enabledLocalSources.includes('qqmusic');
    return false;
  };

  // Retired Kugou / unknown never attempt network calls or automatic failover; user rematches explicitly
  if (track.source === 'kugou' || track.source === 'unknown') {
    return {
      mediaKind: 'audio',
      warning:
        track.source === 'kugou'
          ? '该曲目来自已下架的酷狗音源，请点击「重新匹配」替换为其他平台曲目。'
          : '该曲目为未知音源，请点击「重新匹配」替换为可用平台曲目。',
      playbackError: track.source === 'kugou' ? '音源已下架，可重新匹配' : '未知音源，可重新匹配',
      triedKeys: Array.from(triedKeys),
      failoverAttemptsUsed: 0,
    };
  }

  // Primary resolution (unless caller explicitly excluded primaryKey / skipPrimary)
  let primaryResult: ResolvedPlayback | null = null;
  if (!options.skipPrimary && !triedKeys.has(primaryKey)) {
    triedKeys.add(primaryKey);
    primaryResult = await withSoftTimeout<ResolvedPlayback>(
      resolveSingleLocalTrackDirect(track, options.preferVideoMode, options.bilibiliMode, cookies),
      timeoutMs,
      {
        mediaKind: track.mediaKind,
        playbackError: `音源解析超时（>${Math.round(timeoutMs / 1000)}s）`,
        warning: `音源解析超时（>${Math.round(timeoutMs / 1000)}s）`,
      },
    );
    if (primaryResult.streamUrl || primaryResult.embedUrl) {
      return {
        ...primaryResult,
        triedKeys: Array.from(triedKeys),
        failoverAttemptsUsed: 0,
      };
    }
  }

  // If failover disabled, return primary failure directly
  if (!options.policy?.enableFailover) {
    return {
      ...(primaryResult || {
        mediaKind: track.mediaKind,
        playbackError: '当前音源播放失败（未开启自动换源）',
        warning: '当前音源播放失败（未开启自动换源）',
      }),
      triedKeys: Array.from(triedKeys),
      failoverAttemptsUsed: 0,
    };
  }

  const maxAttempts = Math.max(0, Math.min(5, options.policy.maxFailoverAttempts ?? 2));
  if (maxAttempts === 0) {
    return {
      ...(primaryResult || {
        mediaKind: track.mediaKind,
        playbackError: '当前音源播放失败',
      }),
      triedKeys: Array.from(triedKeys),
      failoverAttemptsUsed: 0,
    };
  }

  const reasonPrefix = primaryResult?.playbackError || '原音源不可播';
  let attemptsUsed = 0;

  // 1. First try pre-merged alternate candidates — re-validated AT PLAYBACK TIME (L2 / D04)
  const alternates = Array.isArray(track.alternateCandidates) ? track.alternateCandidates : [];
  for (const alt of alternates) {
    if (attemptsUsed >= maxAttempts) break;
    // Re-check enabled platforms & bilibiliMode AT PLAYBACK TIME (catches platforms disabled while queued!)
    if (!isSourceAllowedAtPlayback(alt.source)) {
      continue;
    }
    if (!isCompatibleLocalFailover(track, alt)) {
      continue;
    }
    const altKey = `${alt.source}:${alt.sourceId}`;
    if (triedKeys.has(altKey)) continue;
    triedKeys.add(altKey);
    attemptsUsed += 1;

    const altResolved = await withSoftTimeout<ResolvedPlayback>(
      resolveSingleLocalTrackDirect(
        {
          source: alt.source,
          sourceId: alt.sourceId,
          extraId: alt.extraId,
          bvid: alt.bvid,
          cid: alt.cid,
          mediaKind: alt.mediaKind,
        },
        options.preferVideoMode,
        options.bilibiliMode,
        cookies,
      ),
      timeoutMs,
      { mediaKind: alt.mediaKind, playbackError: '备用音源解析超时' },
    );

    if (altResolved.streamUrl || altResolved.embedUrl) {
      return {
        ...altResolved,
        failoverSource: alt.source,
        failoverSourceId: alt.sourceId,
        fallbackBvid: alt.source === 'bilibili_video' ? alt.bvid || alt.sourceId : undefined,
        fallbackTitle: alt.title,
        failoverNote: `已自动换源至 ${alt.source === 'netease' ? '网易云' : alt.source === 'qqmusic' ? 'QQ音乐' : 'B站'}（${alt.title}）`,
        warning: `${reasonPrefix}，已自动换源至 ${alt.source === 'netease' ? '网易云' : alt.source === 'qqmusic' ? 'QQ音乐' : 'B站'}`,
        triedKeys: Array.from(triedKeys),
        failoverAttemptsUsed: attemptsUsed,
      };
    }
  }

  // 2. Dynamic cross-platform failover following user sourcePriority (respecting enabledLocalSources & bilibiliMode!)
  const candidatePlatforms: LocalPlatformSource[] = [];
  for (const plat of options.sourcePriority || DEFAULT_LOCAL_PRIORITY) {
    if (plat === 'bilibili') {
      if (options.bilibiliMode !== 'disabled' && !candidatePlatforms.includes('bilibili')) {
        candidatePlatforms.push('bilibili');
      }
    } else if (options.enabledLocalSources.includes(plat) && !candidatePlatforms.includes(plat)) {
      candidatePlatforms.push(plat);
    }
  }
  if (options.bilibiliMode !== 'disabled' && !candidatePlatforms.includes('bilibili')) {
    candidatePlatforms.push('bilibili');
  }

  const origPlat = sourceToPlatform(track.source);
  const query =
    track.artist && track.artist !== '未知歌手' && track.artist !== '自定义外部直链'
      ? `${stripVersionDecorators(track.title)} ${track.artist.split(/\s*[/／、,&，]\s*/)[0]}`
      : stripVersionDecorators(track.title);

  for (const plat of candidatePlatforms) {
    if (attemptsUsed >= maxAttempts) break;
    // Skip re-searching the exact same platform that already failed unless it's Bilibili fallback
    if (plat === origPlat && plat !== 'bilibili') continue;

    let matches: SearchResultItem[] = [];
    if (plat === 'netease') {
      matches = await withSoftTimeout(searchNetEase(query, 5, cookies.netease), 4500, []);
    } else if (plat === 'qqmusic') {
      matches = await withSoftTimeout(searchQQMusic(query, 5, cookies.qqmusic), 4500, []);
    } else if (plat === 'bilibili') {
      matches = await withSoftTimeout(searchBilibiliVideo(query, 5, cookies.bilibili), 4500, []);
    }

    const compatible = matches.find((cand) => {
      if (!isSourceAllowedAtPlayback(cand.source)) return false;
      const k = `${cand.source}:${cand.sourceId}`;
      if (triedKeys.has(k)) return false;
      return isCompatibleLocalFailover(track, cand);
    });
    if (!compatible) continue;

    const k = `${compatible.source}:${compatible.sourceId}`;
    triedKeys.add(k);
    attemptsUsed += 1;

    const resolved = await withSoftTimeout<ResolvedPlayback>(
      resolveSingleLocalTrackDirect(
        {
          source: compatible.source,
          sourceId: compatible.sourceId,
          extraId: compatible.extraId,
          bvid: compatible.bvid,
          cid: compatible.cid,
          mediaKind: compatible.mediaKind,
        },
        options.preferVideoMode,
        options.bilibiliMode,
        cookies,
      ),
      timeoutMs,
      { mediaKind: compatible.mediaKind, playbackError: '换源解析超时' },
    );

    if (resolved.streamUrl || resolved.embedUrl) {
      const label = plat === 'netease' ? '网易云' : plat === 'qqmusic' ? 'QQ音乐' : 'B站';
      return {
        ...resolved,
        failoverSource: compatible.source,
        failoverSourceId: compatible.sourceId,
        fallbackBvid: compatible.source === 'bilibili_video' ? compatible.bvid || compatible.sourceId : undefined,
        fallbackTitle: compatible.title,
        failoverNote: `已自动换源至 ${label}（${compatible.sourceId}）`,
        warning: `${reasonPrefix}，已自动换源至 ${label}`,
        triedKeys: Array.from(triedKeys),
        failoverAttemptsUsed: attemptsUsed,
      };
    }
  }

  return {
    mediaKind: track.mediaKind,
    playbackError: primaryResult?.playbackError || '当前曲目及备用音源均不可播放',
    warning: primaryResult?.warning || '当前曲目及备用音源均不可播放',
    triedKeys: Array.from(triedKeys),
    failoverAttemptsUsed: attemptsUsed,
  };
}

export async function resolveTrackPlayback(
  track: MediaTrack,
  preferVideoMode: boolean,
  autoVipFallback: boolean,
  cookies: ProviderAuthContext,
): Promise<ResolvedPlayback> {
  // Folia Stage track (direct call kept for backward compatibility; RoomManager handles single-output)
  if (track.source === 'folia') {
    if (!cookies.folia?.enabled) {
      const msg = 'Folia 舞台联动未启用，请先在「Folia 舞台」中开启并连接本地 Folia。';
      return {
        mediaKind: 'audio',
        playbackEngine: 'folia',
        externalPlaybackStarted: false,
        playbackError: msg,
        warning: msg,
        foliaErrorCode: 'FOLIA_DISABLED',
      };
    }

    const pushed = await triggerFoliaStagePlay(track, cookies.folia.baseUrl, cookies.folia.token);
    if (pushed.ok) {
      return {
        mediaKind: 'audio',
        playbackEngine: 'folia',
        externalPlaybackStarted: true,
        foliaSongRef: pushed.songRef,
      };
    }

    return {
      mediaKind: 'audio',
      playbackEngine: 'folia',
      externalPlaybackStarted: false,
      playbackError: pushed.message,
      warning: pushed.message,
      foliaSongRef: pushed.songRef,
      foliaErrorCode: pushed.errorCode,
    };
  }

  return resolveLocalTrackWithPolicy(track, cookies, {
    preferVideoMode,
    bilibiliMode: autoVipFallback ? 'fallback_only' : 'disabled',
    enabledLocalSources: ['netease', 'qqmusic'],
    sourcePriority: DEFAULT_LOCAL_PRIORITY,
    policy: {
      enableFailover: autoVipFallback,
      skipWhenAllFailed: true,
      resolveTimeoutSec: 10,
      maxFailoverAttempts: 2,
    },
  });
}

async function resolveBilibiliVideoStream(
  bvid: string,
  knownCid: number | undefined,
  preferVideoMode: boolean,
  biliCookie?: string,
): Promise<ResolvedPlayback> {
  const baseCookie = await buildBiliSessionCookie(biliCookie);
  const isLoggedIn = Boolean(biliCookie && biliCookie.trim());
  let cid = knownCid;

  if (!cid) {
    const info = await getBilibiliVideoInfo(bvid, baseCookie);
    cid = info?.cid;
  }

  const embedUrl = `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}${cid ? `&cid=${cid}` : ''}&autoplay=1&high_quality=1&danmaku=0`;

  if (!cid) {
    return {
      mediaKind: 'video',
      embedUrl,
      warning: '未获取到分P信息，已启用B站官方嵌入式播放器。',
    };
  }

  // Do NOT pass platform=html5 for DASH/authenticated requests, because platform=html5 ignores SESSDATA VIP
  // and forces low-bitrate public MP4 fallback.
  const queryUrls = preferVideoMode
    ? isLoggedIn
      ? [
          `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=80&fnval=1&fourk=1&high_quality=1`,
          `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
        ]
      : [
          `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
        ]
    : [
        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=${isLoggedIn ? 112 : 64}&fnval=4048&fourk=1`,
        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
      ];

  for (const playUrl of queryUrls) {
    try {
      const playRes = await fetch(playUrl, {
        headers: buildBiliHeaders(baseCookie),
        signal: AbortSignal.timeout(7000),
      });

      if (!playRes.ok) {
        void playRes.body?.cancel().catch(() => {});
        continue;
      }
      const json = (await playRes.json()) as {
        code?: number;
        data?: {
          durl?: Array<{ url?: string; backup_url?: string[] }>;
          dash?: {
            flac?: {
              audio?: { baseUrl?: string; base_url?: string; bandwidth?: number } | null;
            } | null;
            audio?: Array<{ baseUrl?: string; base_url?: string; bandwidth?: number }>;
          };
        };
      };

      if (json.code === 0 && json.data) {
        if (!preferVideoMode) {
          // Prefer Hi-Res FLAC audio when logged-in VIP unlocks it, then highest-bandwidth DASH audio
          const flacUrl = json.data.dash?.flac?.audio?.baseUrl || json.data.dash?.flac?.audio?.base_url;
          if (flacUrl && isAllowedProxyUrl(flacUrl).ok) {
            return {
              streamUrl: `/api/proxy/media?url=${encodeURIComponent(flacUrl)}`,
              mediaKind: 'audio',
              embedUrl,
            };
          }
          if (json.data.dash?.audio?.length) {
            const sortedAudio = [...json.data.dash.audio].sort(
              (a, b) => (b.bandwidth || 0) - (a.bandwidth || 0),
            );
            const audioUrl = sortedAudio[0]?.baseUrl || sortedAudio[0]?.base_url;
            if (audioUrl && isAllowedProxyUrl(audioUrl).ok) {
              return {
                streamUrl: `/api/proxy/media?url=${encodeURIComponent(audioUrl)}`,
                mediaKind: 'audio',
                embedUrl,
              };
            }
          }
        }

        const mp4Url = json.data.durl?.[0]?.url || json.data.durl?.[0]?.backup_url?.[0];
        if (mp4Url && isAllowedProxyUrl(mp4Url).ok) {
          return {
            streamUrl: `/api/proxy/media?url=${encodeURIComponent(mp4Url)}`,
            mediaKind: preferVideoMode ? 'video' : 'audio',
            embedUrl,
          };
        }
      }
    } catch {
      // try next playurl variant
    }
  }

  return {
    mediaKind: 'video',
    embedUrl,
    warning: '已切换为B站原生内嵌播放器（支持完整音视频播放）。',
  };
}

// ==========================================
// Bilibili Real QR Code Login Flow
// ==========================================

export async function generateBiliQrLogin(): Promise<{
  qrcodeKey: string;
  url: string;
  qrDataUrl: string;
}> {
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.bilibili.com/',
    },
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    throw new Error('无法连接B站扫码登录接口，请稍后重试');
  }
  const json = (await res.json()) as {
    code?: number;
    data?: { url?: string; qrcode_key?: string };
  };
  if (json.code !== 0 || !json.data?.url || !json.data?.qrcode_key) {
    throw new Error('B站二维码生成失败');
  }
  const qrDataUrl = await QRCode.toDataURL(json.data.url, {
    width: 240,
    margin: 2,
    color: { dark: '#0f172a', light: '#ffffff' },
  });
  return {
    qrcodeKey: json.data.qrcode_key,
    url: json.data.url,
    qrDataUrl,
  };
}

export async function pollBiliQrLogin(qrcodeKey: string): Promise<{
  status: 'waiting' | 'scanned' | 'expired' | 'confirmed';
  message: string;
  cookieString?: string;
  profile?: AccountProfile;
}> {
  const res = await fetch(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`,
    {
      headers: {
        'User-Agent': UA,
        Referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(7000),
    },
  );
  if (!res.ok) {
    throw new Error('B站登录状态轮询失败');
  }
  const json = (await res.json()) as {
    code?: number;
    data?: { code?: number; message?: string; url?: string };
  };
  const pollCode = json.data?.code;
  if (pollCode === 86101) {
    return { status: 'waiting', message: '等待使用哔哩哔哩 App 扫码' };
  }
  if (pollCode === 86090) {
    return { status: 'scanned', message: '已扫码，请在手机上点击确认登录' };
  }
  if (pollCode === 86038) {
    return { status: 'expired', message: '二维码已失效，请重新生成' };
  }
  if (pollCode === 0) {
    const cookieMap = new Map<string, string>();
    // Extract from Set-Cookie headers (latest non-empty value wins)
    const rawSetCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_-]+=)/);

    for (const c of rawSetCookies) {
      const pair = c.split(';')[0]?.trim();
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (key && val) {
        cookieMap.set(key, val);
      }
    }

    // Also parse query parameters from data.url if present
    if (json.data?.url) {
      try {
        const u = new URL(json.data.url);
        for (const key of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5']) {
          const val = u.searchParams.get(key)?.trim();
          if (val && !cookieMap.has(key)) {
            cookieMap.set(key, val);
          }
        }
      } catch {
        // ignore url parse errors
      }
    }

    const cookieString = Array.from(cookieMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    const profile = await verifyBilibiliCookie(cookieString);
    return {
      status: 'confirmed',
      message: 'B站账号登录成功',
      cookieString,
      profile,
    };
  }

  return { status: 'waiting', message: json.data?.message || '等待确认中...' };
}

export interface DetailedAccountVerifyResult {
  ok: boolean;
  status: 'verified' | 'invalid' | 'network_error';
  profile?: AccountProfile;
  error?: string;
}

export async function verifyBilibiliCookieDetailed(
  rawCookie: string,
): Promise<DetailedAccountVerifyResult> {
  const cleaned = rawCookie.trim();
  if (!cleaned) {
    return { ok: false, status: 'invalid', error: 'B站 Cookie 为空' };
  }
  const cookieHeader = cleaned.includes('SESSDATA=') ? cleaned : `SESSDATA=${cleaned}`;
  try {
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        'User-Agent': UA,
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
        Cookie: cookieHeader,
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { ok: false, status: 'network_error', error: `B站验证接口返回 HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      code?: number;
      data?: {
        isLogin?: boolean;
        mid?: number;
        uname?: string;
        face?: string;
        vipLabel?: { text?: string };
        vipStatus?: number;
      };
    };
    if (json.code !== 0 || !json.data?.isLogin) {
      return { ok: false, status: 'invalid', error: 'B站 Cookie 无效或已过期，请重新扫码或更新 SESSDATA' };
    }
    return {
      ok: true,
      status: 'verified',
      profile: {
        loggedIn: true,
        uid: String(json.data.mid || ''),
        nickname: json.data.uname || 'B站用户',
        avatarUrl: normalizeCoverUrl(json.data.face),
        vipLabel: json.data.vipLabel?.text || (json.data.vipStatus ? '大会员' : '正式会员'),
        updatedAt: Date.now(),
        verificationStatus: 'verified',
        verificationMessage: '凭证已验证',
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 'network_error',
      error: err instanceof Error ? `网络异常：${err.message}` : '无法连接 B站验证接口',
    };
  }
}

export async function verifyBilibiliCookie(rawCookie: string): Promise<AccountProfile> {
  const res = await verifyBilibiliCookieDetailed(rawCookie);
  if (!res.ok || !res.profile) {
    throw new Error(res.error || '验证B站凭证失败');
  }
  return res.profile;
}

export async function generateNetEaseQrLogin(): Promise<{
  unikey: string;
  url: string;
  qrDataUrl: string;
}> {
  const res = await fetch('https://music.163.com/api/login/qrcode/unikey?type=1', {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Referer: 'https://music.163.com/',
      Cookie: 'os=pc; appver=2.9.7',
    },
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    throw new Error('无法连接网易云音乐扫码登录接口，请稍后重试');
  }
  const json = (await res.json()) as {
    code?: number;
    unikey?: string;
  };
  if (json.code !== 200 || !json.unikey) {
    throw new Error('网易云音乐二维码生成失败');
  }
  const url = `https://music.163.com/login?codekey=${encodeURIComponent(json.unikey)}`;
  const qrDataUrl = await QRCode.toDataURL(url, {
    width: 240,
    margin: 2,
    color: { dark: '#0f172a', light: '#ffffff' },
  });
  return {
    unikey: json.unikey,
    url,
    qrDataUrl,
  };
}

export async function pollNetEaseQrLogin(unikey: string): Promise<{
  status: 'waiting' | 'scanned' | 'expired' | 'confirmed';
  message: string;
  cookieString?: string;
  profile?: AccountProfile;
}> {
  const res = await fetch(
    `https://music.163.com/api/login/qrcode/client/login?type=1&key=${encodeURIComponent(unikey)}`,
    {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        Cookie: 'os=pc; appver=2.9.7',
      },
      signal: AbortSignal.timeout(7000),
    },
  );
  if (!res.ok) {
    throw new Error('网易云音乐登录状态轮询失败');
  }
  const json = (await res.json()) as {
    code?: number;
    message?: string;
    nickname?: string;
    avatarUrl?: string;
  };

  if (json.code === 801) {
    return { status: 'waiting', message: '等待使用网易云音乐 App 扫码' };
  }
  if (json.code === 802) {
    const who = json.nickname ? `（${json.nickname}）` : '';
    return { status: 'scanned', message: `已扫码${who}，请在手机上点击确认登录` };
  }
  if (json.code === 800) {
    return { status: 'expired', message: '二维码已失效，请重新生成' };
  }
  if (json.code === 803) {
    const cookieMap = new Map<string, string>();
    const rawSetCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_-]+=)/);

    for (const c of rawSetCookies) {
      const pair = c.split(';')[0]?.trim();
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (key && val) {
        cookieMap.set(key, val);
      }
    }

    const cookieString = Array.from(cookieMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (!cookieMap.has('MUSIC_U')) {
      throw new Error('扫码成功但未获取到网易云登录凭证，请重试');
    }

    const verified = await verifyNetEaseCookieDetailed(cookieString);
    const profile: AccountProfile =
      verified.ok && verified.profile
        ? verified.profile
        : {
            loggedIn: true,
            nickname: json.nickname || '网易云用户',
            avatarUrl: normalizeCoverUrl(json.avatarUrl),
            vipLabel: '已登录',
            updatedAt: Date.now(),
            verificationStatus: 'pending',
            verificationMessage: '等待验证凭证状态',
          };

    return {
      status: 'confirmed',
      message: '网易云音乐账号登录成功',
      cookieString,
      profile,
    };
  }

  return { status: 'waiting', message: json.message || '等待扫码确认...' };
}

export async function verifyNetEaseCookieDetailed(
  rawCookie: string,
): Promise<DetailedAccountVerifyResult> {
  const cleaned = rawCookie.trim();
  if (!cleaned) {
    return { ok: false, status: 'invalid', error: '网易云 Cookie 为空' };
  }
  const cookieHeader = cleaned.includes('MUSIC_U=') ? cleaned : `MUSIC_U=${cleaned}`;
  try {
    const res = await fetch('https://music.163.com/api/nuser/account/get', {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        Cookie: cookieHeader,
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { ok: false, status: 'network_error', error: `网易云验证接口返回 HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      code?: number;
      account?: { id?: number; vipType?: number };
      profile?: { userId?: number; nickname?: string; avatarUrl?: string; vipType?: number };
    };
    if (!json.profile?.nickname && !json.account?.id) {
      return { ok: false, status: 'invalid', error: '网易云 MUSIC_U 无效或已过期，请重新扫码或更新' };
    }
    const vipType = json.profile?.vipType || json.account?.vipType || 0;
    return {
      ok: true,
      status: 'verified',
      profile: {
        loggedIn: true,
        uid: String(json.profile?.userId || json.account?.id || ''),
        nickname: json.profile?.nickname || '网易云用户',
        avatarUrl: normalizeCoverUrl(json.profile?.avatarUrl),
        vipLabel: vipType > 0 ? '黑胶 VIP' : '普通用户',
        updatedAt: Date.now(),
        verificationStatus: 'verified',
        verificationMessage: '凭证已验证',
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 'network_error',
      error: err instanceof Error ? `网络异常：${err.message}` : '无法连接网易云验证接口',
    };
  }
}

export async function verifyNetEaseCookie(rawCookie: string): Promise<AccountProfile> {
  const res = await verifyNetEaseCookieDetailed(rawCookie);
  if (!res.ok || !res.profile) {
    throw new Error(res.error || '验证网易云音乐凭证失败');
  }
  return res.profile;
}

// ==========================================
// QQ Music Real QR Login & Strict Cookie Verification
// ==========================================

interface QqQrSessionRecord {
  qrsig: string;
  ptLoginSig: string;
  /** Temporary auth-flow cookies scoped strictly to ptlogin2.qq.com / graph.qq.com */
  ptAuthJar: Map<string, string>;
  /** Allowlisted QQ Music session cookies persisted only after verification */
  musicSessionJar: Map<string, string>;
  createdAt: number;
  expiresAt: number;
}

const QQ_QR_SESSIONS = new Map<string, QqQrSessionRecord>();
const QQ_QR_TTL_MS = 5 * 60 * 1000;

// Only persist essential QQ Music session cookies; never persist temporary ptlogin2/graph auth cookies
const QQ_MUSIC_SESSION_COOKIE_ALLOWLIST = new Set([
  'uin',
  'p_uin',
  'qqmusic_key',
  'qm_keyst',
  'euin',
  'login_type',
  'wxuin',
  'wxrefresh_token',
  'psrf_qqopenid',
  'psrf_musickey_createtime',
  'psrf_qqrefresh_token',
  'psrf_qqaccess_token',
  'tmeLoginType',
]);

function cleanupExpiredQqQrSessions(): void {
  const now = Date.now();
  for (const [id, sess] of QQ_QR_SESSIONS.entries()) {
    if (sess.expiresAt <= now) {
      QQ_QR_SESSIONS.delete(id);
    }
  }
}

function extractSetCookies(res: Response): Array<[string, string]> {
  const rawSetCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_-]+=)/);
  const out: Array<[string, string]> = [];
  for (const raw of rawSetCookies) {
    const pair = raw.split(';')[0]?.trim();
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1).trim();
    if (key && val && val !== 'deleted') {
      out.push([key, val]);
    }
  }
  return out;
}

function serializeCookieJar(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function recordQqScopedCookies(sess: QqQrSessionRecord, targetUrl: string, pairs: Array<[string, string]>): void {
  let host = '';
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    host = '';
  }
  const isMusicHost = host === 'y.qq.com' || host.endsWith('.y.qq.com');
  for (const [k, v] of pairs) {
    if (isMusicHost) {
      if (QQ_MUSIC_SESSION_COOKIE_ALLOWLIST.has(k)) {
        sess.musicSessionJar.set(k, v);
      }
    } else {
      sess.ptAuthJar.set(k, v);
      // Only mirror verified QQ Music session tokens (never qrsig/pt_login_sig/p_skey/superkey)
      if (QQ_MUSIC_SESSION_COOKIE_ALLOWLIST.has(k)) {
        sess.musicSessionJar.set(k, v);
      }
    }
  }
}

function computeQqPtqrToken(qrsig: string): number {
  let e = 0;
  for (let i = 0; i < qrsig.length; i++) {
    e += (e << 5) + qrsig.charCodeAt(i);
  }
  return 2147483647 & e;
}

function computeQqGtk(pSkey: string): number {
  let hash = 5381;
  for (let i = 0; i < pSkey.length; i++) {
    hash += (hash << 5) + pSkey.charCodeAt(i);
  }
  return hash & 2147483647;
}

function isAllowedQqAuthUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    if (isPrivateOrLoopbackHost(u.hostname)) return false;
    const host = u.hostname.toLowerCase();
    return host === 'qq.com' || host.endsWith('.qq.com');
  } catch {
    return false;
  }
}

export async function generateQQMusicQrLogin(): Promise<{
  qrSessionId: string;
  qrDataUrl: string;
}> {
  cleanupExpiredQqQrSessions();
  const ptAuthJar = new Map<string, string>();
  const musicSessionJar = new Map<string, string>();
  let ptLoginSig = '';

  // Step 1: Fetch pt_login_sig from QQ Music OAuth entry (best-effort)
  try {
    const xloginRes = await fetch(
      'https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=716027609&daid=383&style=33&login_text=%E7%99%BB%E5%BD%95&hide_title_bar=1&hide_border=1&target=self&s_url=https%3A%2F%2Fgraph.qq.com%2Foauth2.0%2Flogin_jump&pt_3rd_aid=100497308&pt_feedback_link=https%3A%2F%2Fsupport.qq.com%2Fproducts%2F77942',
      {
        headers: {
          'User-Agent': UA,
          Referer: 'https://y.qq.com/',
        },
        signal: AbortSignal.timeout(7000),
      },
    );
    for (const [k, v] of extractSetCookies(xloginRes)) {
      ptAuthJar.set(k, v);
      if (k === 'pt_login_sig') ptLoginSig = v;
    }
    void xloginRes.body?.cancel().catch(() => {});
  } catch {
    // proceed to ptqrshow
  }

  // Step 2: Fetch real QQ QR image & qrsig cookie
  const qrRes = await fetch(
    `https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=72&v=4&t=${Math.random()}&daid=383&pt_3rd_aid=100497308`,
    {
      headers: {
        'User-Agent': UA,
        Referer: 'https://xui.ptlogin2.qq.com/',
        ...(ptAuthJar.size > 0 ? { Cookie: serializeCookieJar(ptAuthJar) } : {}),
      },
      signal: AbortSignal.timeout(7000),
    },
  );
  if (!qrRes.ok) {
    void qrRes.body?.cancel().catch(() => {});
    throw new Error('无法连接 QQ 音乐扫码登录接口，请稍后重试');
  }

  let qrsig = '';
  for (const [k, v] of extractSetCookies(qrRes)) {
    ptAuthJar.set(k, v);
    if (k === 'qrsig') qrsig = v;
  }

  const buf = Buffer.from(await qrRes.arrayBuffer());
  if (!qrsig || buf.length < 32) {
    throw new Error('QQ 音乐二维码生成失败（未获取到有效 qrsig）');
  }

  const contentType = qrRes.headers.get('content-type') || 'image/png';
  const qrDataUrl = `data:${contentType.split(';')[0]};base64,${buf.toString('base64')}`;
  const qrSessionId = crypto.randomUUID();
  const now = Date.now();
  QQ_QR_SESSIONS.set(qrSessionId, {
    qrsig,
    ptLoginSig,
    ptAuthJar,
    musicSessionJar,
    createdAt: now,
    expiresAt: now + QQ_QR_TTL_MS,
  });

  return { qrSessionId, qrDataUrl };
}

export function cancelQQMusicQrLogin(qrSessionId: string): void {
  if (qrSessionId) {
    QQ_QR_SESSIONS.delete(qrSessionId);
  }
}

export async function pollQQMusicQrLogin(qrSessionId: string): Promise<{
  status: 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'cancelled' | 'invalid' | 'network_error';
  message: string;
  cookieString?: string;
  profile?: AccountProfile;
}> {
  cleanupExpiredQqQrSessions();
  const sess = QQ_QR_SESSIONS.get(qrSessionId);
  if (!sess) {
    return { status: 'expired', message: '扫码会话已失效或已取消，请重新生成二维码' };
  }

  const ptqrtoken = computeQqPtqrToken(sess.qrsig);
  const pollUrl =
    `https://ssl.ptlogin2.qq.com/ptqrlogin?u1=${encodeURIComponent('https://graph.qq.com/oauth2.0/login_jump')}` +
    `&ptqrtoken=${ptqrtoken}&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052` +
    `&action=0-0-${Date.now()}&js_ver=20102616&js_type=1&login_sig=${encodeURIComponent(sess.ptLoginSig)}` +
    `&pt_uistyle=40&aid=716027609&daid=383&pt_3rd_aid=100497308&has_onekey=1`;

  let bodyText = '';
  try {
    const res = await fetch(pollUrl, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://xui.ptlogin2.qq.com/',
        Cookie: serializeCookieJar(sess.ptAuthJar),
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { status: 'network_error', message: `QQ 扫码状态接口异常 (HTTP ${res.status})` };
    }
    recordQqScopedCookies(sess, pollUrl, extractSetCookies(res));
    bodyText = await res.text();
  } catch (err) {
    return {
      status: 'network_error',
      message: err instanceof Error ? `网络异常：${err.message}` : '无法连接 QQ 扫码状态接口',
    };
  }

  // ptuiCB('<code>','<subcode>','<redirectUrl>','<status>','<msg>','<nickname>')
  const match = bodyText.match(
    /ptuiCB\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'(?:\s*,\s*'([^']*)')?/,
  );
  if (!match) {
    return { status: 'invalid', message: '无法解析 QQ 扫码接口响应，请重试或改用手动 Cookie' };
  }

  const code = match[1];
  const redirectUrl = match[3] || '';
  const serverMsg = match[5] || '';
  const nick = match[6] || '';

  if (code === '66') {
    return { status: 'waiting', message: '等待使用手机 QQ 扫描二维码' };
  }
  if (code === '67') {
    return { status: 'scanned', message: '已扫码，请在手机 QQ 上点击确认登录' };
  }
  if (code === '65') {
    QQ_QR_SESSIONS.delete(qrSessionId);
    return { status: 'expired', message: '二维码已过期，请重新生成' };
  }
  if (code === '68') {
    QQ_QR_SESSIONS.delete(qrSessionId);
    return { status: 'cancelled', message: '已在手机端取消本次登录' };
  }
  if (code !== '0') {
    QQ_QR_SESSIONS.delete(qrSessionId);
    return { status: 'invalid', message: serverMsg || `QQ 扫码登录未通过（错误码 ${code}）` };
  }

  // Code === '0': follow allowlisted *.qq.com redirects with domain-scoped cookies
  QQ_QR_SESSIONS.delete(qrSessionId);
  let nextUrl = redirectUrl;
  for (let hop = 0; hop < 5 && nextUrl; hop++) {
    if (!isAllowedQqAuthUrl(nextUrl)) break;
    try {
      const hopHost = new URL(nextUrl).hostname.toLowerCase();
      const isMusicHost = hopHost === 'y.qq.com' || hopHost.endsWith('.y.qq.com');
      const scopedCookie = serializeCookieJar(isMusicHost ? sess.musicSessionJar : sess.ptAuthJar);
      const hopRes = await fetch(nextUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': UA,
          Referer: isMusicHost ? 'https://y.qq.com/' : 'https://xui.ptlogin2.qq.com/',
          ...(scopedCookie ? { Cookie: scopedCookie } : {}),
        },
        signal: AbortSignal.timeout(7000),
      });
      recordQqScopedCookies(sess, nextUrl, extractSetCookies(hopRes));
      const loc = hopRes.headers.get('location');
      void hopRes.body?.cancel().catch(() => {});
      if (loc && hopRes.status >= 300 && hopRes.status < 400) {
        nextUrl = new URL(loc, nextUrl).toString();
        continue;
      }
      break;
    } catch {
      break;
    }
  }

  // Attempt QQ Music OAuth authorize exchange if p_skey is present in ptAuthJar
  const pSkey = sess.ptAuthJar.get('p_skey');
  if (pSkey && !sess.musicSessionJar.has('qqmusic_key') && !sess.musicSessionJar.has('qm_keyst')) {
    try {
      const gTk = computeQqGtk(pSkey);
      const authRes = await fetch('https://graph.qq.com/oauth2.0/authorize', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'User-Agent': UA,
          Referer: 'https://graph.qq.com/oauth2.0/show',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: serializeCookieJar(sess.ptAuthJar),
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: '100497308',
          redirect_uri: 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https%3A%2F%2Fy.qq.com%2F',
          scope: 'get_user_info,get_app_friends',
          state: 'state',
          switch: '',
          from_ptlogin: '1',
          src: '1',
          update_auth: '1',
          openapi: '80901010_1030',
          g_tk: String(gTk),
          auth_time: String(Date.now()),
          ui: crypto.randomUUID().toUpperCase(),
        }).toString(),
        signal: AbortSignal.timeout(7000),
      });
      recordQqScopedCookies(sess, 'https://graph.qq.com/oauth2.0/authorize', extractSetCookies(authRes));
      const loc = authRes.headers.get('location') || '';
      void authRes.body?.cancel().catch(() => {});
      const codeMatch = loc.match(/[?&]code=([^&]+)/i);
      if (codeMatch?.[1]) {
        const musicCookieHeader = serializeCookieJar(sess.musicSessionJar);
        const loginRes = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
          method: 'POST',
          headers: {
            'User-Agent': UA,
            Referer: 'https://y.qq.com/',
            Origin: 'https://y.qq.com',
            'Content-Type': 'application/json',
            ...(musicCookieHeader ? { Cookie: musicCookieHeader } : {}),
          },
          body: JSON.stringify({
            comm: { g_tk: gTk, platform: 'yqq', ct: 24, cv: 0 },
            req: {
              module: 'QQConnectLogin.LoginServer',
              method: 'QQLogin',
              param: { code: codeMatch[1] },
            },
          }),
          signal: AbortSignal.timeout(7000),
        });
        recordQqScopedCookies(sess, 'https://u.y.qq.com/cgi-bin/musicu.fcg', extractSetCookies(loginRes));
        if (loginRes.ok) {
          const lj = (await loginRes.json().catch(() => ({}))) as {
            req?: { data?: { musickey?: string; musicid?: number | string } };
          };
          if (lj.req?.data?.musickey) {
            sess.musicSessionJar.set('qqmusic_key', String(lj.req.data.musickey));
          }
          if (lj.req?.data?.musicid) {
            sess.musicSessionJar.set('uin', String(lj.req.data.musicid));
          }
        } else {
          void loginRes.body?.cancel().catch(() => {});
        }
      }
    } catch {
      // fall through to strict verification below
    }
  }

  // Only persist allowlisted QQ Music session cookies (never temporary ptlogin/graph cookies)
  const cookieString = serializeCookieJar(sess.musicSessionJar);
  const verified = await verifyQQMusicCookieDetailed(cookieString);
  if (verified.ok && verified.profile) {
    if (nick && (!verified.profile.nickname || verified.profile.nickname.startsWith('QQ用户'))) {
      verified.profile.nickname = nick;
    }
    return {
      status: 'confirmed',
      message: 'QQ 音乐账号扫码登录成功',
      cookieString,
      profile: verified.profile,
    };
  }

  if (verified.status === 'network_error') {
    return {
      status: 'network_error',
      message: verified.error || '扫码已确认，但校验 QQ 音乐登录态时发生网络异常，请重试。',
    };
  }

  return {
    status: 'invalid',
    message:
      verified.error ||
      '扫码已确认，但未能换取有效的 QQ 音乐登录态（可能需在网页端完成一次授权或使用高级选项粘贴 Cookie）。',
  };
}

export async function verifyQQMusicCookieDetailed(
  rawCookie: string,
): Promise<DetailedAccountVerifyResult> {
  const cleaned = rawCookie.trim();
  if (!cleaned) {
    return {
      ok: false,
      status: 'invalid',
      error: '请提供有效的 QQ 音乐 Cookie（需包含 qqmusic_key / qm_keyst 与 uin）',
    };
  }
  const authKey = extractQqAuthKeyFromCookie(cleaned);
  const uin = extractQqUinFromCookie(cleaned);
  if (!authKey || uin === '0') {
    return {
      ok: false,
      status: 'invalid',
      error: '未在 Cookie 中检测到完整的 qqmusic_key / qm_keyst 与 uin，请扫码登录或复制完整 Cookie',
    };
  }

  // S1 / C02: Strictly verify against authenticated u.y.qq.com musicu.fcg session endpoint.
  // NEVER trust public profile homepage endpoints (fcg_get_profile_homepage.fcg returns public nickname even when session is expired/forged).
  try {
    const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: 'https://y.qq.com/',
        Origin: 'https://y.qq.com',
        'Content-Type': 'application/json',
        Cookie: cleaned,
      },
      body: JSON.stringify({
        comm: { ct: 24, cv: 4747474, format: 'json', uin, authst: authKey },
        user: {
          module: 'music.user.UserInfoServer',
          method: 'GetUserInfo',
          param: { uin: Number(uin) || 0 },
        },
        session: {
          module: 'music.login.LoginServer',
          method: 'CheckLogin',
          param: {},
        },
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: 'network_error',
        error: `QQ 音乐认证接口返回 HTTP ${res.status}`,
      };
    }

    const json = (await res.json()) as {
      code?: number;
      session?: {
        code?: number;
        data?: { isLogin?: boolean; loginStatus?: number; uin?: number | string };
      };
      user?: {
        code?: number;
        data?: {
          nick?: string;
          nickname?: string;
          headurl?: string;
          vip?: number;
          uin?: number | string;
          isLogin?: boolean;
          publicOnly?: boolean;
        };
      };
    };

    if (typeof json.code === 'number' && json.code !== 0) {
      return {
        ok: false,
        status: 'invalid',
        error: 'QQ 音乐登录态鉴权未通过，请重新扫码或更新完整 Cookie',
      };
    }

    // If session module explicitly reports unauthenticated or mismatched UIN, reject immediately
    if (json.session) {
      if (typeof json.session.code === 'number' && json.session.code !== 0) {
        return {
          ok: false,
          status: 'invalid',
          error: 'QQ 音乐会话已过期或无效，请重新扫码登录',
        };
      }
      if (json.session.data?.isLogin === false || json.session.data?.loginStatus === 0) {
        return {
          ok: false,
          status: 'invalid',
          error: 'QQ 音乐会话未登录或已失效，请重新扫码登录',
        };
      }
      if (
        json.session.data?.uin !== undefined &&
        String(json.session.data.uin) !== '0' &&
        String(json.session.data.uin) !== uin
      ) {
        return {
          ok: false,
          status: 'invalid',
          error: 'QQ 音乐会话与 Cookie 中的账号不一致，请重新登录',
        };
      }
    }

    const userData = json.user?.data;
    if (
      json.user?.code === 0 &&
      userData &&
      userData.isLogin !== false &&
      userData.publicOnly !== true &&
      (userData.nick || userData.nickname)
    ) {
      if (
        userData.uin !== undefined &&
        String(userData.uin) !== '0' &&
        String(userData.uin) !== uin
      ) {
        return {
          ok: false,
          status: 'invalid',
          error: 'QQ 音乐登录态账号校验不一致，请重新登录',
        };
      }
      return {
        ok: true,
        status: 'verified',
        profile: {
          loggedIn: true,
          uid: uin,
          nickname: userData.nick || userData.nickname || `QQ用户 ${uin}`,
          avatarUrl: normalizeCoverUrl(userData.headurl),
          vipLabel: userData.vip ? '绿钻 VIP' : '已验证凭证',
          updatedAt: Date.now(),
          verificationStatus: 'verified',
          verificationMessage: '凭证已验证',
        },
      };
    }

    return {
      ok: false,
      status: 'invalid',
      error: 'QQ 音乐 Cookie 已失效或无效（仅公开资料不能证明登录态有效），请重新扫码登录或更新完整 Cookie',
    };
  } catch (err) {
    return {
      ok: false,
      status: 'network_error',
      error: err instanceof Error ? `网络异常：${err.message}` : '无法连接 QQ 音乐认证接口',
    };
  }
}

export async function verifyQQMusicCookie(rawCookie: string): Promise<AccountProfile> {
  const res = await verifyQQMusicCookieDetailed(rawCookie);
  if (!res.ok || !res.profile) {
    throw new Error(res.error || 'QQ 音乐凭证验证失败');
  }
  return res.profile;
}
