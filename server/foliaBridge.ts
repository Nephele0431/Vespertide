import fs from 'node:fs';
import path from 'node:path';
import type {
  FoliaConnectionState,
  FoliaControlCapabilities,
  FoliaPlayerState,
  MediaTrack,
  SearchResultItem,
  TrackVersionTag,
} from '../src/types.ts';

export const DEFAULT_FOLIA_BASE_URL = 'http://127.0.0.1:32107';

export const FOLIA_TIMEOUTS = {
  health: 3500,
  status: 5000,
  time: 5000,
  search: 12000,
  play: 18000,
  control: 12000,
} as const;

export type FoliaErrorKind =
  | 'network'
  | 'timeout'
  | 'auth'
  | 'service_unavailable'
  | 'protocol'
  | 'business'
  | 'parse'
  | 'validation';

export type FoliaFailureCategory =
  | 'auth_failed'
  | 'service_unavailable'
  | 'single_track_failed'
  | 'protocol_error'
  | 'unknown';

export type FoliaControlAction = 'pause' | 'resume' | 'next' | 'prev' | 'seek';

export interface FoliaHealthResponse {
  enabled?: boolean;
  modeEnabled?: boolean;
  source?: string;
  port?: number;
  activeEntryKind?: string | null;
}

export interface FoliaCurrentTrackInfo {
  id: string;
  source?: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  coverUrl?: string;
}

export interface FoliaPlayerSnapshot {
  playbackContext?: string;
  current: FoliaCurrentTrackInfo | null;
  playerState: FoliaPlayerState;
  positionMs: number;
  durationMs: number;
  sampledAtMs: number;
  updatedAt?: number;
  controlCapabilities?: FoliaControlCapabilities;
  queue?: unknown;
}

export interface FoliaTimeSnapshot {
  playbackContext?: string;
  playerState: FoliaPlayerState;
  positionMs: number;
  durationMs: number;
  sampledAtMs: number;
}

export interface FoliaFetchResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  errorText?: string;
  details?: unknown;
}

export interface FoliaConnectionCheckResult {
  connected: boolean;
  connectionState: FoliaConnectionState;
  currentFoliaTitle?: string;
  playerState?: FoliaPlayerState;
  playbackContext?: string;
  controlCapabilities?: FoliaControlCapabilities;
  statusMessage: string;
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  playerStatus?: FoliaPlayerSnapshot;
}

export interface FoliaSearchResult {
  ok: boolean;
  items: SearchResultItem[];
  provider?: string;
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  errorMessage?: string;
  status?: number;
}

export interface FoliaPlayResult {
  ok: boolean;
  message: string;
  songRef?: string;
  provider?: string;
  matchedTitle?: string;
  errorKind?: FoliaErrorKind;
  failureCategory?: FoliaFailureCategory;
  errorCode?: string;
  status?: number;
  cancelled?: boolean;
}

export interface FoliaAutoDetectResult {
  ok: boolean;
  baseUrl?: string;
  token?: string; // Backend-internal only; MUST NEVER be returned to client/OBS/logs
  hasToken: boolean;
  verified: boolean;
  checkResult?: FoliaConnectionCheckResult;
  error?: string;
}

export interface FoliaControlResult {
  ok: boolean;
  message?: string;
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  status?: number;
}

/**
 * Strictly confine Folia Stage API connections to local loopback addresses
 * (chthollyphile/folia-major 0.8.4 local Stage Mode default http://127.0.0.1:32107)
 * to prevent external/LAN SSRF.
 */
export function validateFoliaBaseUrl(rawUrl?: string): { ok: boolean; url?: string; error?: string } {
  const input = String(rawUrl || DEFAULT_FOLIA_BASE_URL).trim();
  if (!input) return { ok: true, url: DEFAULT_FOLIA_BASE_URL };
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== 'http:') {
      return { ok: false, error: 'Folia Stage 本地接口仅支持 http://127.0.0.1 或 http://localhost' };
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') {
      return { ok: false, error: '出于安全限制，Folia Stage 仅允许连接本机地址（127.0.0.1 / localhost）' };
    }
    const port = Number(parsed.port || 32107);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return { ok: false, error: 'Folia Stage 端口号需在 1024 - 65535 之间（默认 32107）' };
    }
    return { ok: true, url: `http://${host}:${port}` };
  } catch {
    return { ok: false, error: 'Folia Stage 地址格式无效，示例：http://127.0.0.1:32107' };
  }
}

/**
 * Backend-only auto-detection of local Folia Stage connection file
 * (%APPDATA%\Folia\stage\connection.json on Windows, or VESPERTIDE_FOLIA_CONNECTION_FILE in test env).
 * Never exposes raw file contents or plaintext token to browsers, OBS, logs, or exports.
 */
export async function detectLocalFoliaConnection(
  customFilePath?: string,
): Promise<FoliaAutoDetectResult> {
  const overridePath = (customFilePath || process.env.VESPERTIDE_FOLIA_CONNECTION_FILE || '').trim();
  const appDataDir = (process.env.APPDATA || '').trim();
  const candidatePath = overridePath
    ? path.resolve(overridePath)
    : appDataDir
      ? path.resolve(appDataDir, 'Folia', 'stage', 'connection.json')
      : '';

  if (!candidatePath) {
    return {
      ok: false,
      hasToken: false,
      verified: false,
      error: '当前系统环境未找到 %APPDATA% 目录，无法自动检测本机 Folia 配置，请手动填写地址与令牌。',
    };
  }

  if (!fs.existsSync(candidatePath)) {
    return {
      ok: false,
      hasToken: false,
      verified: false,
      error: '未找到本机 Folia Stage 连接文件，请先在 Folia 中开启 Stage Mode / Stage API，或手动填写配置。',
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile() || stat.size > 64 * 1024) {
      return {
        ok: false,
        hasToken: false,
        verified: false,
        error: '本机 Folia 连接文件格式异常，请改用手动配置。',
      };
    }
    const raw = fs.readFileSync(candidatePath, 'utf8');
    const json = JSON.parse(raw) as unknown;
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error('not an object');
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      hasToken: false,
      verified: false,
      error: '无法解析本机 Folia 连接文件，请检查 Folia 版本或改用手动配置。',
    };
  }

  const rawBaseUrl =
    typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
      ? parsed.baseUrl.trim()
      : typeof parsed.url === 'string' && parsed.url.trim()
        ? parsed.url.trim()
        : typeof parsed.apiUrl === 'string' && parsed.apiUrl.trim()
          ? parsed.apiUrl.trim()
          : (() => {
              const host =
                typeof parsed.host === 'string' && parsed.host.trim()
                  ? parsed.host.trim()
                  : '127.0.0.1';
              const port =
                typeof parsed.port === 'number' && Number.isInteger(parsed.port)
                  ? parsed.port
                  : Number(parsed.port) || 32107;
              return `http://${host}:${port}`;
            })();

  const validated = validateFoliaBaseUrl(rawBaseUrl);
  if (!validated.ok || !validated.url) {
    return {
      ok: false,
      hasToken: false,
      verified: false,
      error: validated.error || '检测到的 Folia 地址不是合法本机回环地址，已拒绝读取。',
    };
  }

  const rawToken =
    typeof parsed.token === 'string'
      ? parsed.token.trim()
      : typeof parsed.bearerToken === 'string'
        ? parsed.bearerToken.trim()
        : typeof parsed.apiToken === 'string'
          ? parsed.apiToken.trim()
          : typeof parsed.stageToken === 'string'
            ? parsed.stageToken.trim()
            : '';
  const token = rawToken ? rawToken.slice(0, 512) : undefined;

  const checkResult = await checkFoliaStageConnection(validated.url, token);
  if (!checkResult.connected) {
    return {
      ok: false,
      baseUrl: validated.url,
      token,
      hasToken: Boolean(token),
      verified: false,
      checkResult,
      error: checkResult.statusMessage || '已读取本机 Folia 配置，但当前未能通过服务校验。',
    };
  }

  return {
    ok: true,
    baseUrl: validated.url,
    token,
    hasToken: Boolean(token),
    verified: true,
    checkResult,
  };
}

export function toFoliaWsUrl(baseUrl: string): string {
  const check = validateFoliaBaseUrl(baseUrl);
  if (!check.ok || !check.url) {
    throw new Error(check.error || 'Folia 地址无效');
  }
  const parsed = new URL(check.url);
  return `ws://${parsed.host}/stage/player/ws`;
}

function sanitizeSafeErrorText(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

const SINGLE_TRACK_ERROR_CODES = new Set([
  'INVALID_STAGE_PLAYER_PLAY_SONG_ID',
  'FOLIA_NO_MATCH',
  'FOLIA_UNSUPPORTED_SOURCE',
  'RETIRED_SOURCE',
  'SONG_NOT_FOUND',
  'TRACK_NOT_FOUND',
  'TRACK_UNAVAILABLE',
  'PROVIDER_UNSUPPORTED',
  'UNSUPPORTED_PROVIDER',
]);

const SERVICE_UNAVAILABLE_ERROR_CODES = new Set([
  'STAGE_PLAY_UNAVAILABLE',
  'STAGE_PLAY_TIMEOUT',
  'STAGE_API_NOT_READY',
  'STAGE_MODE_DISABLED',
  'SERVICE_UNAVAILABLE',
  'PLAYER_NOT_READY',
  'RATE_LIMITED',
  'TOO_MANY_REQUESTS',
  'TIMEOUT',
  'NETWORK_ERROR',
  'INVALID_JSON',
  'INVALID_STATUS_PAYLOAD',
  'UNEXPECTED_REDIRECT',
  'PLAY_NOT_CONFIRMED',
  'INVALID_BASE_URL',
]);

export function classifyFoliaFailure(result: {
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  status?: number;
}): FoliaFailureCategory {
  const code = String(result.errorCode || '').trim().toUpperCase();
  const status = typeof result.status === 'number' ? result.status : 0;

  if (result.errorKind === 'auth' || status === 401 || status === 403 || code === 'UNAUTHORIZED' || code === 'FORBIDDEN') {
    return 'auth_failed';
  }
  if (
    result.errorKind === 'network' ||
    result.errorKind === 'timeout' ||
    result.errorKind === 'service_unavailable' ||
    result.errorKind === 'parse' ||
    status === 408 ||
    status === 429 ||
    status >= 500 ||
    SERVICE_UNAVAILABLE_ERROR_CODES.has(code)
  ) {
    return 'service_unavailable';
  }
  if (SINGLE_TRACK_ERROR_CODES.has(code)) {
    return 'single_track_failed';
  }
  if (result.errorKind === 'validation' && code === 'INVALID_BASE_URL') {
    return 'service_unavailable';
  }
  if (result.errorKind === 'validation') {
    return 'single_track_failed';
  }
  if (result.errorKind === 'protocol' || (status >= 400 && status < 500)) {
    return 'protocol_error';
  }
  if (result.errorKind === 'business') {
    return 'protocol_error';
  }
  return 'unknown';
}

export function formatFoliaErrorMessage(
  result: {
    errorKind?: FoliaErrorKind;
    errorCode?: string;
    errorText?: string;
    status?: number;
  },
  context: 'health' | 'status' | 'search' | 'play' | 'control' = 'status',
): string {
  const code = String(result.errorCode || '').trim().toUpperCase();
  if (code === 'INVALID_STAGE_PLAYER_PLAY_SONG_ID') {
    return `Folia 已连接，但歌曲 ID 或音源引用无效（${code}）。`;
  }
  if (code === 'STAGE_PLAY_UNAVAILABLE') {
    return `Folia 播放服务暂不可用（${code}），已保留当前曲目与队列，请稍后重试。`;
  }
  if (code === 'STAGE_PLAY_TIMEOUT') {
    return `Folia 播放响应超时（${code}），已保留当前曲目与队列，正在核对实际播放状态。`;
  }
  if (code === 'INVALID_STAGE_PLAYER_CONTROL_ACTION') {
    return `Folia 不支持该播控指令（${code}）。`;
  }
  if (code === 'STAGE_PLAYER_CONTROL_UNSUPPORTED') {
    return `Folia 当前播放环境不支持此操作（${code}）。`;
  }
  if (result.errorKind === 'auth' || result.status === 401 || result.status === 403) {
    return context === 'health' || context === 'status'
      ? 'Folia 服务已启动，但 Bearer Token 无效或未配置，请检查 Folia 舞台设置。'
      : 'Folia Bearer Token 校验失败，请检查 Folia 舞台设置中的令牌（已保留队列）。';
  }
  if (result.errorKind === 'timeout' || result.status === 504 || result.status === 408) {
    if (context === 'play') return 'Folia 播放请求超时，已保留当前曲目与队列，请核对 Folia 状态后重试。';
    if (context === 'search') return 'Folia 搜索请求超时，请稍后重试。';
    if (context === 'control') return 'Folia 播控请求超时，请稍后重试。';
    return '连接本地 Folia Stage 超时，请确认 Folia 正在运行。';
  }
  if (result.errorKind === 'service_unavailable' || result.status === 429 || (result.status && result.status >= 500)) {
    const codePart = code ? `（${code}）` : result.status ? `（HTTP ${result.status}）` : '';
    return context === 'play'
      ? `Folia 服务暂不可用${codePart}，已保留当前曲目与队列，请稍后重试。`
      : `Folia 服务暂不可用${codePart}，请稍后重试。`;
  }
  if (result.errorKind === 'network') {
    return '未检测到本地 Folia Stage 服务，请确认 Folia 已启动并开启 Stage API。';
  }
  if (result.errorKind === 'parse') {
    return 'Folia Stage 返回了无法解析的响应格式，请确认端口未被其他服务占用。';
  }
  const safeDetail = sanitizeSafeErrorText(result.errorText);
  if (safeDetail) {
    return code ? `Folia 操作失败（${code}）：${safeDetail}` : `Folia 操作失败：${safeDetail}`;
  }
  if (result.status && result.status >= 400) {
    return `Folia Stage 请求失败（HTTP ${result.status}）`;
  }
  return 'Folia Stage 请求失败';
}

export async function foliaFetchJson<T>(
  baseUrl: string,
  endpoint: string,
  options: {
    method?: 'GET' | 'POST';
    token?: string;
    body?: unknown;
    timeoutMs?: number;
    requireAuthHeader?: boolean;
  } = {},
): Promise<FoliaFetchResult<T>> {
  const check = validateFoliaBaseUrl(baseUrl);
  if (!check.ok || !check.url) {
    return {
      ok: false,
      status: 0,
      data: null,
      errorKind: 'validation',
      errorCode: 'INVALID_BASE_URL',
      errorText: check.error || 'Folia 地址无效',
    };
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? FOLIA_TIMEOUTS.status;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Folia Stage request timeout'));
  }, timeoutMs);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const trimmedToken = typeof options.token === 'string' ? options.token.trim() : '';
    if (trimmedToken && options.requireAuthHeader !== false) {
      headers.Authorization = `Bearer ${trimmedToken}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${check.url}${endpoint}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });

    // Reject redirects (never follow redirects off loopback)
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        data: null,
        errorKind: 'service_unavailable',
        errorCode: 'UNEXPECTED_REDIRECT',
        errorText: `Folia Stage 返回了重定向响应（HTTP ${res.status}）`,
      };
    }

    const rawText = await res.text().catch(() => '');
    let parsed: unknown = null;
    let parseFailed = false;
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parseFailed = true;
      }
    }

    if (!res.ok) {
      const errObj =
        parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const errorCode =
        typeof errObj?.code === 'string' && errObj.code.trim()
          ? errObj.code.trim()
          : res.status === 401
            ? 'UNAUTHORIZED'
            : res.status === 403
              ? 'FORBIDDEN'
              : res.status === 504
                ? 'STAGE_PLAY_TIMEOUT'
                : res.status === 503
                  ? 'SERVICE_UNAVAILABLE'
                  : res.status === 429
                    ? 'RATE_LIMITED'
                    : undefined;
      const errorText =
        typeof errObj?.error === 'string' && errObj.error.trim()
          ? errObj.error.trim()
          : typeof errObj?.message === 'string' && errObj.message.trim()
            ? errObj.message.trim()
            : rawText.trim().slice(0, 160) || undefined;
      const details = errObj?.details;
      const upperCode = String(errorCode || '').toUpperCase();

      let errorKind: FoliaErrorKind;
      if (res.status === 401 || res.status === 403) {
        errorKind = 'auth';
      } else if (res.status === 408 || res.status === 504 || upperCode === 'STAGE_PLAY_TIMEOUT') {
        errorKind = 'timeout';
      } else if (
        res.status === 429 ||
        res.status >= 500 ||
        SERVICE_UNAVAILABLE_ERROR_CODES.has(upperCode)
      ) {
        errorKind = 'service_unavailable';
      } else if (SINGLE_TRACK_ERROR_CODES.has(upperCode)) {
        errorKind = 'business';
      } else {
        errorKind = 'protocol';
      }

      return {
        ok: false,
        status: res.status,
        data: (parsed as T | null) ?? null,
        errorKind,
        errorCode,
        errorText: sanitizeSafeErrorText(errorText),
        details,
      };
    }

    if (parseFailed || parsed === null) {
      return {
        ok: false,
        status: res.status,
        data: null,
        errorKind: 'parse',
        errorCode: 'INVALID_JSON',
        errorText: '响应不是有效的 JSON',
      };
    }

    return {
      ok: true,
      status: res.status,
      data: parsed as T,
    };
  } catch (err) {
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
      return {
        ok: false,
        status: 0,
        data: null,
        errorKind: 'timeout',
        errorCode: 'TIMEOUT',
        errorText: '请求超时',
      };
    }
    return {
      ok: false,
      status: 0,
      data: null,
      errorKind: 'network',
      errorCode: 'NETWORK_ERROR',
      errorText: '无法连接到本机 Folia 服务',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeFoliaPlayerState(raw: unknown): FoliaPlayerState {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'PLAYING' || s === 'PAUSED' || s === 'IDLE') {
    return s;
  }
  return 'IDLE';
}

export function parseFoliaCurrentTrack(raw: unknown): FoliaCurrentTrackInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const title = String(obj.title ?? '').trim();
  const id = String(obj.id ?? obj.songId ?? '').trim();
  if (!title && !id) return null;
  const artist = String(obj.artist ?? '').trim();
  const source = typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : undefined;
  const album = typeof obj.album === 'string' && obj.album.trim() ? obj.album.trim() : undefined;
  const durationMs =
    typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
      ? Math.max(0, Math.round(obj.durationMs))
      : undefined;
  const coverUrl =
    typeof obj.coverUrl === 'string' && obj.coverUrl.trim() ? obj.coverUrl.trim() : undefined;

  return {
    id,
    source,
    title: title || id,
    artist,
    album,
    durationMs,
    coverUrl,
  };
}

export function parseFoliaCapabilities(raw: unknown): FoliaControlCapabilities | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const caps: FoliaControlCapabilities = {};
  if (typeof obj.play === 'boolean') caps.play = obj.play;
  if (typeof obj.pause === 'boolean') caps.pause = obj.pause;
  if (typeof obj.resume === 'boolean') caps.resume = obj.resume;
  if (typeof obj.seek === 'boolean') caps.seek = obj.seek;
  if (typeof obj.previous === 'boolean') caps.previous = obj.previous;
  if (typeof obj.next === 'boolean') caps.next = obj.next;
  return Object.keys(caps).length > 0 ? caps : undefined;
}

export function parseFoliaPlayerStatusPayload(raw: unknown): FoliaPlayerSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const current = parseFoliaCurrentTrack(obj.current);
  const playerState = normalizeFoliaPlayerState(obj.playerState);
  const positionMs =
    typeof obj.positionMs === 'number' && Number.isFinite(obj.positionMs)
      ? Math.max(0, Math.round(obj.positionMs))
      : 0;
  const durationMs =
    typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
      ? Math.max(0, Math.round(obj.durationMs))
      : current?.durationMs || 0;
  const sampledAtMs =
    typeof obj.sampledAtMs === 'number' && Number.isFinite(obj.sampledAtMs)
      ? Math.round(obj.sampledAtMs)
      : Date.now();
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? Math.round(obj.updatedAt)
      : sampledAtMs;

  return {
    playbackContext:
      typeof obj.playbackContext === 'string' ? obj.playbackContext : undefined,
    current,
    playerState,
    positionMs,
    durationMs,
    sampledAtMs,
    updatedAt,
    controlCapabilities: parseFoliaCapabilities(obj.controlCapabilities),
    queue: obj.queue,
  };
}

export async function getFoliaPlayerStatus(
  baseUrl: string,
  token?: string,
): Promise<{
  ok: boolean;
  snapshot?: FoliaPlayerSnapshot;
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  errorMessage?: string;
  status?: number;
}> {
  const res = await foliaFetchJson<Record<string, unknown>>(baseUrl, '/stage/player/status', {
    method: 'GET',
    token,
    timeoutMs: FOLIA_TIMEOUTS.status,
  });
  if (!res.ok || !res.data) {
    return {
      ok: false,
      errorKind: res.errorKind,
      errorCode: res.errorCode,
      errorMessage: formatFoliaErrorMessage(res, 'status'),
      status: res.status,
    };
  }
  const snapshot = parseFoliaPlayerStatusPayload(res.data);
  if (!snapshot) {
    return {
      ok: false,
      errorKind: 'parse',
      errorCode: 'INVALID_STATUS_PAYLOAD',
      errorMessage: 'Folia 播放器状态响应格式异常',
      status: res.status,
    };
  }
  return { ok: true, snapshot, status: res.status };
}

export async function getFoliaPlayerTime(
  baseUrl: string,
  token?: string,
): Promise<{
  ok: boolean;
  snapshot?: FoliaTimeSnapshot;
  errorKind?: FoliaErrorKind;
  errorCode?: string;
  errorMessage?: string;
  status?: number;
}> {
  const res = await foliaFetchJson<Record<string, unknown>>(baseUrl, '/stage/player/time', {
    method: 'GET',
    token,
    timeoutMs: FOLIA_TIMEOUTS.time,
  });
  if (!res.ok || !res.data) {
    return {
      ok: false,
      errorKind: res.errorKind,
      errorCode: res.errorCode,
      errorMessage: formatFoliaErrorMessage(res, 'status'),
      status: res.status,
    };
  }
  const obj = res.data;
  const positionMs =
    typeof obj.positionMs === 'number' && Number.isFinite(obj.positionMs)
      ? Math.max(0, Math.round(obj.positionMs))
      : 0;
  const durationMs =
    typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
      ? Math.max(0, Math.round(obj.durationMs))
      : 0;
  const sampledAtMs =
    typeof obj.sampledAtMs === 'number' && Number.isFinite(obj.sampledAtMs)
      ? Math.round(obj.sampledAtMs)
      : Date.now();
  return {
    ok: true,
    status: res.status,
    snapshot: {
      playbackContext:
        typeof obj.playbackContext === 'string' ? obj.playbackContext : undefined,
      playerState: normalizeFoliaPlayerState(obj.playerState),
      positionMs,
      durationMs,
      sampledAtMs,
    },
  };
}

/**
 * 2-step verification strictly following Folia 0.8.4 Stage API:
 * 1) GET /stage/health (unauthenticated service & Stage Mode check)
 * 2) GET /stage/player/status (authenticated Bearer Token & player state check)
 */
export async function checkFoliaStageConnection(
  baseUrl: string,
  token?: string,
): Promise<FoliaConnectionCheckResult> {
  const check = validateFoliaBaseUrl(baseUrl);
  if (!check.ok || !check.url) {
    return {
      connected: false,
      connectionState: 'unavailable',
      statusMessage: check.error || 'Folia 地址无效',
      errorKind: 'validation',
      errorCode: 'INVALID_BASE_URL',
    };
  }

  // Step 1: GET /stage/health (no token required)
  const health = await foliaFetchJson<FoliaHealthResponse>(check.url, '/stage/health', {
    method: 'GET',
    requireAuthHeader: false,
    timeoutMs: FOLIA_TIMEOUTS.health,
  });

  if (!health.ok || !health.data) {
    return {
      connected: false,
      connectionState: 'unavailable',
      statusMessage: formatFoliaErrorMessage(health, 'health'),
      errorKind: health.errorKind,
      errorCode: health.errorCode,
    };
  }

  if (health.data.enabled === false || health.data.modeEnabled === false) {
    return {
      connected: false,
      connectionState: 'unavailable',
      statusMessage:
        'Folia 服务已启动，但 Stage Mode 或 Stage API 尚未开启，请在 Folia 舞台设置中启用。',
      errorKind: 'business',
      errorCode: 'STAGE_MODE_DISABLED',
    };
  }

  // Step 2: GET /stage/player/status (Bearer Token authentication verification)
  const statusRes = await getFoliaPlayerStatus(check.url, token);
  if (!statusRes.ok || !statusRes.snapshot) {
    const isAuthFailure = statusRes.errorKind === 'auth' || statusRes.status === 401;
    return {
      connected: false,
      connectionState: isAuthFailure ? 'auth_failed' : 'unavailable',
      statusMessage: isAuthFailure
        ? 'Folia 服务已启动，但 Bearer Token 无效或未配置，请检查 Folia 舞台设置。'
        : statusRes.errorMessage || 'Folia 播放器状态接口不可用',
      errorKind: statusRes.errorKind,
      errorCode: statusRes.errorCode,
    };
  }

  const snap = statusRes.snapshot;
  const currentTitle = snap.current?.title
    ? snap.current.artist
      ? `${snap.current.title} - ${snap.current.artist}`
      : snap.current.title
    : undefined;

  const stateLabel =
    snap.playerState === 'PLAYING'
      ? '正在播放'
      : snap.playerState === 'PAUSED'
        ? '已暂停'
        : '播放器空闲';

  const statusMessage = currentTitle
    ? `已连接 Folia Stage（${check.url}）· ${stateLabel}：${currentTitle}`
    : `已连接 Folia Stage（${check.url}）· ${stateLabel}`;

  return {
    connected: true,
    connectionState: 'connected',
    currentFoliaTitle: currentTitle,
    playerState: snap.playerState,
    playbackContext: snap.playbackContext,
    controlCapabilities: snap.controlCapabilities,
    statusMessage,
    playerStatus: snap,
  };
}

/**
 * Build Folia 0.8.4 canonical songId / songRef for POST /stage/player/play.
 * Accepts positive integer NetEase songId or "<provider>:<songId>" reference.
 */
export function buildFoliaSongRef(track: {
  sourceId?: string;
  extraId?: string;
  foliaSongRef?: string;
  foliaProvider?: string;
}): string {
  const directRef = typeof track.foliaSongRef === 'string' ? track.foliaSongRef.trim() : '';
  if (directRef) {
    if (/^[1-9]\d*$/.test(directRef)) {
      return `netease:${directRef}`;
    }
    const colonIdx = directRef.indexOf(':');
    if (colonIdx > 0 && colonIdx < directRef.length - 1) {
      const prov = directRef.slice(0, colonIdx).trim();
      const sid = directRef.slice(colonIdx + 1).trim();
      if (/^[a-zA-Z0-9_-]+$/.test(prov) && sid.length > 0) {
        return `${prov}:${sid}`;
      }
    }
    throw new Error('Folia 歌曲引用格式无效');
  }

  const id = String(track.sourceId ?? '').trim();
  const provider = String(track.foliaProvider ?? track.extraId ?? '').trim();

  if (!id) {
    throw new Error('Folia 歌曲 ID 为空');
  }

  if (id.includes(':')) {
    const colonIdx = id.indexOf(':');
    const prov = id.slice(0, colonIdx).trim();
    const sid = id.slice(colonIdx + 1).trim();
    if (/^[a-zA-Z0-9_-]+$/.test(prov) && sid.length > 0) {
      return `${prov}:${sid}`;
    }
    throw new Error('Folia 歌曲引用格式无效');
  }

  if (provider) {
    if (!/^[a-zA-Z0-9_-]+$/.test(provider)) {
      throw new Error('Folia 音源 provider 标识无效');
    }
    return `${provider}:${id}`;
  }

  if (/^[1-9]\d*$/.test(id)) {
    return `netease:${id}`;
  }

  throw new Error('缺少有效的 Folia 音源引用');
}

interface FoliaSearchSongRaw {
  songId?: string | number;
  title?: string;
  artists?: string[] | string;
  artist?: string;
  album?: string;
  durationMs?: number;
  coverUrl?: string;
  provider?: string;
  songRef?: string;
}

interface FoliaSearchApiResponse {
  query?: string;
  provider?: string;
  songs?: FoliaSearchSongRaw[];
}

export async function searchFoliaStageDetailed(
  keyword: string,
  baseUrl: string,
  token?: string,
  limit = 10,
  provider?: string,
): Promise<FoliaSearchResult> {
  const query = keyword.trim();
  if (!query) return { ok: true, items: [] };

  const clampedLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 10)));
  const body: Record<string, unknown> = {
    query,
    limit: clampedLimit,
  };
  const cleanProvider = typeof provider === 'string' ? provider.trim() : '';
  if (cleanProvider && /^[a-zA-Z0-9_-]+$/.test(cleanProvider)) {
    body.provider = cleanProvider;
  }

  const res = await foliaFetchJson<FoliaSearchApiResponse>(baseUrl, '/stage/player/search', {
    method: 'POST',
    token,
    body,
    timeoutMs: FOLIA_TIMEOUTS.search,
  });

  if (!res.ok || !res.data) {
    return {
      ok: false,
      items: [],
      errorKind: res.errorKind,
      errorCode: res.errorCode,
      errorMessage: formatFoliaErrorMessage(res, 'search'),
      status: res.status,
    };
  }

  const rawSongs = Array.isArray(res.data.songs) ? res.data.songs : [];
  const defaultProvider =
    typeof res.data.provider === 'string' && res.data.provider.trim()
      ? res.data.provider.trim()
      : cleanProvider || undefined;

  const seenKeys = new Set<string>();
  const items: SearchResultItem[] = [];

  for (const song of rawSongs) {
    if (!song || typeof song !== 'object') continue;
    const rawId = song.songId !== undefined && song.songId !== null ? String(song.songId).trim() : '';
    const title = String(song.title || '').trim();
    if (!rawId || !title) continue;

    const songProvider =
      typeof song.provider === 'string' && song.provider.trim()
        ? song.provider.trim()
        : defaultProvider;

    const rawSongRef =
      typeof song.songRef === 'string' && song.songRef.trim() ? song.songRef.trim() : undefined;

    const resolvedSongRef =
      rawSongRef ||
      (songProvider ? `${songProvider}:${rawId}` : /^[1-9]\d*$/.test(rawId) ? `netease:${rawId}` : undefined);

    // Deduplicate within same provider by songId; keep distinct across different providers
    const dedupeKey = `${(songProvider || '').toLowerCase()}::${rawId}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    let artist = '未知歌手';
    if (Array.isArray(song.artists)) {
      const joined = song.artists
        .map((a) => String(a || '').trim())
        .filter(Boolean)
        .join(' / ');
      if (joined) artist = joined;
    } else if (typeof song.artists === 'string' && song.artists.trim()) {
      artist = song.artists.trim();
    } else if (typeof song.artist === 'string' && song.artist.trim()) {
      artist = song.artist.trim();
    }

    const durationSec =
      typeof song.durationMs === 'number' && Number.isFinite(song.durationMs)
        ? Math.max(0, Math.round(song.durationMs / 1000))
        : 0;

    const coverUrl =
      typeof song.coverUrl === 'string' && /^https?:\/\//i.test(song.coverUrl.trim())
        ? song.coverUrl.trim()
        : '';

    items.push({
      sourceId: rawId,
      extraId: songProvider,
      foliaProvider: songProvider,
      foliaSongRef: resolvedSongRef,
      source: 'folia',
      mediaKind: 'audio',
      title,
      artist,
      album: typeof song.album === 'string' && song.album.trim() ? song.album.trim() : undefined,
      coverUrl,
      durationSec,
    });

    if (items.length >= clampedLimit) break;
  }

  return {
    ok: true,
    items,
    provider: defaultProvider,
  };
}

export async function searchFoliaStage(
  keyword: string,
  baseUrl: string,
  token?: string,
  limit = 10,
  provider?: string,
): Promise<SearchResultItem[]> {
  const res = await searchFoliaStageDetailed(keyword, baseUrl, token, limit, provider);
  return res.items;
}

function normalizeMatchText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\-_·.,!！?？()（）【】[\]「」『』'"~～]+/g, '')
    .trim();
}

export function classifyTrackVersionTag(
  title: string,
  artist?: string,
  album?: string,
): TrackVersionTag {
  const combined = `${title} ${artist || ''} ${album || ''}`.toLowerCase();
  if (/(?:伴奏|纯音乐|instrumental|karaoke|off\s*vocal|inst\.?\b|消音)/i.test(combined)) {
    return 'instrumental';
  }
  if (/(?:remix|dj版|\bdj\b|电音版|混音|mashup|sped\s*up|slowed|reverb|nightcore)/i.test(combined)) {
    return 'remix';
  }
  if (/(?:\blive\b|现场版?|演唱会|音乐节|巡演|unplugged)/i.test(combined)) {
    return 'live';
  }
  if (/(?:翻唱|\bcover\b|翻弹|吉他弹唱|钢琴翻弹|阿卡贝拉|翻配)/i.test(combined)) {
    return 'cover';
  }
  return 'original';
}

export function stripVersionDecorators(title: string): string {
  return title
    .replace(/[（(【\[][^）)\]】]*(?:live|remix|cover|dj|ver\.?|version|伴奏|纯音乐|翻唱|现场|原唱|官方|mv|高音质|无损)[^）)\]】]*[）)\]】]/gi, '')
    .replace(/[-—–]\s*(?:live|remix|cover|dj|伴奏|纯音乐|翻唱|现场).*$/i, '')
    .trim();
}

export function isDurationCompatible(targetSec: number, candSec: number): boolean {
  if (!targetSec || !candSec || targetSec <= 0 || candSec <= 0) return true;
  const diff = Math.abs(targetSec - candSec);
  const tolerance = Math.max(25, Math.round(targetSec * 0.25));
  return diff <= tolerance;
}

const GENERIC_ARTIST_NAMES = new Set([
  '',
  '未知歌手',
  '群星',
  'various artists',
  '自定义外部直链',
  'b站up主',
  'b站 up 主',
  'b站音乐人',
  'qq音乐歌手',
  '酷狗歌手',
  'folia 曲库',
]);

export function pickBestFoliaMatch(
  track: {
    source?: string;
    sourceId?: string;
    title: string;
    artist: string;
    durationSec?: number;
  },
  candidates: SearchResultItem[],
): SearchResultItem | null {
  if (candidates.length === 0) return null;
  const targetTitle = normalizeMatchText(track.title);
  const targetCoreTitle = normalizeMatchText(stripVersionDecorators(track.title));
  const targetArtist = normalizeMatchText(track.artist);
  const targetHasRealArtist = !GENERIC_ARTIST_NAMES.has(track.artist.trim().toLowerCase());
  const targetVersion = classifyTrackVersionTag(track.title, track.artist);
  const targetDuration = track.durationSec || 0;
  const isStrictSource =
    track.source === 'bilibili_video' || track.source === 'bilibili_audio';

  let bestItem: SearchResultItem | null = null;
  let bestScore = -1;

  for (const cand of candidates) {
    const candTitle = normalizeMatchText(cand.title);
    const candCoreTitle = normalizeMatchText(stripVersionDecorators(cand.title));
    const candArtist = normalizeMatchText(cand.artist);
    const candVersion = classifyTrackVersionTag(cand.title, cand.artist);
    if (!candTitle) continue;

    // Never substitute an original track with cover/live/instrumental/remix or vice versa
    if (candVersion !== targetVersion) {
      continue;
    }

    // Reject obvious duration mismatch
    if (!isDurationCompatible(targetDuration, cand.durationSec || 0)) {
      continue;
    }

    let score = 0;

    // Exact NetEase numeric ID match when source is NetEase
    if (
      track.source === 'netease' &&
      track.sourceId &&
      /^[1-9]\d*$/.test(track.sourceId.trim()) &&
      (cand.foliaSongRef === `netease:${track.sourceId.trim()}` ||
        ((cand.foliaProvider || 'netease').toLowerCase() === 'netease' &&
          cand.sourceId === track.sourceId.trim()))
    ) {
      score += 120;
    }

    if (candTitle === targetTitle || (targetCoreTitle && candCoreTitle === targetCoreTitle)) {
      score += 60;
    } else if (
      targetCoreTitle.length >= 2 &&
      (candCoreTitle.includes(targetCoreTitle) || targetCoreTitle.includes(candCoreTitle))
    ) {
      score += 32;
    } else {
      continue;
    }

    let artistMatched = false;
    if (targetHasRealArtist && targetArtist && candArtist) {
      if (candArtist === targetArtist) {
        score += 40;
        artistMatched = true;
      } else if (candArtist.includes(targetArtist) || targetArtist.includes(candArtist)) {
        score += 24;
        artistMatched = true;
      } else {
        // Split multi-artist credits like "周杰伦 / 费玉清"
        const targetParts = track.artist
          .split(/[/／、,&，]/)
          .map((p) => normalizeMatchText(p))
          .filter((p) => p.length >= 2);
        const candParts = cand.artist
          .split(/[/／、,&，]/)
          .map((p) => normalizeMatchText(p))
          .filter((p) => p.length >= 2);
        if (targetParts.some((tp) => candParts.some((cp) => cp === tp || cp.includes(tp) || tp.includes(cp)))) {
          score += 24;
          artistMatched = true;
        }
      }
    }

    // For Bilibili video/audio tracks, require both exact/strong title AND artist match
    // so non-music videos or unrelated same-name clips are rejected instead of misplayed.
    if (isStrictSource && (!artistMatched || score < 70)) {
      continue;
    }

    // If the target has a real artist and the candidate artist completely disagrees without exact ID match, reject
    if (targetHasRealArtist && !artistMatched && score < 100) {
      continue;
    }

    // Duration closeness bonus
    if (targetDuration > 0 && cand.durationSec > 0) {
      const diff = Math.abs(targetDuration - cand.durationSec);
      if (diff <= 5) score += 10;
      else if (diff <= 15) score += 5;
    }

    if (score > bestScore) {
      bestScore = score;
      bestItem = cand;
    }
  }

  return bestScore >= 60 ? bestItem : null;
}

interface FoliaPlayApiResponse {
  ok?: boolean;
  songId?: string | number;
  provider?: string;
  songRef?: string;
  appendToQueue?: boolean;
}

async function sendFoliaPlaySongRef(
  songRef: string,
  titleForMessage: string,
  baseUrl: string,
  token?: string,
): Promise<FoliaPlayResult> {
  const res = await foliaFetchJson<FoliaPlayApiResponse>(baseUrl, '/stage/player/play', {
    method: 'POST',
    token,
    body: {
      songId: songRef,
      appendToQueue: false,
    },
    timeoutMs: FOLIA_TIMEOUTS.play,
  });

  if (!res.ok) {
    return {
      ok: false,
      message: formatFoliaErrorMessage(res, 'play'),
      songRef,
      errorKind: res.errorKind,
      failureCategory: classifyFoliaFailure(res),
      errorCode: res.errorCode,
      status: res.status,
    };
  }

  if (!res.data || res.data.ok !== true) {
    return {
      ok: false,
      message: 'Folia 舞台播放请求未确认启动（响应 ok 不为 true），已保留当前曲目与队列。',
      songRef,
      errorKind: 'service_unavailable',
      failureCategory: 'service_unavailable',
      errorCode: 'PLAY_NOT_CONFIRMED',
      status: res.status,
    };
  }

  return {
    ok: true,
    message: `已提交至 Folia 舞台，等待确认播放：${titleForMessage}`,
    songRef:
      typeof res.data.songRef === 'string' && res.data.songRef.trim()
        ? res.data.songRef.trim()
        : songRef,
    provider:
      typeof res.data.provider === 'string' && res.data.provider.trim()
        ? res.data.provider.trim()
        : undefined,
    matchedTitle: titleForMessage,
    status: res.status,
  };
}

const NON_MUSIC_BILI_RE =
  /(?:直播切片|直播回放|切片|录播|vlog|教程|测评|鬼畜|相声|评书|播客|电台闲聊|纯享解说|开箱|实况)/i;

export async function triggerFoliaStagePlay(
  track: MediaTrack,
  baseUrl: string,
  token?: string,
  options?: {
    shouldContinue?: () => boolean;
    serializePlay?: <T>(fn: () => Promise<T>) => Promise<T>;
  },
): Promise<FoliaPlayResult> {
  const canContinue = () => (options?.shouldContinue ? options.shouldContinue() : true);
  const dispatchPlay = (songRef: string, titleForMessage: string): Promise<FoliaPlayResult> => {
    const exec = async (): Promise<FoliaPlayResult> => {
      if (!canContinue()) {
        return {
          ok: false,
          cancelled: true,
          message: '点播请求已过期取消',
          failureCategory: 'unknown',
        };
      }
      return sendFoliaPlaySongRef(songRef, titleForMessage, baseUrl, token);
    };
    return options?.serializePlay ? options.serializePlay(exec) : exec();
  };

  if (!canContinue()) {
    return {
      ok: false,
      cancelled: true,
      message: '点播请求已过期取消',
      failureCategory: 'unknown',
    };
  }

  // 1. Folia-exclusive track: play directly via canonical songRef without re-searching
  if (track.source === 'folia') {
    let songRef: string;
    try {
      songRef = buildFoliaSongRef(track);
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? `Folia 歌曲引用无效：${err.message}` : 'Folia 歌曲引用无效',
        errorKind: 'validation',
        failureCategory: 'single_track_failed',
        errorCode: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID',
      };
    }
    return dispatchPlay(songRef, track.title);
  }

  // 2. If already reliably matched earlier, reuse matchedFoliaSongRef
  if (track.matchedFoliaSongRef) {
    return dispatchPlay(track.matchedFoliaSongRef, track.matchedFoliaTitle || track.title);
  }

  // 3. Reject retired Kugou, unknown sources, or unsupported external direct URLs immediately
  if (track.source === 'kugou') {
    return {
      ok: false,
      message: `《${track.title}》来自已下架的酷狗音源，请先重新匹配后再播放。`,
      errorKind: 'business',
      failureCategory: 'single_track_failed',
      errorCode: 'RETIRED_SOURCE',
    };
  }
  if (track.source === 'direct' || track.source === 'unknown') {
    return {
      ok: false,
      message: `Folia 舞台模式不支持该来源曲目《${track.title}》。`,
      errorKind: 'business',
      failureCategory: 'single_track_failed',
      errorCode: 'FOLIA_UNSUPPORTED_SOURCE',
    };
  }

  // 4. Reject obvious non-music Bilibili video/live clips rather than substituting unrelated songs
  if (
    (track.source === 'bilibili_video' || track.source === 'bilibili_audio') &&
    NON_MUSIC_BILI_RE.test(`${track.title} ${track.artist}`)
  ) {
    return {
      ok: false,
      message: `《${track.title}》为 B站视频/切片内容，Folia 舞台模式不支持播放。`,
      errorKind: 'business',
      failureCategory: 'single_track_failed',
      errorCode: 'FOLIA_UNSUPPORTED_SOURCE',
    };
  }

  // 5. Scheme B: match non-Folia track before playback using title + artist + version + duration
  // Never pass QQ songmid or Bilibili BV ID directly as a NetEase numeric ID.
  const searchArtist = GENERIC_ARTIST_NAMES.has(track.artist.trim().toLowerCase())
    ? ''
    : track.artist.trim();
  const searchQuery = [track.title.trim(), searchArtist].filter(Boolean).join(' ').trim();
  const searchRes = await searchFoliaStageDetailed(searchQuery, baseUrl, token, 10);
  if (!canContinue()) {
    return { ok: false, cancelled: true, message: '点播请求已过期取消', failureCategory: 'unknown' };
  }
  if (!searchRes.ok) {
    return {
      ok: false,
      message: searchRes.errorMessage || 'Folia 曲库搜索失败',
      errorKind: searchRes.errorKind,
      failureCategory: classifyFoliaFailure(searchRes),
      errorCode: searchRes.errorCode,
      status: searchRes.status,
    };
  }

  const best = pickBestFoliaMatch(track, searchRes.items);
  if (!best) {
    const isBili = track.source === 'bilibili_video' || track.source === 'bilibili_audio';
    return {
      ok: false,
      message: isBili
        ? `《${track.title}》为 B站音视频内容，在 Folia 曲库中未找到可靠对应曲目（已跳过，避免误播无关歌曲）。`
        : `Folia 曲库中未找到与《${track.title}》可靠的匹配结果（版本/歌手/时长不一致）。`,
      errorKind: 'business',
      failureCategory: 'single_track_failed',
      errorCode: isBili ? 'FOLIA_UNSUPPORTED_SOURCE' : 'FOLIA_NO_MATCH',
    };
  }

  let matchedRef: string;
  try {
    matchedRef = buildFoliaSongRef(best);
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Folia 匹配歌曲缺少有效引用',
      errorKind: 'validation',
      failureCategory: 'single_track_failed',
      errorCode: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID',
    };
  }

  return dispatchPlay(matchedRef, best.title);
}

function isActionDisallowedByCapabilities(
  action: FoliaControlAction,
  capabilities?: FoliaControlCapabilities,
): boolean {
  if (!capabilities) return false;
  if (action === 'pause') return capabilities.pause === false;
  if (action === 'resume') return capabilities.resume === false;
  if (action === 'seek') return capabilities.seek === false;
  if (action === 'next') return capabilities.next === false;
  if (action === 'prev') return capabilities.previous === false;
  return false;
}

export async function sendFoliaStageControl(
  action: FoliaControlAction,
  baseUrl: string,
  token?: string,
  options?: {
    positionSec?: number;
    positionMs?: number;
    capabilities?: FoliaControlCapabilities;
  },
): Promise<FoliaControlResult> {
  if (isActionDisallowedByCapabilities(action, options?.capabilities)) {
    return {
      ok: false,
      errorKind: 'business',
      errorCode: 'STAGE_PLAYER_CONTROL_UNSUPPORTED',
      message: 'Folia 当前播放环境不支持此操作。',
    };
  }

  const body: Record<string, unknown> = { action };
  if (action === 'seek') {
    const rawMs =
      typeof options?.positionMs === 'number' && Number.isFinite(options.positionMs)
        ? options.positionMs
        : typeof options?.positionSec === 'number' && Number.isFinite(options.positionSec)
          ? options.positionSec * 1000
          : NaN;
    if (!Number.isFinite(rawMs) || rawMs < 0) {
      return {
        ok: false,
        errorKind: 'validation',
        errorCode: 'INVALID_SEEK_POSITION',
        message: '无效的进度跳转时间（positionMs 必须为非负整数）。',
      };
    }
    body.positionMs = Math.max(0, Math.round(rawMs));
  }

  const res = await foliaFetchJson<Record<string, unknown>>(baseUrl, '/stage/player/control', {
    method: 'POST',
    token,
    body,
    timeoutMs: FOLIA_TIMEOUTS.control,
  });

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      errorKind: res.errorKind,
      errorCode: res.errorCode,
      message: formatFoliaErrorMessage(res, 'control'),
    };
  }

  return { ok: true, status: res.status };
}
