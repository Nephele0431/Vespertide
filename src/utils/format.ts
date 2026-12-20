import type {
  BilibiliSourceMode,
  GuardLevel,
  LocalPlatformSource,
  MediaSource,
  OverlayLayoutMode,
  TrackVersionTag,
} from '../types';

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatSourceLabel(source: MediaSource | LocalPlatformSource): string {
  switch (source) {
    case 'netease':
      return '网易云音乐';
    case 'qqmusic':
      return 'QQ音乐';
    case 'kugou':
      return '酷狗（已下架）';
    case 'bilibili':
      return '哔哩哔哩';
    case 'bilibili_video':
      return '哔哩哔哩视频';
    case 'bilibili_audio':
      return '哔哩哔哩音频';
    case 'folia':
      return 'Folia 舞台';
    case 'direct':
      return '外部直链';
    default:
      return '未知音源';
  }
}

export function isRetiredSource(source: MediaSource): boolean {
  return source === 'kugou';
}

export function formatBilibiliModeLabel(mode: BilibiliSourceMode): string {
  switch (mode) {
    case 'aggregate_and_fallback':
      return '参与聚合及换源';
    case 'fallback_only':
      return '仅作备用';
    case 'disabled':
      return '禁用音乐音源';
  }
}

export function formatVersionTagLabel(tag?: TrackVersionTag): string {
  switch (tag) {
    case 'cover':
      return '翻唱';
    case 'live':
      return '现场';
    case 'instrumental':
      return '伴奏';
    case 'remix':
      return '混音';
    default:
      return '';
  }
}

export function formatGuardLabel(guardLevel?: GuardLevel): string {
  if (guardLevel === 1) return '总督';
  if (guardLevel === 2) return '提督';
  if (guardLevel === 3) return '舰长';
  return '';
}

export function formatPlayCount(count?: number): string {
  if (!count || count <= 0) return '';
  if (count >= 10000) return `${(count / 10000).toFixed(1)}万播放`;
  return `${count}播放`;
}

export function formatTimeClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function isSafeImageSrc(url?: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith('//')) return false;

  // Allow same-origin image proxy ONLY when path is exact and target url is http/https
  if (trimmed.startsWith('/api/proxy/image?')) {
    try {
      const parsed = new URL(trimmed, 'http://127.0.0.1');
      if (parsed.pathname !== '/api/proxy/image') return false;
      const target = parsed.searchParams.get('url');
      if (!target) return false;
      const targetUrl = new URL(target);
      return targetUrl.protocol === 'https:' || targetUrl.protocol === 'http:';
    } catch {
      return false;
    }
  }

  // Allow strictly confined local static assets and skin mod assets (reject traversal)
  if (
    trimmed.startsWith('/src/assets/') ||
    trimmed.startsWith('/assets/') ||
    trimmed.startsWith('/api/skin-mods/')
  ) {
    if (trimmed.includes('..') || trimmed.includes('\\')) return false;
    try {
      const normalized = new URL(trimmed, 'http://127.0.0.1').pathname;
      return (
        normalized.startsWith('/src/assets/') ||
        normalized.startsWith('/assets/') ||
        normalized.startsWith('/api/skin-mods/')
      );
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isSafeMediaHref(url?: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith('//')) return false;

  if (trimmed.startsWith('/api/proxy/media?')) {
    try {
      const parsed = new URL(trimmed, 'http://127.0.0.1');
      if (parsed.pathname !== '/api/proxy/media') return false;
      const target = parsed.searchParams.get('url');
      if (!target) return false;
      const targetUrl = new URL(target);
      return targetUrl.protocol === 'https:' || targetUrl.protocol === 'http:';
    } catch {
      return false;
    }
  }
  if (trimmed.startsWith('/src/assets/') || trimmed.startsWith('/assets/')) {
    if (trimmed.includes('..') || trimmed.includes('\\')) return false;
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function buildModeUrl(
  mode: 'console' | 'overlay',
  roomCode: string,
  skin?: string,
  layout?: OverlayLayoutMode,
  customSize?: { width: number; height: number } | null,
): string {
  const url = new URL(window.location.origin);
  url.searchParams.set('room', roomCode);
  if (mode !== 'console') {
    url.searchParams.set('mode', mode);
  }
  if (skin && mode === 'overlay') {
    url.searchParams.set('skin', skin);
  }
  if (layout && mode === 'overlay') {
    url.searchParams.set('layout', layout);
  }
  if (customSize && mode === 'overlay') {
    url.searchParams.set('w', String(Math.round(customSize.width)));
    url.searchParams.set('h', String(Math.round(customSize.height)));
  }
  return url.toString();
}
