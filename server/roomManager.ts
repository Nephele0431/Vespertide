import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type WebSocket from 'ws';
import type {
  AccountProfile,
  BilibiliSourceMode,
  ClientRole,
  ConfigurableMediaSource,
  ConnectedDevice,
  DanmakuEventItem,
  FailedTrackRecord,
  GuardLevel,
  LocalPlatformSource,
  LocalPlaybackPolicy,
  MediaTrack,
  OverlayConfig,
  PortableFoliaPreferences,
  PortableImportPreview,
  PortableRoomConfig,
  RequestRuleConfig,
  RoomState,
  SearchResultItem,
  SearchSourceFilter,
} from '../src/types.ts';
import { GLOBAL_OVERLAY_LIMITS, clampInt } from '../src/utils/overlayLayout.ts';
import { BilibiliLiveBridge } from './bilibiliLive.ts';
import {
  type PersistedRoomCredentials,
  type PersistedVaultPayload,
  hashSessionToken,
  loadEncryptedVaultDetailed,
  saveEncryptedVault,
} from './credentialVault.ts';
import {
  DEFAULT_FOLIA_BASE_URL,
  type FoliaConnectionCheckResult,
  type FoliaPlayerSnapshot,
  buildFoliaSongRef,
  checkFoliaStageConnection,
  classifyFoliaFailure,
  detectLocalFoliaConnection,
  getFoliaPlayerStatus,
  sendFoliaStageControl,
  triggerFoliaStagePlay,
  validateFoliaBaseUrl,
} from './foliaBridge.ts';
import {
  type FoliaMonitorStateUpdate,
  FoliaPlayerMonitor,
  estimateFoliaPositionMs,
  matchesFoliaSongRef,
} from './foliaPlayerMonitor.ts';
import {
  type ProviderAuthContext,
  resolveLocalTrackWithPolicy,
  searchAndRankTracks,
  verifyBilibiliCookieDetailed,
  verifyNetEaseCookieDetailed,
  verifyQQMusicCookieDetailed,
} from './mediaProviders.ts';

const HOST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_HOST_SESSIONS_PER_ROOM = 10;
const MAX_PORTABLE_IDLE_TRACKS = 500;

const SENSITIVE_URL_QUERY_KEYS = new Set([
  'token',
  'sig',
  'sign',
  'signature',
  'key',
  'vkey',
  'auth',
  'authst',
  'cookie',
  'sessdata',
  'bili_jct',
  'qm_keyst',
  'qqmusic_key',
  'music_u',
  'access_key',
  'g_tk',
  'p_skey',
  'skey',
  'passcode',
  'secret',
  'ticket',
  'wssecret',
  'w_rid',
  'wts',
  'expires',
  'e',
  'h',
]);

function isUnsafeScriptOrDataUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('vbscript:') ||
    trimmed.startsWith('blob:')
  );
}

function hasSensitiveQueryParams(u: URL): boolean {
  for (const key of u.searchParams.keys()) {
    if (SENSITIVE_URL_QUERY_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function stripSensitiveQueryParams(u: URL): string {
  const keysToDelete: string[] = [];
  for (const key of u.searchParams.keys()) {
    if (SENSITIVE_URL_QUERY_KEYS.has(key.toLowerCase())) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    u.searchParams.delete(key);
  }
  return u.toString();
}

function scrubSensitiveUrl(rawUrl?: string, options?: { dropIfTokenized?: boolean }): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (isUnsafeScriptOrDataUrl(trimmed)) return undefined;

  if (trimmed.startsWith('/api/proxy/image?')) {
    try {
      const parsed = new URL(trimmed, 'http://127.0.0.1');
      const inner = parsed.searchParams.get('url');
      if (!inner) return undefined;
      const innerUrl = new URL(inner);
      if (innerUrl.protocol !== 'http:' && innerUrl.protocol !== 'https:') return undefined;
      const cleanedInner = stripSensitiveQueryParams(innerUrl);
      return `/api/proxy/image?url=${encodeURIComponent(cleanedInner)}`;
    } catch {
      return undefined;
    }
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('..')) return undefined;
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (options?.dropIfTokenized && hasSensitiveQueryParams(parsed)) {
      return undefined;
    }
    return stripSensitiveQueryParams(parsed);
  } catch {
    return undefined;
  }
}

function sanitizeTrackForPortableExport(track: MediaTrack): MediaTrack {
  const cleanCover = scrubSensitiveUrl(track.coverUrl) || '';
  const cleanDirect = scrubSensitiveUrl(track.directUrl, { dropIfTokenized: true });
  const cleanEmbed = scrubSensitiveUrl(track.embedUrl);
  return {
    id: track.id,
    sourceId: track.sourceId,
    ...(track.extraId ? { extraId: track.extraId } : {}),
    ...(track.foliaSongRef ? { foliaSongRef: track.foliaSongRef } : {}),
    ...(track.foliaProvider ? { foliaProvider: track.foliaProvider } : {}),
    ...(track.bvid ? { bvid: track.bvid } : {}),
    ...(typeof track.cid === 'number' ? { cid: track.cid } : {}),
    source: track.source,
    mediaKind: track.mediaKind,
    title: track.title,
    artist: track.artist,
    ...(track.album ? { album: track.album } : {}),
    coverUrl: cleanCover,
    durationSec: track.durationSec,
    requesterName: track.requesterName || '空闲歌单',
    addedAt: track.addedAt,
    isIdleTrack: Boolean(track.isIdleTrack),
    ...(track.retiredSource ? { retiredSource: true } : {}),
    ...(track.unknownSource ? { unknownSource: true } : {}),
    ...(track.originalSource ? { originalSource: track.originalSource } : {}),
    ...(cleanDirect ? { directUrl: cleanDirect } : {}),
    ...(cleanEmbed ? { embedUrl: cleanEmbed } : {}),
  };
}

// Per-Folia-instance command serializer so concurrent rooms/requests never interleave POST /play calls (F3)
const foliaInstanceChains = new Map<string, Promise<void>>();

function runSerializedForFoliaInstance<T>(baseUrl: string, task: () => Promise<T>): Promise<T> {
  const key = validateFoliaBaseUrl(baseUrl).url || baseUrl;
  const prev = foliaInstanceChains.get(key) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  foliaInstanceChains.set(key, chained);

  return prev.then(async () => {
    try {
      return await task();
    } finally {
      release();
      if (foliaInstanceChains.get(key) === chained) {
        foliaInstanceChains.delete(key);
      }
    }
  });
}

export interface RoomManagerOptions {
  dataDir?: string;
  skipStartupBackgroundTasks?: boolean;
  foliaConfirmMaxAttempts?: number;
  foliaConfirmIntervalMs?: number;
}

interface RoomSecrets {
  hostPasscodeHash?: string; // scrypt salt:hash
  identityCodeHash?: string; // scrypt salt:hash of Bilibili live identity code
  hostSessions: Map<string, number>; // sha256(token) -> expiresAt
  bilibiliCookie?: string;
  neteaseCookie?: string;
  qqmusicCookie?: string;
  /** Retained untouched in vault for rollback compatibility; never called at runtime */
  kugouCookie?: string;
  foliaToken?: string;
}

interface ActiveRoom {
  state: RoomState;
  secrets: RoomSecrets;
  idleCustomized: boolean;
  clients: Map<string, { ws: WebSocket; device: ConnectedDevice; isPrivileged: boolean }>;
  userCooldowns: Map<string, number>;
  liveBridge: BilibiliLiveBridge;
  foliaMonitor: FoliaPlayerMonitor;
  activationSeq: number;
  handledErrorTrackId: string | null;
  triedFailoverKeys: Set<string>;
  localFailoverAttemptsUsed: number;
  idleCycleFailedKeys: Set<string>;
  consecutiveFoliaProtocolErrors: number;
  lastFoliaProtocolErrorCode: string | null;
  accountOpSeq: { bilibili: number; netease: number; qqmusic: number };
}

export interface PersistedRoomSnapshot {
  schemaVersion?: number;
  roomCode: string;
  roomName: string;
  hostPasscodeHash?: string;
  identityCodeHash?: string;
  identityBound?: boolean;
  rules: RequestRuleConfig;
  overlay: OverlayConfig;
  idlePlaylist: MediaTrack[];
  idleCustomized?: boolean;
  bilibiliRoomId: string;
  queue: MediaTrack[];
  foliaBaseUrl?: string;
  foliaEnabled?: boolean;
  foliaSyncPlayback?: boolean;
  foliaTakeoverMode?: boolean;
  foliaAutoConnectOnStartup?: boolean;
  foliaAutoReconnect?: boolean;
  foliaAllowDanmakuControl?: boolean;
  foliaUpgradeNotice?: string;
  playbackVolume?: number;
  playbackPreferVideoMode?: boolean;
}

function defaultIdlePlaylist(): MediaTrack[] {
  const now = Date.now();
  return [
    {
      id: 'idle-1',
      sourceId: 'BV1GJ411x7h7',
      bvid: 'BV1GJ411x7h7',
      source: 'bilibili_video',
      mediaKind: 'video',
      title: 'Midnight Highway · 都市电台空闲歌单',
      artist: 'Vespertide 空闲背景源',
      coverUrl: '/src/assets/images/cover_midnight_citypop_1796296569022.jpg',
      durationSec: 212,
      requesterName: '空闲歌单',
      addedAt: now,
      isIdleTrack: true,
      embedUrl:
        'https://player.bilibili.com/player.html?bvid=BV1GJ411x7h7&autoplay=1&high_quality=1&danmaku=0',
    },
    {
      id: 'idle-2',
      sourceId: '186016',
      source: 'netease',
      mediaKind: 'audio',
      title: '晴天 · 雨夜原声精选',
      artist: '网易云空闲背景源',
      coverUrl: '/src/assets/images/cover_acoustic_rain_1796296568133.jpg',
      durationSec: 269,
      requesterName: '空闲歌单',
      addedAt: now + 1,
      isIdleTrack: true,
    },
    {
      id: 'idle-3',
      sourceId: '26305527',
      source: 'netease',
      mediaKind: 'audio',
      title: 'Analog Console · 直播间待机氛围',
      artist: 'Vespertide Studio',
      coverUrl: '/src/assets/images/cover_synth_studio_1796296569219.jpg',
      durationSec: 235,
      requesterName: '空闲歌单',
      addedAt: now + 2,
      isIdleTrack: true,
    },
  ];
}

export const ALL_LOCAL_PLATFORMS: LocalPlatformSource[] = ['netease', 'qqmusic', 'bilibili'];

export const ALL_CONFIGURABLE_SOURCES: ConfigurableMediaSource[] = [
  'netease',
  'qqmusic',
  'bilibili_video',
  'bilibili_audio',
  'folia',
];

const VALID_LOCAL_PLATFORM_SET = new Set<string>(ALL_LOCAL_PLATFORMS);

export function createDefaultLocalPlaybackPolicy(): LocalPlaybackPolicy {
  return {
    enableFailover: true,
    skipWhenAllFailed: true,
    resolveTimeoutSec: 10,
    maxFailoverAttempts: 2,
  };
}

export function sanitizeLocalPriority(raw: unknown): LocalPlatformSource[] {
  const out: LocalPlatformSource[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && VALID_LOCAL_PLATFORM_SET.has(item)) {
        const p = item as LocalPlatformSource;
        if (!out.includes(p)) out.push(p);
      }
    }
  }
  for (const p of ALL_LOCAL_PLATFORMS) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export function sanitizeEnabledLocalSources(raw: unknown): LocalPlatformSource[] {
  if (!Array.isArray(raw)) return [...ALL_LOCAL_PLATFORMS];
  const unique: LocalPlatformSource[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && VALID_LOCAL_PLATFORM_SET.has(item)) {
      const p = item as LocalPlatformSource;
      if (!unique.includes(p)) unique.push(p);
    }
  }
  // IMPORTANT: allow empty [] when user disabled all local sources or migrated from Kugou/Folia-only
  return unique;
}

export function sanitizeBilibiliMode(raw: unknown, fallback: BilibiliSourceMode = 'aggregate_and_fallback'): BilibiliSourceMode {
  if (raw === 'aggregate_and_fallback' || raw === 'fallback_only' || raw === 'disabled') {
    return raw;
  }
  return fallback;
}

export function deriveLegacyEnabledSources(
  enabledLocal: LocalPlatformSource[],
  bilibiliMode: BilibiliSourceMode,
): ConfigurableMediaSource[] {
  const out: ConfigurableMediaSource[] = [];
  if (enabledLocal.includes('netease')) out.push('netease');
  if (enabledLocal.includes('qqmusic')) out.push('qqmusic');
  if (enabledLocal.includes('bilibili') && bilibiliMode === 'aggregate_and_fallback') {
    out.push('bilibili_video', 'bilibili_audio');
  }
  return out;
}

export function migrateLegacyRules(rawInput?: Partial<RequestRuleConfig> | null): RequestRuleConfig {
  const base = createDefaultRules();
  if (!rawInput || typeof rawInput !== 'object') return base;

  const isV2 =
    Array.isArray(rawInput.enabledLocalSources) ||
    typeof rawInput.bilibiliSourceMode === 'string';

  let enabledLocalSources: LocalPlatformSource[];
  let bilibiliSourceMode: BilibiliSourceMode;

  if (isV2) {
    enabledLocalSources = Array.isArray(rawInput.enabledLocalSources)
      ? sanitizeEnabledLocalSources(rawInput.enabledLocalSources)
      : [...base.enabledLocalSources];
    bilibiliSourceMode = sanitizeBilibiliMode(
      rawInput.bilibiliSourceMode,
      enabledLocalSources.includes('bilibili') ? 'aggregate_and_fallback' : 'disabled',
    );
    // Keep enabledLocalSources consistent with bilibiliSourceMode
    if (bilibiliSourceMode === 'aggregate_and_fallback' && !enabledLocalSources.includes('bilibili')) {
      enabledLocalSources = [...enabledLocalSources, 'bilibili'];
    } else if (bilibiliSourceMode !== 'aggregate_and_fallback') {
      enabledLocalSources = enabledLocalSources.filter((s) => s !== 'bilibili');
    }
  } else {
    // Legacy v1 migration: preserve Kugou-only / Folia-only (=> empty local sources)
    // and preserve Bilibili fallback-only without silently enabling all platforms!
    const legacyArr = Array.isArray(rawInput.enabledSources) ? rawInput.enabledSources : null;
    if (legacyArr) {
      const local: LocalPlatformSource[] = [];
      if (legacyArr.includes('netease')) local.push('netease');
      if (legacyArr.includes('qqmusic')) local.push('qqmusic');
      const hadBiliInLegacy =
        legacyArr.includes('bilibili_video') || legacyArr.includes('bilibili_audio');
      if (hadBiliInLegacy) {
        local.push('bilibili');
        bilibiliSourceMode = 'aggregate_and_fallback';
      } else if (rawInput.autoVipFallback === true) {
        bilibiliSourceMode = 'fallback_only';
      } else {
        bilibiliSourceMode = 'disabled';
      }
      enabledLocalSources = local;
    } else {
      enabledLocalSources = [...base.enabledLocalSources];
      bilibiliSourceMode =
        rawInput.autoVipFallback === false ? 'disabled' : 'aggregate_and_fallback';
      if (bilibiliSourceMode !== 'aggregate_and_fallback') {
        enabledLocalSources = enabledLocalSources.filter((s) => s !== 'bilibili');
      }
    }
  }

  const rawPolicy = rawInput.localPlaybackPolicy;
  const defaultPolicy = createDefaultLocalPlaybackPolicy();
  const localPlaybackPolicy: LocalPlaybackPolicy = {
    enableFailover:
      typeof rawPolicy?.enableFailover === 'boolean'
        ? rawPolicy.enableFailover
        : typeof rawInput.autoVipFallback === 'boolean'
          ? rawInput.autoVipFallback
          : defaultPolicy.enableFailover,
    skipWhenAllFailed:
      typeof rawPolicy?.skipWhenAllFailed === 'boolean'
        ? rawPolicy.skipWhenAllFailed
        : defaultPolicy.skipWhenAllFailed,
    resolveTimeoutSec: clampInt(
      Number(rawPolicy?.resolveTimeoutSec ?? defaultPolicy.resolveTimeoutSec),
      3,
      30,
    ),
    maxFailoverAttempts: clampInt(
      Number(rawPolicy?.maxFailoverAttempts ?? defaultPolicy.maxFailoverAttempts),
      0,
      5,
    ),
  };

  let sourcePriority = sanitizeLocalPriority(rawInput.sourcePriority);
  const derivedLegacy = deriveLegacyEnabledSources(enabledLocalSources, bilibiliSourceMode);

  let defaultSource: RequestRuleConfig['defaultSource'] =
    rawInput.defaultSource === 'netease' ||
    rawInput.defaultSource === 'qqmusic' ||
    rawInput.defaultSource === 'bilibili' ||
    rawInput.defaultSource === 'bilibili_video' ||
    rawInput.defaultSource === 'bilibili_audio' ||
    rawInput.defaultSource === 'folia'
      ? rawInput.defaultSource
      : 'auto';
  if (defaultSource === 'bilibili_video' || defaultSource === 'bilibili_audio') {
    defaultSource = bilibiliSourceMode === 'aggregate_and_fallback' ? 'bilibili' : 'auto';
  }
  if (defaultSource === 'netease' && !enabledLocalSources.includes('netease')) {
    defaultSource = 'auto';
  }
  if (defaultSource === 'qqmusic' && !enabledLocalSources.includes('qqmusic')) {
    defaultSource = 'auto';
  }

  // L1 / A04: One-time migration of legacy v1 defaultSource into sourcePriority[0] when user had no custom sourcePriority,
  // and normalize defaultSource to 'auto' so unprefixed danmaku searches all enabled local platforms instead of only one!
  if (!isV2) {
    const hasCustomPriority =
      Array.isArray(rawInput.sourcePriority) && rawInput.sourcePriority.length > 0;
    if (
      !hasCustomPriority &&
      (defaultSource === 'netease' ||
        defaultSource === 'qqmusic' ||
        defaultSource === 'bilibili') &&
      enabledLocalSources.includes(defaultSource)
    ) {
      sourcePriority = [
        defaultSource,
        ...sourcePriority.filter((p) => p !== defaultSource),
      ];
    }
    if (
      defaultSource === 'netease' ||
      defaultSource === 'qqmusic' ||
      defaultSource === 'bilibili'
    ) {
      defaultSource = 'auto';
    }
  }

  return {
    ...base,
    ...rawInput,
    defaultSource,
    enabledLocalSources,
    sourcePriority,
    bilibiliSourceMode,
    mergeSearchResults:
      typeof rawInput.mergeSearchResults === 'boolean' ? rawInput.mergeSearchResults : true,
    preferOriginalVersion:
      typeof rawInput.preferOriginalVersion === 'boolean' ? rawInput.preferOriginalVersion : true,
    localPlaybackPolicy,
    enabledSources: derivedLegacy,
    autoVipFallback: localPlaybackPolicy.enableFailover && bilibiliSourceMode !== 'disabled',
    // Desktop edition disables audience web request
    allowAudienceWebRequest: false,
  };
}

const KNOWN_TRACK_SOURCES = new Set<string>([
  'netease',
  'qqmusic',
  'kugou',
  'bilibili_video',
  'bilibili_audio',
  'folia',
  'direct',
  'unknown',
]);

export function migrateLegacyTrack(track: MediaTrack): MediaTrack {
  const rawSource = String((track as unknown as { source?: unknown }).source || '');
  if (rawSource === 'kugou') {
    // L4: Preserve ID & title for rematching, mark retired, and clear old external Kugou coverUrl
    return {
      ...track,
      source: 'kugou',
      retiredSource: true,
      coverUrl: '',
    };
  }
  if (!KNOWN_TRACK_SOURCES.has(rawSource)) {
    // L4: Never silently coerce unknown sources to 'netease'; mark as 'unknown' for user review
    return {
      ...track,
      source: 'unknown',
      unknownSource: true,
      originalSource: rawSource || 'unknown',
    };
  }
  return track;
}

export function createDefaultRules(): RequestRuleConfig {
  return {
    commandPrefix: '点歌',
    skipCommand: '切歌',
    withdrawCommand: '撤回',
    pinCommand: '置顶',
    defaultSource: 'auto',
    enabledLocalSources: ['netease', 'qqmusic', 'bilibili'],
    sourcePriority: ['netease', 'qqmusic', 'bilibili'],
    bilibiliSourceMode: 'aggregate_and_fallback',
    mergeSearchResults: true,
    preferOriginalVersion: true,
    localPlaybackPolicy: createDefaultLocalPlaybackPolicy(),
    enabledSources: ['netease', 'qqmusic', 'bilibili_video', 'bilibili_audio'],
    autoVipFallback: true,
    allowAudienceWebRequest: false,
    allowVideoRequests: true,
    maxQueueSize: 40,
    maxPerUser: 3,
    userCooldownSec: 15,
    maxDurationSec: 600,
    guardPriority: true,
    guardMaxPerUser: 6,
    giftPinThresholdCoin: 5,
    blacklistKeywords: ['广告', '违规测试'],
    allowRequesterSkip: true,
    idleAutoPlay: true,
    danmakuKeywordFilterOnly: true,
    danmakuCaptureKeywords: [],
  };
}

export function createDefaultOverlay(): OverlayConfig {
  return {
    skin: 'glass',
    layoutMode: 'vertical',
    showCover: true,
    showRequester: true,
    showUpcoming: true,
    upcomingCount: 3,
    accentColor: '#e11d48',
    fontScale: 1,
    showVideoInOverlay: false,
  };
}

export function sanitizeRoomCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (cleaned.length >= 3 && cleaned.length <= 32) return cleaned;
  return 'STUDIO-01';
}

function hashPasscode(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(passcode, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPasscode(passcode: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(passcode, salt, 32);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

let cachedIdentityPepper: string | null = null;

function getServerIdentityPepper(dataDir: string): string {
  const fromEnv = (process.env.SYNCBEAT_IDENTITY_SALT || '').trim();
  if (fromEnv) return fromEnv;
  const identitySaltPath = path.resolve(dataDir, '.identity-salt');
  try {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    if (identitySaltPath.startsWith(dataDir + path.sep)) {
      if (fs.existsSync(identitySaltPath)) {
        const existing = fs.readFileSync(identitySaltPath, 'utf8').trim();
        if (existing.length >= 32) {
          return existing;
        }
      }
      const generated = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(identitySaltPath, generated, { encoding: 'utf8', mode: 0o600 });
      return generated;
    }
  } catch {
    // Fallback to ephemeral in-memory pepper when filesystem is read-only
  }
  if (!cachedIdentityPepper) {
    cachedIdentityPepper = crypto.randomBytes(32).toString('hex');
  }
  return cachedIdentityPepper;
}

export function normalizeBilibiliIdentityCode(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

export function validateBilibiliIdentityCode(raw: string): string {
  const normalized = normalizeBilibiliIdentityCode(raw);
  if (normalized.length < 6 || normalized.length > 64) {
    throw new Error('哔哩哔哩直播间身份码长度需在 6～64 位之间');
  }
  if (!/^[A-Z0-9_-]+$/.test(normalized)) {
    throw new Error('身份码仅支持字母、数字、下划线或连字符，请核对后重新粘贴');
  }
  if (/^(.)\1+$/.test(normalized) || normalized === 'STUDIO-01' || normalized === '123456') {
    throw new Error('请粘贴真实的哔哩哔哩直播间身份码，不能使用弱口令或示例编号');
  }
  return normalized;
}

export function deriveIdentityRoomCode(normalizedIdentityCode: string, dataDir?: string): string {
  const resolvedDir =
    dataDir ||
    (process.env.SYNCBEAT_DATA_DIR
      ? path.resolve(process.env.SYNCBEAT_DATA_DIR)
      : path.resolve(process.cwd(), 'data'));
  const pepper = getServerIdentityPepper(resolvedDir);
  const derived = crypto
    .scryptSync(normalizedIdentityCode, `syncbeat-bili-id-v1:${pepper}`, 16)
    .toString('hex')
    .slice(0, 12)
    .toUpperCase();
  return `BL-${derived}`;
}

export class RoomManager {
  private rooms = new Map<string, ActiveRoom>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActiveRoomCode: string | null = null;
  private readonly dataDir: string;
  private readonly storePath: string;
  private readonly backupV1Path: string;
  private readonly skipStartupBackgroundTasks: boolean;
  private readonly foliaConfirmMaxAttempts: number;
  private readonly foliaConfirmIntervalMs: number;
  private storageSaveBlocked = false;
  private roomsLoadError?: string;
  private vaultLoadError?: string;

  constructor(options: RoomManagerOptions = {}) {
    this.dataDir = options.dataDir
      ? path.resolve(options.dataDir)
      : process.env.SYNCBEAT_DATA_DIR
        ? path.resolve(process.env.SYNCBEAT_DATA_DIR)
        : path.resolve(process.cwd(), 'data');
    this.storePath = path.resolve(this.dataDir, 'rooms.json');
    this.backupV1Path = path.resolve(this.dataDir, 'rooms.backup-v1.json');
    this.skipStartupBackgroundTasks = Boolean(options.skipStartupBackgroundTasks);
    this.foliaConfirmMaxAttempts = Math.max(1, Math.min(10, options.foliaConfirmMaxAttempts ?? 4));
    this.foliaConfirmIntervalMs = Math.max(10, Math.min(1000, options.foliaConfirmIntervalMs ?? 150));
    this.loadPersistedRooms();
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getStorageHealth(): { roomsLoadError?: string; vaultLoadError?: string; saveBlocked: boolean } {
    return {
      ...(this.roomsLoadError ? { roomsLoadError: this.roomsLoadError } : {}),
      ...(this.vaultLoadError ? { vaultLoadError: this.vaultLoadError } : {}),
      saveBlocked: this.storageSaveBlocked,
    };
  }

  private loadPersistedRooms(): void {
    const vaultRes = loadEncryptedVaultDetailed(this.dataDir);
    const vault = vaultRes.payload;
    if (vaultRes.status !== 'fresh' && vaultRes.status !== 'ok') {
      this.storageSaveBlocked = true;
      this.vaultLoadError =
        vaultRes.error || '加密凭证库读取失败，已保护现有凭证库不被覆盖。';
    }
    if (vault.lastActiveRoomCode) {
      this.lastActiveRoomCode = sanitizeRoomCode(vault.lastActiveRoomCode);
    }

    if (!fs.existsSync(this.storePath)) return;

    let raw = '';
    let parsed: Record<string, PersistedRoomSnapshot>;
    try {
      raw = fs.readFileSync(this.storePath, 'utf8');
      const decoded = JSON.parse(raw) as unknown;
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error('rooms.json 根节点不是有效对象');
      }
      parsed = decoded as Record<string, PersistedRoomSnapshot>;
    } catch (err) {
      // S2 / D07: Corrupt or unreadable rooms.json — block persistence so the original file is NEVER overwritten!
      this.storageSaveBlocked = true;
      this.roomsLoadError =
        err instanceof Error
          ? `rooms.json 读取或解析失败（${err.message}），已阻止自动覆盖以保护原数据。`
          : 'rooms.json 读取或解析失败，已阻止自动覆盖以保护原数据。';
      return;
    }

    const snapshots = Object.values(parsed).filter((s) => Boolean(s?.roomCode));
    const needsV1Backup = snapshots.some((s) => s.schemaVersion !== 2);

    // S2: Write & read-back verify one-time v1 backup BEFORE committing migration
    if (needsV1Backup && !fs.existsSync(this.backupV1Path)) {
      try {
        if (!this.backupV1Path.startsWith(this.dataDir + path.sep)) {
          throw new Error('备份路径越界');
        }
        const tmpBackupPath = `${this.backupV1Path}.tmp`;
        fs.writeFileSync(tmpBackupPath, raw, 'utf8');
        const verifyRead = fs.readFileSync(tmpBackupPath, 'utf8');
        if (verifyRead !== raw) {
          throw new Error('备份内容校验不一致');
        }
        fs.renameSync(tmpBackupPath, this.backupV1Path);
        if (!fs.existsSync(this.backupV1Path)) {
          throw new Error('备份文件落盘校验失败');
        }
      } catch (err) {
        this.storageSaveBlocked = true;
        this.roomsLoadError =
          err instanceof Error
            ? `v1 配置迁移前备份失败（${err.message}），已中止覆盖写入以保护原 rooms.json。`
            : 'v1 配置迁移前备份失败，已中止覆盖写入以保护原 rooms.json。';
      }
    }

    for (const snap of snapshots) {
      const code = sanitizeRoomCode(snap.roomCode);
      const creds = vault.rooms[code];
      const room = this.createActiveRoom(code, snap.roomName || `直播间 ${code}`, snap, creds);
      this.rooms.set(code, room);

      if (!this.skipStartupBackgroundTasks) {
        if (room.state.foliaBridge.enabled && room.state.foliaBridge.autoConnectOnStartup) {
          room.foliaMonitor.configure({
            enabled: true,
            baseUrl: room.state.foliaBridge.baseUrl,
            token: room.secrets.foliaToken,
            autoReconnect: room.state.foliaBridge.autoReconnect,
          });
        }
        // Background re-verification of persisted accounts (never wipes valid login on network error)
        if (
          room.secrets.bilibiliCookie ||
          room.secrets.neteaseCookie ||
          room.secrets.qqmusicCookie
        ) {
          void this.verifyRoomAccounts(code).catch(() => {});
        }
      }
    }

    if (needsV1Backup && snapshots.length > 0 && !this.storageSaveBlocked) {
      this.savePersistedRooms();
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.savePersistedRooms();
    }, 300);
  }

  flushPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.savePersistedRooms();
  }

  dispose(): void {
    this.flushPersist();
    for (const room of this.rooms.values()) {
      try {
        room.foliaMonitor.stop();
      } catch {
        // ignore
      }
      try {
        room.liveBridge.disconnect();
      } catch {
        // ignore
      }
    }
  }

  private savePersistedRooms(): void {
    // S2 / D07: Never overwrite rooms.json or .credentials.enc if startup load/backup failed!
    if (this.storageSaveBlocked) {
      return;
    }
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      if (!this.storePath.startsWith(this.dataDir + path.sep)) return;
      const out: Record<string, PersistedRoomSnapshot> = {};
      for (const [code, room] of this.rooms.entries()) {
        out[code] = {
          schemaVersion: 2,
          roomCode: code,
          roomName: room.state.roomName,
          hostPasscodeHash: room.secrets.hostPasscodeHash,
          identityCodeHash: room.secrets.identityCodeHash,
          identityBound: room.state.identityBound,
          rules: room.state.rules,
          overlay: room.state.overlay,
          idlePlaylist: room.state.idlePlaylist,
          idleCustomized: room.idleCustomized,
          bilibiliRoomId: room.state.liveBridge.bilibiliRoomId,
          queue: room.state.queue,
          foliaBaseUrl: room.state.foliaBridge.baseUrl,
          foliaEnabled: room.state.foliaBridge.enabled,
          foliaSyncPlayback: false,
          foliaTakeoverMode: room.state.foliaBridge.takeoverMode,
          foliaAutoConnectOnStartup: room.state.foliaBridge.autoConnectOnStartup,
          foliaAutoReconnect: room.state.foliaBridge.autoReconnect,
          foliaAllowDanmakuControl: room.state.foliaBridge.allowDanmakuControl,
          foliaUpgradeNotice: room.state.foliaBridge.upgradeNotice,
          playbackVolume: room.state.playback.volume,
          playbackPreferVideoMode: room.state.playback.preferVideoMode,
        };
      }
      const payload = JSON.stringify(out, null, 2);
      const tmpPath = `${this.storePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
      fs.renameSync(tmpPath, this.storePath);

      // Persist sensitive cookies, profiles & hashed host sessions in AES-256-GCM vault
      // Note: legacy kugouCookie is preserved untouched for safe downgrade/rollback without ever invoking Kugou APIs
      const now = Date.now();
      const vaultRooms: Record<string, PersistedRoomCredentials> = {};
      for (const [code, room] of this.rooms.entries()) {
        const activeSessions = Array.from(room.secrets.hostSessions.entries())
          .filter(([, exp]) => exp > now)
          .slice(-MAX_HOST_SESSIONS_PER_ROOM)
          .map(([tokenHash, expiresAt]) => ({ tokenHash, expiresAt }));

        const hasAccounts =
          Boolean(room.secrets.bilibiliCookie) ||
          Boolean(room.secrets.neteaseCookie) ||
          Boolean(room.secrets.qqmusicCookie) ||
          Boolean(room.secrets.kugouCookie) ||
          Boolean(room.secrets.foliaToken) ||
          activeSessions.length > 0;

        if (!hasAccounts) continue;

        vaultRooms[code] = {
          bilibiliCookie: room.secrets.bilibiliCookie,
          neteaseCookie: room.secrets.neteaseCookie,
          qqmusicCookie: room.secrets.qqmusicCookie,
          kugouCookie: room.secrets.kugouCookie,
          foliaToken: room.secrets.foliaToken,
          accounts: {
            bilibili: room.secrets.bilibiliCookie ? room.state.accounts.bilibili : undefined,
            netease: room.secrets.neteaseCookie ? room.state.accounts.netease : undefined,
            qqmusic: room.secrets.qqmusicCookie ? room.state.accounts.qqmusic : undefined,
            kugou: room.secrets.kugouCookie ? room.state.accounts.kugou : undefined,
          },
          hostSessions: activeSessions,
        };
      }
      const vaultPayload: PersistedVaultPayload = {
        schemaVersion: 1,
        lastActiveRoomCode: this.lastActiveRoomCode || undefined,
        rooms: vaultRooms,
      };
      saveEncryptedVault(this.dataDir, vaultPayload);
    } catch {
      // non-fatal on ephemeral container
    }
  }

  private createActiveRoom(
    roomCode: string,
    roomName: string,
    snap?: PersistedRoomSnapshot,
    creds?: PersistedRoomCredentials,
  ): ActiveRoom {
    const emptyAccount: AccountProfile = { loggedIn: false };
    const hasPersistedIdle = Boolean(snap && Array.isArray(snap.idlePlaylist));
    const idleList = (hasPersistedIdle ? snap!.idlePlaylist : defaultIdlePlaylist()).map(migrateLegacyTrack);
    const queueList = (Array.isArray(snap?.queue) ? snap!.queue : []).map(migrateLegacyTrack);
    const now = Date.now();

    const restoredSessions = new Map<string, number>();
    if (Array.isArray(creds?.hostSessions)) {
      for (const entry of creds.hostSessions) {
        if (
          entry &&
          typeof entry.tokenHash === 'string' &&
          entry.tokenHash.length === 64 &&
          typeof entry.expiresAt === 'number' &&
          entry.expiresAt > now
        ) {
          restoredSessions.set(entry.tokenHash, entry.expiresAt);
        }
      }
    }

    const restoreAccount = (
      cookie?: string,
      profile?: AccountProfile,
    ): AccountProfile => {
      if (cookie && profile?.loggedIn) {
        return {
          ...profile,
          loggedIn: true,
          verificationStatus: profile.verificationStatus || 'pending',
        };
      }
      return { ...emptyAccount };
    };

    const isLegacySnap = Boolean(snap && snap.schemaVersion !== 2);
    const migratedFromLegacySync = Boolean(isLegacySnap && snap?.foliaSyncPlayback);
    const takeoverMode = isLegacySnap
      ? false
      : Boolean(snap?.foliaTakeoverMode);
    const upgradeNotice = migratedFromLegacySync
      ? '已从旧版「自动同步播放至 Folia」安全迁移：为避免本地与 Folia 同时出声，已切换为「本地播放模式」。如需由 Folia 统一出声并渲染歌词，请在「Folia 舞台」中开启「由 Folia 接管播放」。'
      : snap?.foliaUpgradeNotice;

    const migratedRules = migrateLegacyRules(snap?.rules);

    const state: RoomState = {
      roomCode,
      roomName,
      hasHostPasscode: Boolean(snap?.hostPasscodeHash || snap?.identityCodeHash),
      identityBound: Boolean(snap?.identityBound || snap?.identityCodeHash),
      playback: {
        currentTrack: null,
        isPlaying: false,
        positionSec: 0,
        updatedAt: now,
        volume:
          typeof snap?.playbackVolume === 'number' && Number.isFinite(snap.playbackVolume)
            ? Math.min(1, Math.max(0, snap.playbackVolume))
            : 0.8,
        muted: false,
        preferVideoMode: Boolean(snap?.playbackPreferVideoMode),
        playbackEngine: takeoverMode ? 'folia' : 'local',
      },
      queue: queueList,
      history: [],
      idlePlaylist: idleList,
      rules: migratedRules,
      overlay: snap?.overlay ? { ...createDefaultOverlay(), ...snap.overlay } : createDefaultOverlay(),
      accounts: {
        bilibili: restoreAccount(creds?.bilibiliCookie, creds?.accounts?.bilibili),
        netease: restoreAccount(creds?.neteaseCookie, creds?.accounts?.netease),
        qqmusic: restoreAccount(creds?.qqmusicCookie, creds?.accounts?.qqmusic),
      },
      foliaBridge: {
        enabled: Boolean(snap?.foliaEnabled),
        connected: false,
        connectionState: snap?.foliaEnabled ? 'waiting' : 'disabled',
        wsConnected: false,
        baseUrl: snap?.foliaBaseUrl || DEFAULT_FOLIA_BASE_URL,
        hasToken: Boolean(creds?.foliaToken),
        syncPlaybackToFolia: false,
        takeoverMode,
        autoConnectOnStartup: snap?.foliaAutoConnectOnStartup !== false,
        autoReconnect: snap?.foliaAutoReconnect !== false,
        allowDanmakuControl: snap?.foliaAllowDanmakuControl !== false,
        upgradeNotice,
      },
      liveBridge: {
        bilibiliRoomId: snap?.bilibiliRoomId || '',
        connected: false,
      },
      danmakuLog: [
        {
          id: `sys-${now}`,
          type: 'system',
          username: '系统',
          content: `Vespertide 桌面直播台已就绪，支持网易云、QQ音乐、哔哩哔哩与 Folia 舞台单路播放`,
          timestamp: now,
        },
      ],
      devices: [],
      obsOverlayCount: 0,
      failedTracks: [],
      ...(this.storageSaveBlocked || this.roomsLoadError || this.vaultLoadError
        ? {
            storageHealth: {
              ...(this.roomsLoadError ? { roomsLoadError: this.roomsLoadError } : {}),
              ...(this.vaultLoadError ? { vaultLoadError: this.vaultLoadError } : {}),
              saveBlocked: this.storageSaveBlocked,
            },
          }
        : {}),
    };

    const room: ActiveRoom = {
      state,
      secrets: {
        hostPasscodeHash: snap?.hostPasscodeHash,
        identityCodeHash: snap?.identityCodeHash,
        hostSessions: restoredSessions,
        bilibiliCookie: creds?.bilibiliCookie,
        neteaseCookie: creds?.neteaseCookie,
        qqmusicCookie: creds?.qqmusicCookie,
        kugouCookie: creds?.kugouCookie,
        foliaToken: creds?.foliaToken,
      },
      idleCustomized: Boolean(snap?.idleCustomized),
      clients: new Map(),
      userCooldowns: new Map(),
      activationSeq: 0,
      handledErrorTrackId: null,
      triedFailoverKeys: new Set(),
      localFailoverAttemptsUsed: 0,
      idleCycleFailedKeys: new Set(),
      consecutiveFoliaProtocolErrors: 0,
      lastFoliaProtocolErrorCode: null,
      accountOpSeq: { bilibili: 0, netease: 0, qqmusic: 0 },
      foliaMonitor: new FoliaPlayerMonitor({
        roomCode,
        onStateChange: (update) => {
          this.handleFoliaMonitorUpdate(room, update);
        },
        onManagedTrackEnded: (endedTrackId) => {
          void this.handleManagedFoliaTrackEnded(room, endedTrackId);
        },
        onManagedTrackDetached: (detachedTrackId, foreignTrack) => {
          this.handleManagedFoliaTrackDetached(room, detachedTrackId, foreignTrack);
        },
      }),
      liveBridge: new BilibiliLiveBridge({
        onStatus: (status) => {
          room.state.liveBridge = status;
          this.broadcastRoomState(room);
        },
        onDanmaku: (msg) => {
          void this.handleIncomingDanmaku(room, msg.username, msg.content, msg.uid, msg.guardLevel);
        },
        shouldCaptureDanmaku: (content) => this.shouldCaptureDanmaku(room, content),
        onGift: (gift) => {
          this.handleIncomingGift(room, gift.username, gift.uid, gift.giftName, gift.num, gift.totalCoinYuan);
        },
        onSystemLog: (text) => {
          this.pushDanmakuEvent(room, {
            id: `sys-${crypto.randomUUID()}`,
            type: 'system',
            username: '弹幕连接',
            content: text,
            timestamp: Date.now(),
          });
        },
      }),
    };

    return room;
  }

  getOrCreateRoom(rawCode: string, roomName?: string): ActiveRoom {
    const code = sanitizeRoomCode(rawCode);
    const existing = this.rooms.get(code);
    if (existing) return existing;
    const room = this.createActiveRoom(code, roomName || `音律直播间 ${code}`);
    this.rooms.set(code, room);
    this.schedulePersist();
    return room;
  }

  getRoomState(rawCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    return room.state;
  }

  private redactTrackForPublic(track: MediaTrack): MediaTrack {
    const {
      requesterUid: _uid,
      alternateCandidates: _alts,
      directUrl,
      coverUrl,
      embedUrl,
      ...safeTrack
    } = track;
    return {
      ...safeTrack,
      coverUrl: scrubSensitiveUrl(coverUrl) || '',
      directUrl: scrubSensitiveUrl(directUrl, { dropIfTokenized: true }),
      embedUrl: scrubSensitiveUrl(embedUrl),
    };
  }

  private redactPlaybackForPublic(playback: RoomState['playback']): RoomState['playback'] {
    return {
      ...playback,
      currentTrack: playback.currentTrack ? this.redactTrackForPublic(playback.currentTrack) : null,
      resolvedStreamUrl: undefined,
      playbackError: undefined,
      streamWarning: undefined,
    };
  }

  redactRoomStateForPublic(state: RoomState): RoomState {
    return {
      ...state,
      playback: this.redactPlaybackForPublic(state.playback),
      queue: state.queue.map((t) => this.redactTrackForPublic(t)),
      history: [],
      idlePlaylist: [],
      rules: {
        ...state.rules,
        blacklistKeywords: [],
        danmakuCaptureKeywords: [],
      },
      accounts: {
        bilibili: { loggedIn: false },
        netease: { loggedIn: false },
        qqmusic: { loggedIn: false },
      },
      foliaBridge: {
        enabled: false,
        connected: false,
        connectionState: 'disabled',
        wsConnected: false,
        baseUrl: '',
        hasToken: false,
        syncPlaybackToFolia: false,
        takeoverMode: false,
        autoConnectOnStartup: false,
        autoReconnect: false,
        allowDanmakuControl: false,
      },
      liveBridge: {
        bilibiliRoomId: '',
        connected: state.liveBridge.connected,
      },
      danmakuLog: [],
      devices: [],
      obsOverlayCount: state.obsOverlayCount,
      failedTracks: [],
      storageHealth: undefined,
    };
  }

  getScopedRoomState(rawCode: string, includeHostData: boolean): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    return includeHostData ? room.state : this.redactRoomStateForPublic(room.state);
  }

  getFoliaSearchContext(rawCode: string): ProviderAuthContext['folia'] {
    const room = this.getOrCreateRoom(rawCode);
    if (!room.state.foliaBridge.enabled) return undefined;
    return {
      enabled: true,
      baseUrl: room.state.foliaBridge.baseUrl,
      token: room.secrets.foliaToken,
    };
  }

  getProviderAuthContext(rawCode: string): ProviderAuthContext {
    const room = this.getOrCreateRoom(rawCode);
    return {
      bilibili:
        room.state.accounts.bilibili.verificationStatus === 'invalid'
          ? undefined
          : room.secrets.bilibiliCookie,
      netease:
        room.state.accounts.netease.verificationStatus === 'invalid'
          ? undefined
          : room.secrets.neteaseCookie,
      qqmusic:
        room.state.accounts.qqmusic.verificationStatus === 'invalid'
          ? undefined
          : room.secrets.qqmusicCookie,
      folia: this.getFoliaSearchContext(rawCode),
    };
  }

  getRoomDiagnostics(rawCode: string, port?: number): {
    roomCode: string;
    dataDir: string;
    port?: number;
    obsOverlayCount: number;
    bilibiliRoomId: string;
    bilibiliAnchorUid?: string;
    hasHostPasscode: boolean;
    identityBound: boolean;
    foliaTakeoverMode: boolean;
    foliaConnectionState: string;
  } {
    const room = this.getOrCreateRoom(rawCode);
    return {
      roomCode: room.state.roomCode,
      dataDir: this.dataDir,
      port,
      obsOverlayCount: room.state.obsOverlayCount,
      bilibiliRoomId: room.state.liveBridge.bilibiliRoomId,
      bilibiliAnchorUid: room.state.accounts.bilibili.uid,
      hasHostPasscode: room.state.hasHostPasscode,
      identityBound: room.state.identityBound,
      foliaTakeoverMode: room.state.foliaBridge.takeoverMode,
      foliaConnectionState: room.state.foliaBridge.connectionState || 'disabled',
    };
  }

  private issueHostToken(room: ActiveRoom): string {
    const token = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    for (const [h, exp] of room.secrets.hostSessions.entries()) {
      if (exp <= now) room.secrets.hostSessions.delete(h);
    }
    room.secrets.hostSessions.set(hashSessionToken(token), now + HOST_SESSION_TTL_MS);
    while (room.secrets.hostSessions.size > MAX_HOST_SESSIONS_PER_ROOM) {
      const oldestKey = room.secrets.hostSessions.keys().next().value;
      if (oldestKey) room.secrets.hostSessions.delete(oldestKey);
      else break;
    }
    this.lastActiveRoomCode = room.state.roomCode;
    return token;
  }

  getLastActiveRoomCode(): string | null {
    if (this.lastActiveRoomCode && this.rooms.has(this.lastActiveRoomCode)) {
      return this.lastActiveRoomCode;
    }
    return null;
  }

  isAuthorizedHost(rawCode: string, authHeader?: string, cookieToken?: string): boolean {
    const room = this.getOrCreateRoom(rawCode);
    // If room has no host passcode or identity lock configured yet, allow seamless console control
    if (!room.secrets.hostPasscodeHash && !room.secrets.identityCodeHash) return true;

    const candidates: string[] = [];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer) candidates.push(bearer);
    }
    if (cookieToken && cookieToken.trim()) {
      candidates.push(cookieToken.trim());
    }
    if (candidates.length === 0) return false;

    const now = Date.now();
    for (const token of candidates) {
      const tokenHash = hashSessionToken(token);
      const expiresAt = room.secrets.hostSessions.get(tokenHash);
      if (expiresAt && expiresAt > now) {
        return true;
      }
      if (expiresAt && expiresAt <= now) {
        room.secrets.hostSessions.delete(tokenHash);
      }
    }
    return false;
  }

  revokeHostSession(rawCode: string, authHeader?: string, cookieToken?: string): void {
    const code = sanitizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) return;
    let changed = false;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer && room.secrets.hostSessions.delete(hashSessionToken(bearer))) {
        changed = true;
      }
    }
    if (cookieToken && cookieToken.trim()) {
      if (room.secrets.hostSessions.delete(hashSessionToken(cookieToken.trim()))) {
        changed = true;
      }
    }
    if (changed) {
      this.flushPersist();
    }
  }

  setHostPasscode(rawCode: string, passcode: string): string {
    const room = this.getOrCreateRoom(rawCode);
    const cleaned = passcode.trim();
    // Rotate sessions whenever host passcode is changed or cleared
    room.secrets.hostSessions.clear();
    if (!cleaned) {
      room.secrets.hostPasscodeHash = undefined;
      room.state.hasHostPasscode = Boolean(room.secrets.identityCodeHash);
      const token = room.secrets.identityCodeHash ? this.issueHostToken(room) : '';
      if (room.state.hasHostPasscode) {
        for (const client of room.clients.values()) {
          client.isPrivileged = false;
        }
      }
      this.flushPersist();
      this.broadcastRoomState(room);
      return token;
    }
    room.secrets.hostPasscodeHash = hashPasscode(cleaned);
    room.state.hasHostPasscode = true;
    for (const client of room.clients.values()) {
      client.isPrivileged = false;
    }
    const token = this.issueHostToken(room);
    this.flushPersist();
    this.broadcastRoomState(room);
    return token;
  }

  verifyHostPasscode(rawCode: string, passcode: string): string | null {
    const room = this.getOrCreateRoom(rawCode);
    if (!room.secrets.hostPasscodeHash && !room.secrets.identityCodeHash) {
      const token = this.issueHostToken(room);
      this.flushPersist();
      return token;
    }
    const matchedPasscode =
      Boolean(room.secrets.hostPasscodeHash) &&
      verifyPasscode(passcode, room.secrets.hostPasscodeHash!);
    const matchedIdentity =
      Boolean(room.secrets.identityCodeHash) &&
      verifyPasscode(normalizeBilibiliIdentityCode(passcode), room.secrets.identityCodeHash!);

    if (!matchedPasscode && !matchedIdentity) {
      return null;
    }
    const token = this.issueHostToken(room);
    this.flushPersist();
    return token;
  }

  /**
   * Verify existing passcode or legacy Bilibili identity code, then migrate a locked room
   * to an unlocked local desktop workspace while preserving all accounts, rules, queue, and idle playlist.
   */
  migrateLockedRoomToLocal(rawCode: string, passcodeOrIdentityCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    if (!room.secrets.hostPasscodeHash && !room.secrets.identityCodeHash) {
      return room.state;
    }
    const candidate = String(passcodeOrIdentityCode || '');
    const matchedPasscode =
      Boolean(room.secrets.hostPasscodeHash) &&
      verifyPasscode(candidate, room.secrets.hostPasscodeHash!);
    const matchedIdentity =
      Boolean(room.secrets.identityCodeHash) &&
      verifyPasscode(normalizeBilibiliIdentityCode(candidate), room.secrets.identityCodeHash!);

    if (!matchedPasscode && !matchedIdentity) {
      throw new Error('旧口令或身份码校验未通过，无法解除本地锁定');
    }

    room.secrets.hostPasscodeHash = undefined;
    room.secrets.identityCodeHash = undefined;
    room.secrets.hostSessions.clear();
    room.state.hasHostPasscode = false;
    room.state.identityBound = false;
    for (const client of room.clients.values()) {
      if (client.device.role === 'console') {
        client.isPrivileged = true;
      }
    }
    this.lastActiveRoomCode = room.state.roomCode;
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  private recomputeObsOverlayCount(room: ActiveRoom): void {
    let count = 0;
    for (const c of room.clients.values()) {
      if (c.device.role === 'overlay') count += 1;
    }
    room.state.obsOverlayCount = count;
  }

  registerClient(
    rawCode: string,
    ws: WebSocket,
    role: ClientRole,
    label?: string,
    isPrivileged = false,
  ): string {
    const room = this.getOrCreateRoom(rawCode);
    const clientId = crypto.randomUUID();
    const roleLabelMap: Record<ClientRole, string> = {
      console: '桌面主控台',
      remote: '副屏遥控',
      overlay: 'OBS组件',
      request: '观众点歌',
    };
    const device: ConnectedDevice = {
      clientId,
      role,
      label: label || roleLabelMap[role],
      connectedAt: Date.now(),
    };
    const privileged = Boolean(isPrivileged && role === 'console');
    room.clients.set(clientId, { ws, device, isPrivileged: privileged });
    room.state.devices = Array.from(room.clients.values()).map((c) => c.device);
    this.recomputeObsOverlayCount(room);

    // Send scoped initial state based on client role & host authorization
    this.safeSend(ws, {
      type: 'room:state',
      payload: privileged ? room.state : this.redactRoomStateForPublic(room.state),
    });
    // Notify privileged host consoles of updated device list & real OBS overlay count
    this.broadcast(
      room,
      {
        type: 'devices:update',
        payload: room.state.devices,
        obsOverlayCount: room.state.obsOverlayCount,
      },
      true,
    );
    return clientId;
  }

  setClientPrivilege(rawCode: string, clientId: string, isPrivileged: boolean): void {
    const code = sanitizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) return;
    const client = room.clients.get(clientId);
    if (!client) return;
    const canBePrivileged = client.device.role === 'console';
    const nextPrivileged = Boolean(isPrivileged && canBePrivileged);
    client.isPrivileged = nextPrivileged;
    this.safeSend(client.ws, {
      type: 'room:state',
      payload: nextPrivileged ? room.state : this.redactRoomStateForPublic(room.state),
    });
  }

  unregisterClient(rawCode: string, clientId: string): void {
    const code = sanitizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) return;
    room.clients.delete(clientId);
    room.state.devices = Array.from(room.clients.values()).map((c) => c.device);
    this.recomputeObsOverlayCount(room);
    this.broadcast(
      room,
      {
        type: 'devices:update',
        payload: room.state.devices,
        obsOverlayCount: room.state.obsOverlayCount,
      },
      true,
    );
  }

  private safeSend(ws: WebSocket, msg: unknown): void {
    if (ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // ignore closed socket
      }
    }
  }

  private broadcast(room: ActiveRoom, msg: unknown, privilegedOnly = false): void {
    const serialized = JSON.stringify(msg);
    for (const { ws, isPrivileged } of room.clients.values()) {
      if (privilegedOnly && !isPrivileged) continue;
      if (ws.readyState === 1) {
        try {
          ws.send(serialized);
        } catch {
          // ignore
        }
      }
    }
  }

  private broadcastQueueUpdate(room: ActiveRoom): void {
    let fullSerialized: string | null = null;
    let publicSerialized: string | null = null;
    for (const { ws, isPrivileged } of room.clients.values()) {
      if (ws.readyState !== 1) continue;
      try {
        if (isPrivileged) {
          fullSerialized ??= JSON.stringify({ type: 'queue:update', payload: room.state.queue });
          ws.send(fullSerialized);
        } else {
          publicSerialized ??= JSON.stringify({
            type: 'queue:update',
            payload: room.state.queue.map((t) => this.redactTrackForPublic(t)),
          });
          ws.send(publicSerialized);
        }
      } catch {
        // ignore
      }
    }
  }

  private broadcastPlaybackUpdate(room: ActiveRoom): void {
    let fullSerialized: string | null = null;
    let publicSerialized: string | null = null;
    for (const { ws, isPrivileged } of room.clients.values()) {
      if (ws.readyState !== 1) continue;
      try {
        if (isPrivileged) {
          fullSerialized ??= JSON.stringify({
            type: 'playback:update',
            payload: room.state.playback,
          });
          ws.send(fullSerialized);
        } else {
          publicSerialized ??= JSON.stringify({
            type: 'playback:update',
            payload: this.redactPlaybackForPublic(room.state.playback),
          });
          ws.send(publicSerialized);
        }
      } catch {
        // ignore
      }
    }
  }

  broadcastRoomState(room: ActiveRoom): void {
    let fullSerialized: string | null = null;
    let publicSerialized: string | null = null;
    for (const { ws, isPrivileged } of room.clients.values()) {
      if (ws.readyState !== 1) continue;
      try {
        if (isPrivileged) {
          fullSerialized ??= JSON.stringify({ type: 'room:state', payload: room.state });
          ws.send(fullSerialized);
        } else {
          publicSerialized ??= JSON.stringify({
            type: 'room:state',
            payload: this.redactRoomStateForPublic(room.state),
          });
          ws.send(publicSerialized);
        }
      } catch {
        // ignore
      }
    }
  }

  private pushDanmakuEvent(room: ActiveRoom, item: DanmakuEventItem): void {
    room.state.danmakuLog = [item, ...room.state.danmakuLog].slice(0, 80);
    this.broadcast(room, { type: 'danmaku:event', payload: item }, true);
  }

  setBilibiliSession(rawCode: string, cookieString: string, profile: AccountProfile): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.accountOpSeq.bilibili += 1;
    room.secrets.bilibiliCookie = cookieString;
    room.state.accounts.bilibili = profile;
    this.lastActiveRoomCode = room.state.roomCode;
    this.flushPersist();
    this.pushDanmakuEvent(room, {
      id: `acc-${crypto.randomUUID()}`,
      type: 'system',
      username: '账号中心',
      content: `B站账号已登录：${profile.nickname}（${profile.vipLabel || '已验证'}）`,
      timestamp: Date.now(),
    });
    this.broadcastRoomState(room);
    return room.state;
  }

  clearBilibiliSession(rawCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.accountOpSeq.bilibili += 1;
    room.secrets.bilibiliCookie = undefined;
    room.state.accounts.bilibili = { loggedIn: false };
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  setNetEaseSession(rawCode: string, cookieString: string, profile: AccountProfile): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.accountOpSeq.netease += 1;
    room.secrets.neteaseCookie = cookieString;
    room.state.accounts.netease = profile;
    this.lastActiveRoomCode = room.state.roomCode;
    this.flushPersist();
    this.pushDanmakuEvent(room, {
      id: `acc-${crypto.randomUUID()}`,
      type: 'system',
      username: '账号中心',
      content: `网易云账号已绑定：${profile.nickname}（${profile.vipLabel || '已验证'}）`,
      timestamp: Date.now(),
    });
    this.broadcastRoomState(room);
    return room.state;
  }

  clearNetEaseSession(rawCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.accountOpSeq.netease += 1;
    room.secrets.neteaseCookie = undefined;
    room.state.accounts.netease = { loggedIn: false };
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  setQQMusicSession(rawCode: string, cookieString: string, profile: AccountProfile): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.accountOpSeq.qqmusic += 1;
    room.secrets.qqmusicCookie = cookieString;
    room.state.accounts.qqmusic = profile;
    this.lastActiveRoomCode = room.state.roomCode;
    this.flushPersist();
    this.pushDanmakuEvent(room, {
      id: `acc-${crypto.randomUUID()}`,
      type: 'system',
      username: '账号中心',
      content: `QQ音乐账号已绑定：${profile.nickname}（${profile.vipLabel || '已验证'}）`,
      timestamp: Date.now(),
    });
    this.broadcastRoomState(room);
    return room.state;
  }

  clearQQMusicSession(rawCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.accountOpSeq.qqmusic += 1;
    room.secrets.qqmusicCookie = undefined;
    room.state.accounts.qqmusic = { loggedIn: false };
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  async verifyRoomAccounts(rawCode: string): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    let changed = false;

    const tasks: Array<Promise<void>> = [];

    if (room.secrets.bilibiliCookie && room.state.accounts.bilibili.loggedIn) {
      const seq = room.accountOpSeq.bilibili;
      const snapshotCookie = room.secrets.bilibiliCookie;
      tasks.push(
        verifyBilibiliCookieDetailed(snapshotCookie).then((res) => {
          if (room.accountOpSeq.bilibili !== seq || room.secrets.bilibiliCookie !== snapshotCookie) {
            return;
          }
          if (res.ok && res.profile) {
            room.state.accounts.bilibili = res.profile;
          } else if (res.status === 'network_error') {
            room.state.accounts.bilibili = {
              ...room.state.accounts.bilibili,
              verificationStatus: 'pending',
              verificationMessage: '暂未验证（网络异常，已保留登录状态）',
            };
          } else {
            room.state.accounts.bilibili = {
              ...room.state.accounts.bilibili,
              verificationStatus: 'invalid',
              verificationMessage: res.error || 'B站登录态已失效，请重新扫码',
            };
          }
          changed = true;
        }),
      );
    }

    if (room.secrets.neteaseCookie && room.state.accounts.netease.loggedIn) {
      const seq = room.accountOpSeq.netease;
      const snapshotCookie = room.secrets.neteaseCookie;
      tasks.push(
        verifyNetEaseCookieDetailed(snapshotCookie).then((res) => {
          if (room.accountOpSeq.netease !== seq || room.secrets.neteaseCookie !== snapshotCookie) {
            return;
          }
          if (res.ok && res.profile) {
            room.state.accounts.netease = res.profile;
          } else if (res.status === 'network_error') {
            room.state.accounts.netease = {
              ...room.state.accounts.netease,
              verificationStatus: 'pending',
              verificationMessage: '暂未验证（网络异常，已保留登录状态）',
            };
          } else {
            room.state.accounts.netease = {
              ...room.state.accounts.netease,
              verificationStatus: 'invalid',
              verificationMessage: res.error || '网易云登录态已失效，请重新扫码',
            };
          }
          changed = true;
        }),
      );
    }

    if (room.secrets.qqmusicCookie && room.state.accounts.qqmusic.loggedIn) {
      const seq = room.accountOpSeq.qqmusic;
      const snapshotCookie = room.secrets.qqmusicCookie;
      tasks.push(
        verifyQQMusicCookieDetailed(snapshotCookie).then((res) => {
          if (room.accountOpSeq.qqmusic !== seq || room.secrets.qqmusicCookie !== snapshotCookie) {
            return;
          }
          if (res.ok && res.profile) {
            room.state.accounts.qqmusic = res.profile;
          } else if (res.status === 'network_error') {
            room.state.accounts.qqmusic = {
              ...room.state.accounts.qqmusic,
              verificationStatus: 'pending',
              verificationMessage: '暂未验证（网络异常，已保留登录状态）',
            };
          } else {
            room.state.accounts.qqmusic = {
              ...room.state.accounts.qqmusic,
              verificationStatus: 'invalid',
              verificationMessage: res.error || 'QQ音乐登录态已失效，请重新扫码',
            };
          }
          changed = true;
        }),
      );
    }

    await Promise.all(tasks);
    if (changed) {
      this.schedulePersist();
      this.broadcastRoomState(room);
    }
    return room.state;
  }

  private handleManagedFoliaTrackDetached(
    room: ActiveRoom,
    detachedTrackId: string,
    foreignTrack: { title?: string; artist?: string },
  ): void {
    if (room.state.playback.playbackEngine !== 'folia') return;
    if (room.state.playback.currentTrack?.id !== detachedTrackId) return;
    const foreignLabel = foreignTrack.title
      ? foreignTrack.artist
        ? `${foreignTrack.title} - ${foreignTrack.artist}`
        : foreignTrack.title
      : '其他曲目';
    const notice = `检测到 Folia 已手动切至《${foreignLabel}》，已停止对原曲目的进度关联与控制；点击「重试播放」可重新接管。`;
    room.state.playback = {
      ...room.state.playback,
      isPlaying: false,
      externalPlaybackStarted: false,
      foliaConfirmationState: 'detached',
      playbackError: notice,
      streamWarning: notice,
      updatedAt: Date.now(),
    };
    this.broadcastRoomState(room);
    this.broadcastPlaybackUpdate(room);
  }

  private handleFoliaMonitorUpdate(room: ActiveRoom, update: FoliaMonitorStateUpdate): void {
    const snap = update.snapshot;
    const now = Date.now();
    const currentFoliaTitle = snap?.current?.title
      ? snap.current.artist
        ? `${snap.current.title} - ${snap.current.artist}`
        : snap.current.title
      : undefined;
    const estNowPosMs = snap ? estimateFoliaPositionMs(snap, now) : undefined;
    const currentPosSec = estNowPosMs !== undefined ? Math.max(0, Math.floor(estNowPosMs / 1000)) : undefined;
    const currentDurSec = snap && snap.durationMs > 0 ? Math.round(snap.durationMs / 1000) : undefined;

    room.state.foliaBridge = {
      ...room.state.foliaBridge,
      connected: update.connected,
      connectionState: update.connectionState,
      wsConnected: update.wsConnected,
      statusMessage: update.statusMessage,
      lastErrorCode: update.lastErrorCode,
      currentFoliaTitle,
      currentPositionSec: currentPosSec,
      currentDurationSec: currentDurSec,
      playerState: snap?.playerState,
      playbackContext: snap?.playbackContext,
      controlCapabilities: snap?.controlCapabilities,
      lastCheckedAt: now,
    };

    // Synchronize inbound Folia state to local playback ONLY in Folia takeover mode
    // AND ONLY when the snapshot actually matches our currently managed track (F2/F3).
    let playbackUpdated = false;
    if (room.state.playback.playbackEngine === 'folia' && room.state.playback.currentTrack) {
      const managed = room.foliaMonitor.getManagedTrack();
      const matchesManaged = Boolean(
        managed &&
          !managed.detached &&
          managed.trackId === room.state.playback.currentTrack.id &&
          snap?.current &&
          matchesFoliaSongRef(snap.current, managed.songRef),
      );

      if (snap && matchesManaged && room.state.playback.foliaConfirmationState !== 'detached') {
        const nextDurationSec =
          snap.durationMs > 0
            ? Math.round(snap.durationMs / 1000)
            : room.state.playback.foliaDurationSec || room.state.playback.currentTrack.durationSec;
        if (nextDurationSec > 0 && room.state.playback.currentTrack.durationSec <= 0) {
          room.state.playback.currentTrack.durationSec = nextDurationSec;
        }
        const isAuthoritativeActive =
          snap.playerState === 'PLAYING' || snap.playerState === 'PAUSED';
        // IMPORTANT (F3/D02): Because we extrapolated estNowPosMs to `now`,
        // we MUST also refresh foliaSampledAtMs to `now` so the frontend does NOT double-add elapsed time!
        room.state.playback = {
          ...room.state.playback,
          isPlaying: snap.playerState === 'PLAYING',
          positionSec: Math.max(0, Math.floor((estNowPosMs ?? snap.positionMs) / 1000)),
          updatedAt: now,
          externalPlaybackStarted: isAuthoritativeActive
            ? true
            : room.state.playback.externalPlaybackStarted,
          foliaConfirmationState: isAuthoritativeActive
            ? 'confirmed'
            : room.state.playback.foliaConfirmationState,
          foliaPlayerState: snap.playerState,
          foliaPlaybackContext: snap.playbackContext,
          foliaSampledAtMs: now,
          foliaDurationSec: nextDurationSec,
          foliaControlCapabilities: snap.controlCapabilities,
          playbackError:
            update.connectionState === 'reconnecting'
              ? 'Folia 外部播放器已断开，正在重新连接（队列已保留）…'
              : update.connectionState === 'auth_failed'
                ? 'Folia Bearer Token 校验失败，请在「Folia 舞台」中核对令牌（队列已保留）。'
                : undefined,
          streamWarning:
            update.connectionState === 'reconnecting'
              ? 'Folia 外部播放器已断开，正在重新连接…'
              : update.connectionState === 'auth_failed'
                ? 'Folia Bearer Token 校验失败，请在「Folia 舞台」中核对令牌。'
                : undefined,
        };
        playbackUpdated = true;
      } else if (
        snap &&
        managed &&
        !managed.detached &&
        managed.trackId === room.state.playback.currentTrack.id &&
        snap.playerState === 'IDLE' &&
        room.state.playback.externalPlaybackStarted
      ) {
        // Managed track stopped to IDLE (e.g. manual stop mid-song, A13): reflect IDLE/not playing without auto-advancing
        room.state.playback = {
          ...room.state.playback,
          isPlaying: false,
          foliaPlayerState: 'IDLE',
          foliaSampledAtMs: now,
          updatedAt: now,
        };
        playbackUpdated = true;
      } else if (
        update.connectionState === 'reconnecting' ||
        update.connectionState === 'auth_failed'
      ) {
        const errMsg =
          update.connectionState === 'auth_failed'
            ? 'Folia Bearer Token 校验失败，请在「Folia 舞台」中核对令牌（队列已保留）。'
            : 'Folia 外部播放器已断开，正在重新连接（队列已保留）…';
        room.state.playback = {
          ...room.state.playback,
          playbackError: errMsg,
          streamWarning: errMsg,
          updatedAt: now,
        };
        playbackUpdated = true;
      }
    }

    this.broadcastRoomState(room);
    if (playbackUpdated) {
      this.broadcastPlaybackUpdate(room);
    }
  }

  private async handleManagedFoliaTrackEnded(room: ActiveRoom, endedTrackId: string): Promise<void> {
    if (room.state.playback.playbackEngine !== 'folia') return;
    if (room.state.playback.currentTrack?.id !== endedTrackId) return;
    await this.playNext(room.state.roomCode);
  }

  /**
   * Shared controlled engine-switching pipeline (F4 / A12 / C06):
   * Used by manual mode switch, disabling Folia, config import, and restore.
   * Always stops and verifies the old output BEFORE committing the new engine.
   */
  private async stopManagedFoliaPlaybackAndVerify(
    room: ActiveRoom,
    baseUrl: string,
    token?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const managed = room.foliaMonitor.getManagedTrack();
    const shouldStopFolia = Boolean(
      (managed && !managed.detached) ||
        (room.state.playback.playbackEngine === 'folia' &&
          room.state.playback.externalPlaybackStarted &&
          room.state.playback.isPlaying &&
          room.state.playback.foliaConfirmationState !== 'detached'),
    );

    if (!shouldStopFolia) {
      return { ok: true };
    }

    // Check current snapshot first: if user manually switched Folia to an unrelated song, NEVER pause their foreign song (F4)
    const currentSnap = room.foliaMonitor.getSnapshot();
    if (managed && currentSnap?.current && !matchesFoliaSongRef(currentSnap.current, managed.songRef)) {
      return { ok: true };
    }

    // If current snapshot already confirms PAUSED or IDLE for our track, verify quickly or accept
    if (
      managed &&
      currentSnap &&
      (currentSnap.playerState === 'PAUSED' || currentSnap.playerState === 'IDLE') &&
      (!currentSnap.current || matchesFoliaSongRef(currentSnap.current, managed.songRef))
    ) {
      return { ok: true };
    }

    const pauseRes = await sendFoliaStageControl('pause', baseUrl, token, {
      capabilities: room.state.playback.foliaControlCapabilities,
    });

    if (pauseRes.ok) {
      return { ok: true };
    }

    // Pause failed (including network/timeout/5xx — C06!): MUST verify real status before releasing Folia takeover
    const verifyStatus = await getFoliaPlayerStatus(baseUrl, token);
    if (!verifyStatus.ok || !verifyStatus.snapshot) {
      return {
        ok: false,
        error:
          '暂停 Folia 失败且无法确认外部播放状态（网络中断或服务不可用），为避免双端同时出声已保持外部模式，请先确认 Folia 已停止后重试。',
      };
    }

    const snap = verifyStatus.snapshot;
    // Foreign song playing -> safe to release takeover without stopping it
    if (managed && snap.current && !matchesFoliaSongRef(snap.current, managed.songRef)) {
      return { ok: true };
    }
    if (snap.playerState === 'PAUSED' || snap.playerState === 'IDLE') {
      return { ok: true };
    }

    return {
      ok: false,
      error:
        '无法确认暂停 Folia 正在播放的曲目，为避免双端同时出声已取消切换，请先手动暂停 Folia 后重试。',
    };
  }

  private validateFoliaExclusiveSubmission(
    room: ActiveRoom,
    item: Pick<SearchResultItem, 'source' | 'title'>,
  ): { ok: boolean; message?: string } {
    if (item.source !== 'folia') return { ok: true };
    if (!room.state.foliaBridge.enabled) {
      return {
        ok: false,
        message: '未开启 Folia 舞台连接，无法提交 Folia 专属曲目；请先在「Folia 舞台」中连接并开启接管播放。',
      };
    }
    if (!room.state.foliaBridge.takeoverMode) {
      return {
        ok: false,
        message:
          '当前为本地播放模式（未开启 Folia 接管播放），暂不支持提交 Folia 专属曲目入队；请先在「Folia 舞台」开启「由 Folia 接管播放」。',
      };
    }
    return { ok: true };
  }

  async configureFoliaBridge(
    rawCode: string,
    cfg: {
      enabled?: boolean;
      baseUrl?: string;
      token?: string;
      clearToken?: boolean;
      takeoverMode?: boolean;
      autoConnectOnStartup?: boolean;
      autoReconnect?: boolean;
      allowDanmakuControl?: boolean;
      dismissUpgradeNotice?: boolean;
      /** Legacy alias ignored for dual output */
      syncPlaybackToFolia?: boolean;
    },
  ): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const prevEnabled = room.state.foliaBridge.enabled;
    const prevBaseUrl = room.state.foliaBridge.baseUrl;
    const prevToken = room.secrets.foliaToken;
    const prevTakeover = room.state.foliaBridge.takeoverMode;

    const nextBaseUrl = cfg.baseUrl !== undefined ? cfg.baseUrl : room.state.foliaBridge.baseUrl;
    const validated = validateFoliaBaseUrl(nextBaseUrl);
    if (!validated.ok || !validated.url) {
      throw new Error(validated.error || 'Folia Stage 地址无效');
    }

    const nextToken = cfg.clearToken
      ? undefined
      : typeof cfg.token === 'string' && cfg.token.trim()
        ? cfg.token.trim().slice(0, 512)
        : prevToken;

    const enabled = typeof cfg.enabled === 'boolean' ? cfg.enabled : room.state.foliaBridge.enabled;
    const requestedTakeover =
      typeof cfg.takeoverMode === 'boolean' ? cfg.takeoverMode : prevTakeover;
    const nextTakeover = enabled ? requestedTakeover : false;

    const autoConnectOnStartup =
      typeof cfg.autoConnectOnStartup === 'boolean'
        ? cfg.autoConnectOnStartup
        : room.state.foliaBridge.autoConnectOnStartup;
    const autoReconnect =
      typeof cfg.autoReconnect === 'boolean'
        ? cfg.autoReconnect
        : room.state.foliaBridge.autoReconnect;
    const allowDanmakuControl =
      typeof cfg.allowDanmakuControl === 'boolean'
        ? cfg.allowDanmakuControl
        : room.state.foliaBridge.allowDanmakuControl;

    // Single-output mode switch protection (F4 / C06):
    // Switching Folia -> Local: MUST pause & verify Vespertide-managed Folia track BEFORE mutating token/mode/engine!
    if (prevTakeover && !nextTakeover) {
      const stopCheck = await this.stopManagedFoliaPlaybackAndVerify(room, prevBaseUrl, prevToken);
      if (!stopCheck.ok) {
        room.state.playback = {
          ...room.state.playback,
          playbackEngine: 'folia',
          playbackError: stopCheck.error,
          streamWarning: stopCheck.error,
          updatedAt: Date.now(),
        };
        this.broadcastRoomState(room);
        throw new Error(stopCheck.error);
      }

      room.activationSeq += 1;
      room.foliaMonitor.clearManagedTrack();
      room.state.playback = {
        ...room.state.playback,
        isPlaying: false,
        playbackEngine: 'local',
        externalPlaybackStarted: undefined,
        foliaConfirmationState: undefined,
        resolvedStreamUrl: undefined,
        resolvedEmbedUrl: undefined,
        updatedAt: Date.now(),
      };
    }

    // Switching Local -> Folia Takeover: immediately stop/clear local audio output & invalidate in-flight local tasks
    if (!prevTakeover && nextTakeover) {
      room.activationSeq += 1;
      room.handledErrorTrackId = null;
      room.localFailoverAttemptsUsed = 0;
      room.state.playback = {
        ...room.state.playback,
        isPlaying: false,
        playbackEngine: 'folia',
        resolvedStreamUrl: undefined,
        resolvedEmbedUrl: undefined,
        externalPlaybackStarted: false,
        foliaConfirmationState: 'idle',
        streamWarning: undefined,
        playbackError: undefined,
        updatedAt: Date.now(),
      };
    }

    // Commit token & bridge preferences only after engine switch verification succeeded
    room.secrets.foliaToken = nextToken;
    room.state.foliaBridge = {
      ...room.state.foliaBridge,
      enabled,
      baseUrl: validated.url,
      hasToken: Boolean(room.secrets.foliaToken),
      syncPlaybackToFolia: false,
      takeoverMode: nextTakeover,
      autoConnectOnStartup,
      autoReconnect,
      allowDanmakuControl,
      upgradeNotice: cfg.dismissUpgradeNotice ? undefined : room.state.foliaBridge.upgradeNotice,
    };

    const connectionParamsChanged =
      prevEnabled !== enabled ||
      prevBaseUrl !== validated.url ||
      prevToken !== room.secrets.foliaToken;

    if (enabled) {
      // If only preferences changed (e.g. autoReconnect toggle online while WS is connected — C05),
      // apply immediately to the running monitor without tearing down a healthy socket!
      const onlyRuntimePrefChange =
        !connectionParamsChanged &&
        room.foliaMonitor.isActive() &&
        (room.foliaMonitor.isWsConnected() ||
          (cfg.autoReconnect !== undefined &&
            cfg.enabled === undefined &&
            cfg.baseUrl === undefined &&
            cfg.token === undefined &&
            !cfg.clearToken));

      if (onlyRuntimePrefChange) {
        room.foliaMonitor.setAutoReconnect(autoReconnect);
      } else {
        const check = await checkFoliaStageConnection(validated.url, room.secrets.foliaToken);
        room.state.foliaBridge = {
          ...room.state.foliaBridge,
          connected: check.connected,
          connectionState: check.connectionState,
          currentFoliaTitle: check.currentFoliaTitle,
          playerState: check.playerState,
          playbackContext: check.playbackContext,
          controlCapabilities: check.controlCapabilities,
          statusMessage: check.statusMessage,
          lastErrorCode: check.errorCode,
          lastCheckedAt: Date.now(),
        };
        if (connectionParamsChanged || !room.foliaMonitor.isWsConnected()) {
          room.foliaMonitor.configure({
            enabled: true,
            baseUrl: validated.url,
            token: room.secrets.foliaToken,
            initialCheck: check,
            autoReconnect,
          });
        } else {
          room.foliaMonitor.setAutoReconnect(autoReconnect);
        }
      }
    } else {
      room.foliaMonitor.configure({
        enabled: false,
        baseUrl: validated.url,
        autoReconnect: false,
      });
      room.state.foliaBridge = {
        ...room.state.foliaBridge,
        connected: false,
        connectionState: 'disabled',
        wsConnected: false,
        takeoverMode: false,
        currentFoliaTitle: undefined,
        currentPositionSec: undefined,
        currentDurationSec: undefined,
        playerState: undefined,
        playbackContext: undefined,
        controlCapabilities: undefined,
        lastErrorCode: undefined,
        statusMessage: 'Folia Stage 连接已关闭',
        lastCheckedAt: Date.now(),
      };
    }

    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  async autoDetectFoliaBridge(
    rawCode: string,
    customConnectionFilePath?: string,
  ): Promise<{
    ok: boolean;
    found: boolean;
    connected: boolean;
    connectionState: RoomState['foliaBridge']['connectionState'];
    baseUrl?: string;
    hasToken: boolean;
    message: string;
    state: RoomState;
  }> {
    const room = this.getOrCreateRoom(rawCode);
    const detected = await detectLocalFoliaConnection(customConnectionFilePath);

    // F5 / C04: Atomic commit ONLY when detection succeeded, verified===true, and auth passed!
    // If failed or only baseUrl was read with verified===false, preserve ALL existing valid config, token, monitor & takeoverMode!
    if (!detected.ok || !detected.verified || !detected.baseUrl) {
      return {
        ok: false,
        found: Boolean(detected.baseUrl),
        connected: room.state.foliaBridge.connected,
        connectionState: room.state.foliaBridge.connectionState,
        baseUrl: room.state.foliaBridge.baseUrl,
        hasToken: Boolean(room.secrets.foliaToken),
        message:
          detected.error ||
          detected.checkResult?.statusMessage ||
          '未检测到通过校验的本机 Folia Stage 配置，已保留原有设置。',
        state: room.state,
      };
    }

    // Verified candidate -> atomically apply strictly on Node.js backend (NEVER return raw token to frontend)
    const nextState = await this.configureFoliaBridge(rawCode, {
      enabled: true,
      baseUrl: detected.baseUrl,
      token: detected.token,
    });

    return {
      ok: nextState.foliaBridge.connected,
      found: true,
      connected: nextState.foliaBridge.connected,
      connectionState: nextState.foliaBridge.connectionState,
      baseUrl: nextState.foliaBridge.baseUrl,
      hasToken: nextState.foliaBridge.hasToken,
      message:
        nextState.foliaBridge.statusMessage ||
        detected.checkResult?.statusMessage ||
        '已自动检测并验证本机 Folia Stage 配置',
      state: nextState,
    };
  }

  async testFoliaBridge(
    rawCode: string,
    override?: { baseUrl?: string; token?: string },
  ): Promise<{
    result: FoliaConnectionCheckResult;
    isTemporary: boolean;
    state: RoomState;
  }> {
    const room = this.getOrCreateRoom(rawCode);
    const candidateBaseUrl =
      typeof override?.baseUrl === 'string' && override.baseUrl.trim()
        ? override.baseUrl.trim()
        : room.state.foliaBridge.baseUrl;
    const candidateToken =
      typeof override?.token === 'string' && override.token.trim()
        ? override.token.trim()
        : room.secrets.foliaToken;

    const validated = validateFoliaBaseUrl(candidateBaseUrl);
    if (!validated.ok || !validated.url) {
      const invalidResult: FoliaConnectionCheckResult = {
        connected: false,
        connectionState: 'unavailable',
        statusMessage: validated.error || 'Folia Stage 地址无效',
        errorKind: 'validation',
        errorCode: 'INVALID_BASE_URL',
      };
      return { result: invalidResult, isTemporary: true, state: room.state };
    }

    const isTemporary =
      validated.url !== room.state.foliaBridge.baseUrl ||
      (typeof override?.token === 'string' &&
        override.token.trim().length > 0 &&
        override.token.trim() !== (room.secrets.foliaToken || ''));

    const check = await checkFoliaStageConnection(validated.url, candidateToken);

    if (!isTemporary) {
      room.state.foliaBridge = {
        ...room.state.foliaBridge,
        connected: check.connected,
        connectionState: room.state.foliaBridge.enabled ? check.connectionState : 'disabled',
        currentFoliaTitle: check.currentFoliaTitle,
        playerState: check.playerState,
        playbackContext: check.playbackContext,
        controlCapabilities: check.controlCapabilities,
        statusMessage: check.statusMessage,
        lastErrorCode: check.errorCode,
        lastCheckedAt: Date.now(),
      };
      this.broadcastRoomState(room);
    }

    return { result: check, isTemporary, state: room.state };
  }

  async connectBilibiliLive(rawCode: string, bilibiliRoomId: string): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const status = await room.liveBridge.connect(
      bilibiliRoomId,
      room.secrets.bilibiliCookie,
      room.state.accounts.bilibili.uid,
    );
    room.state.liveBridge = status;
    this.schedulePersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  disconnectBilibiliLive(rawCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.liveBridge.disconnect();
    this.broadcastRoomState(room);
    return room.state;
  }

  private stableTrackIdentity(track: {
    source: string;
    sourceId: string;
    foliaSongRef?: string;
    foliaProvider?: string;
    extraId?: string;
  }): string {
    if (track.source === 'folia') {
      return `folia:${track.foliaSongRef || `${track.foliaProvider || track.extraId || ''}:${track.sourceId}`}`;
    }
    return `${track.source}:${track.sourceId}`;
  }

  private hasEligibleIdleCandidates(room: ActiveRoom): boolean {
    if (!room.state.rules.idleAutoPlay || room.state.idlePlaylist.length === 0) {
      return false;
    }
    return room.state.idlePlaylist.some(
      (t) => !room.idleCycleFailedKeys.has(this.stableTrackIdentity(t)),
    );
  }

  private async confirmFoliaPlaybackStart(
    room: ActiveRoom,
    gen: number,
    canonicalRef: string,
    playSentAtMs: number,
  ): Promise<
    | { outcome: 'cancelled' }
    | { outcome: 'confirmed_playing'; snapshot: FoliaPlayerSnapshot }
    | { outcome: 'confirmed_paused'; snapshot: FoliaPlayerSnapshot }
    | { outcome: 'foreign_track'; snapshot: FoliaPlayerSnapshot }
    | { outcome: 'unconfirmed_idle'; snapshot: FoliaPlayerSnapshot | null }
    | { outcome: 'auth_failed'; errorCode?: string; message?: string }
    | { outcome: 'status_failed'; status?: number; errorCode?: string; message?: string }
  > {
    let lastSnap: FoliaPlayerSnapshot | null = null;
    let lastErr: { status?: number; errorCode?: string; message?: string } | null = null;

    for (let attempt = 0; attempt < this.foliaConfirmMaxAttempts; attempt++) {
      if (room.activationSeq !== gen || !room.state.foliaBridge.takeoverMode) {
        return { outcome: 'cancelled' };
      }

      // Check if WS monitor already received a FRESH post-play authoritative event for this exact track
      const wsSnap = room.foliaMonitor.getSnapshot();
      if (
        wsSnap &&
        (wsSnap.updatedAt || 0) >= playSentAtMs &&
        wsSnap.current &&
        matchesFoliaSongRef(wsSnap.current, canonicalRef)
      ) {
        if (wsSnap.playerState === 'PLAYING') {
          return { outcome: 'confirmed_playing', snapshot: wsSnap };
        }
        if (wsSnap.playerState === 'PAUSED') {
          return { outcome: 'confirmed_paused', snapshot: wsSnap };
        }
      }

      const statusRes = await getFoliaPlayerStatus(
        room.state.foliaBridge.baseUrl,
        room.secrets.foliaToken,
      );
      if (room.activationSeq !== gen || !room.state.foliaBridge.takeoverMode) {
        return { outcome: 'cancelled' };
      }

      if (!statusRes.ok || !statusRes.snapshot) {
        if (statusRes.errorKind === 'auth' || statusRes.errorCode === 'UNAUTHORIZED' || statusRes.status === 401) {
          return {
            outcome: 'auth_failed',
            errorCode: statusRes.errorCode,
            message: statusRes.errorMessage,
          };
        }
        lastErr = {
          status: statusRes.status,
          errorCode: statusRes.errorCode,
          message: statusRes.errorMessage,
        };
      } else {
        const snap = statusRes.snapshot;
        lastSnap = snap;
        lastErr = null;
        if (snap.current && matchesFoliaSongRef(snap.current, canonicalRef)) {
          if (snap.playerState === 'PLAYING') {
            return { outcome: 'confirmed_playing', snapshot: snap };
          }
          if (snap.playerState === 'PAUSED') {
            return { outcome: 'confirmed_paused', snapshot: snap };
          }
        }
      }

      if (attempt < this.foliaConfirmMaxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, this.foliaConfirmIntervalMs));
      }
    }

    if (lastErr) {
      return {
        outcome: 'status_failed',
        status: lastErr.status,
        errorCode: lastErr.errorCode,
        message: lastErr.message,
      };
    }

    if (lastSnap?.current && !matchesFoliaSongRef(lastSnap.current, canonicalRef)) {
      return { outcome: 'foreign_track', snapshot: lastSnap };
    }

    return { outcome: 'unconfirmed_idle', snapshot: lastSnap };
  }

  private applyConfirmedFoliaSnapshot(
    room: ActiveRoom,
    track: MediaTrack,
    canonicalRef: string,
    snap: FoliaPlayerSnapshot,
    isPlaying: boolean,
  ): void {
    const now = Date.now();
    const durationSec =
      snap.durationMs > 0 ? Math.round(snap.durationMs / 1000) : track.durationSec || 0;
    if (durationSec > 0 && track.durationSec <= 0) {
      track.durationSec = durationSec;
    }
    const estNowPosMs = estimateFoliaPositionMs(snap, now);
    const positionSec = Math.max(0, Math.floor(estNowPosMs / 1000));
    const foliaState = isPlaying ? 'PLAYING' : 'PAUSED';

    room.state.foliaBridge = {
      ...room.state.foliaBridge,
      connected: true,
      connectionState: 'connected',
      lastErrorCode: undefined,
      currentFoliaTitle: `${track.title}${track.artist ? ` - ${track.artist}` : ''}`,
      currentPositionSec: positionSec,
      currentDurationSec: durationSec,
      playerState: foliaState,
      playbackContext: snap.playbackContext,
      controlCapabilities: snap.controlCapabilities,
      statusMessage: isPlaying
        ? `Folia 正在播放：${track.title}`
        : `Folia 已载入（已暂停）：${track.title}`,
      lastCheckedAt: now,
    };

    room.state.playback = {
      ...room.state.playback,
      currentTrack: track,
      isPlaying,
      positionSec,
      updatedAt: now,
      resolvedStreamUrl: undefined,
      resolvedMediaKind: 'audio',
      resolvedEmbedUrl: undefined,
      streamWarning: isPlaying ? undefined : 'Folia 已载入该曲目但当前处于暂停状态，点击播放即可继续。',
      playbackEngine: 'folia',
      externalPlaybackStarted: true,
      foliaConfirmationState: 'confirmed',
      playbackError: undefined,
      foliaPlayerState: foliaState,
      foliaPlaybackContext: snap.playbackContext,
      foliaSampledAtMs: now,
      foliaDurationSec: durationSec,
      foliaControlCapabilities: snap.controlCapabilities,
    };

    room.foliaMonitor.setManagedTrack({
      trackId: track.id,
      songRef: canonicalRef,
      title: track.title,
      durationSec,
      initialSnapshot: snap,
      confirmed: true,
    });
  }

  async enqueueTrack(
    rawCode: string,
    item: SearchResultItem,
    requester: {
      name: string;
      uid?: string;
      guardLevel?: GuardLevel;
      bypassRules?: boolean;
      pin?: boolean;
    },
  ): Promise<{ ok: boolean; message: string; track?: MediaTrack }> {
    const room = this.getOrCreateRoom(rawCode);
    const rules = room.state.rules;
    const isGuard = (requester.guardLevel || 0) > 0;

    if (item.source === 'kugou') {
      return { ok: false, message: '酷狗音源已下架，请改点其他平台曲目' };
    }
    if (item.source === 'unknown') {
      return { ok: false, message: '该曲目来源未知，请先重新匹配后再点播' };
    }

    // F4 / D03: Reject Folia-exclusive submissions BEFORE enqueueing when Folia takeover is NOT active
    // (applies to both host console and danmaku so exclusive tracks never stall local playback).
    const foliaCheck = this.validateFoliaExclusiveSubmission(room, item);
    if (!foliaCheck.ok) {
      return { ok: false, message: foliaCheck.message || '请先开启 Folia 接管播放' };
    }

    if (!requester.bypassRules) {
      // Queue capacity check
      if (room.state.queue.length >= rules.maxQueueSize) {
        return { ok: false, message: `待播队列已满（上限 ${rules.maxQueueSize} 首）` };
      }

      // Real enforcement of allowVideoRequests (strictly separated from preferVideoMode)
      if (!rules.allowVideoRequests && (item.source === 'bilibili_video' || item.mediaKind === 'video')) {
        return { ok: false, message: '主播已关闭观众点播 B站视频（BV/AV）权限' };
      }

      // Blacklist check
      const haystack = `${item.title} ${item.artist}`.toLowerCase();
      const matchedBad = rules.blacklistKeywords.find(
        (kw) => kw.trim() && haystack.includes(kw.trim().toLowerCase()),
      );
      if (matchedBad) {
        return { ok: false, message: `歌曲命中屏蔽词「${matchedBad}」，无法加入队列` };
      }

      // Duration check
      if (rules.maxDurationSec > 0 && item.durationSec > rules.maxDurationSec) {
        return {
          ok: false,
          message: `歌曲时长超出限制（上限 ${Math.round(rules.maxDurationSec / 60)} 分钟）`,
        };
      }

      // Duplicate check: allow requesting the currently playing song so it replays after finishing,
      // but still prevent duplicate entries already waiting in the queue.
      const itemTrackKey = this.stableTrackIdentity(item);
      const duplicateInQueue = room.state.queue.some(
        (t) => this.stableTrackIdentity(t) === itemTrackKey,
      );
      if (duplicateInQueue) {
        return { ok: false, message: `《${item.title}》已在待播队列中` };
      }

      // Per-user limit check
      const userKey = requester.uid || requester.name;
      const userLimit = isGuard && rules.guardPriority ? rules.guardMaxPerUser : rules.maxPerUser;
      const existingCount = room.state.queue.filter(
        (t) => (t.requesterUid || t.requesterName) === userKey,
      ).length;
      if (existingCount >= userLimit) {
        return { ok: false, message: `${requester.name} 待播歌曲已达上限（${userLimit} 首）` };
      }

      // Cooldown check (skip cooldown for guards if guardPriority)
      if (!isGuard || !rules.guardPriority) {
        const lastAt = room.userCooldowns.get(userKey) || 0;
        const elapsed = (Date.now() - lastAt) / 1000;
        if (elapsed < rules.userCooldownSec) {
          const wait = Math.ceil(rules.userCooldownSec - elapsed);
          return { ok: false, message: `点歌冷却中，请 ${wait} 秒后再试` };
        }
        room.userCooldowns.set(userKey, Date.now());
      }
    }

    const track: MediaTrack = {
      id: crypto.randomUUID(),
      sourceId: item.sourceId,
      extraId: item.extraId,
      foliaSongRef: item.foliaSongRef,
      foliaProvider: item.foliaProvider || (item.source === 'folia' ? item.extraId : undefined),
      bvid: item.bvid,
      cid: item.cid,
      source: item.source,
      mediaKind: item.mediaKind,
      title: item.title,
      artist: item.artist,
      album: item.album,
      coverUrl: item.coverUrl,
      durationSec: item.durationSec,
      requesterName: requester.name || '主播',
      requesterUid: requester.uid,
      guardLevel: requester.guardLevel || 0,
      pinned: Boolean(requester.pin || (isGuard && rules.guardPriority)),
      addedAt: Date.now(),
      directUrl: item.directUrl,
      embedUrl: item.embedUrl,
      versionTag: item.versionTag,
      alternateCandidates: item.alternateCandidates,
    };

    room.idleCycleFailedKeys.clear();

    if (track.pinned) {
      let insertIdx = 0;
      while (insertIdx < room.state.queue.length && room.state.queue[insertIdx].pinned) {
        insertIdx++;
      }
      room.state.queue.splice(insertIdx, 0, track);
    } else {
      room.state.queue.push(track);
    }

    this.schedulePersist();

    const current = room.state.playback.currentTrack;
    const isSameAsPlaying = Boolean(
      current &&
        !current.isIdleTrack &&
        this.stableTrackIdentity(current) === this.stableTrackIdentity(track),
    );

    if (!current || current.isIdleTrack) {
      await this.playNext(rawCode);
    } else {
      this.broadcastQueueUpdate(room);
    }

    return {
      ok: true,
      message: track.pinned
        ? isSameAsPlaying
          ? `已置顶加入队列：《${track.title}》（当前曲目播完后再次播放）`
          : `已置顶加入队列：《${track.title}》`
        : isSameAsPlaying
          ? `已加入点歌队列：《${track.title}》（当前曲目播完后再次播放）`
          : `已加入点歌队列：《${track.title}》`,
      track,
    };
  }

  private recordFailedTrack(
    room: ActiveRoom,
    track: MediaTrack,
    engine: 'local' | 'folia',
    reason: string,
    errorCode?: string,
  ): void {
    const rec: FailedTrackRecord = {
      id: `fail-${crypto.randomUUID()}`,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      source: track.source,
      sourceId: track.sourceId,
      requesterName: track.requesterName,
      engine,
      reason,
      errorCode,
      timestamp: Date.now(),
      track: { ...track },
    };
    room.state.failedTracks = [rec, ...room.state.failedTracks].slice(0, 30);
    this.pushDanmakuEvent(room, {
      id: `sys-${crypto.randomUUID()}`,
      type: 'system',
      username: engine === 'folia' ? 'Folia 舞台' : '播控引擎',
      content: `《${track.title}》播放失败：${reason}`,
      timestamp: Date.now(),
    });
  }

  async playNext(
    rawCode: string,
    options?: { skipBudget?: number; isAutoSkip?: boolean },
  ): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);

    if (
      !options?.isAutoSkip &&
      room.state.playback.currentTrack &&
      !room.state.playback.currentTrack.isIdleTrack
    ) {
      room.state.history = [room.state.playback.currentTrack, ...room.state.history].slice(0, 40);
    }

    // Manual "next" starts a fresh idle-cycle failure window if the user explicitly clicked Next
    if (!options?.isAutoSkip) {
      room.idleCycleFailedKeys.clear();
    }

    const eligibleIdleCount = room.state.rules.idleAutoPlay
      ? room.state.idlePlaylist.filter(
          (t) => !room.idleCycleFailedKeys.has(this.stableTrackIdentity(t)),
        ).length
      : 0;
    const totalAvailable = room.state.queue.length + eligibleIdleCount;
    const skipBudget =
      typeof options?.skipBudget === 'number'
        ? options.skipBudget
        : Math.max(0, totalAvailable - 1);

    let nextTrack = room.state.queue.shift() || null;

    if (!nextTrack && room.state.rules.idleAutoPlay && room.state.idlePlaylist.length > 0) {
      const len = room.state.idlePlaylist.length;
      for (let i = 0; i < len; i++) {
        const candidate = room.state.idlePlaylist.shift()!;
        room.state.idlePlaylist.push(candidate);
        if (!room.idleCycleFailedKeys.has(this.stableTrackIdentity(candidate))) {
          nextTrack = {
            ...candidate,
            id: `idle-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            isIdleTrack: true,
          };
          break;
        }
      }
    }

    if (!nextTrack) {
      // F4 / D02: When queue is empty and stopping playback in Folia takeover mode,
      // pause & verify managed Folia audio instead of merely clearing memory!
      if (room.state.foliaBridge.takeoverMode && room.state.foliaBridge.enabled) {
        const stopCheck = await this.stopManagedFoliaPlaybackAndVerify(
          room,
          room.state.foliaBridge.baseUrl,
          room.secrets.foliaToken,
        );
        if (!stopCheck.ok) {
          room.state.playback = {
            ...room.state.playback,
            playbackEngine: 'folia',
            playbackError: stopCheck.error,
            streamWarning: stopCheck.error,
            updatedAt: Date.now(),
          };
          this.broadcastRoomState(room);
          return room.state;
        }
      }

      const idleExhausted =
        options?.isAutoSkip &&
        room.state.rules.idleAutoPlay &&
        room.state.idlePlaylist.length > 0 &&
        !this.hasEligibleIdleCandidates(room);
      const exhaustedNotice = idleExhausted
        ? '空闲歌单本轮曲目均播放失败，已停止自动轮播；请检查音源/网络后手动重试或点播新曲目。'
        : undefined;

      room.activationSeq += 1;
      room.handledErrorTrackId = null;
      room.triedFailoverKeys.clear();
      room.localFailoverAttemptsUsed = 0;
      room.foliaMonitor.clearManagedTrack();
      room.state.playback = {
        ...room.state.playback,
        currentTrack: null,
        isPlaying: false,
        positionSec: 0,
        updatedAt: Date.now(),
        resolvedStreamUrl: undefined,
        resolvedEmbedUrl: undefined,
        streamWarning: exhaustedNotice,
        playbackEngine: room.state.foliaBridge.takeoverMode ? 'folia' : 'local',
        externalPlaybackStarted: undefined,
        foliaConfirmationState: room.state.foliaBridge.takeoverMode ? 'idle' : undefined,
        playbackError: exhaustedNotice,
        foliaPlayerState: undefined,
        foliaPlaybackContext: undefined,
        foliaSampledAtMs: undefined,
        foliaDurationSec: undefined,
        foliaControlCapabilities: undefined,
      };
      this.schedulePersist();
      this.broadcastRoomState(room);
      return room.state;
    }

    await this.activateTrack(room, nextTrack, skipBudget);
    return room.state;
  }

  async playTrackNow(rawCode: string, trackId: string): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const idx = room.state.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return room.state;
    const candidate = room.state.queue[idx];
    const foliaCheck = this.validateFoliaExclusiveSubmission(room, candidate);
    if (!foliaCheck.ok) {
      room.state.playback = {
        ...room.state.playback,
        streamWarning: foliaCheck.message,
        playbackError: foliaCheck.message,
        updatedAt: Date.now(),
      };
      this.broadcastRoomState(room);
      return room.state;
    }
    const [picked] = room.state.queue.splice(idx, 1);
    room.idleCycleFailedKeys.clear();
    if (room.state.playback.currentTrack && !room.state.playback.currentTrack.isIdleTrack) {
      room.state.history = [room.state.playback.currentTrack, ...room.state.history].slice(0, 40);
    }
    const skipBudget =
      room.state.queue.length +
      (room.state.rules.idleAutoPlay ? room.state.idlePlaylist.length : 0);
    await this.activateTrack(room, picked, skipBudget);
    return room.state;
  }

  async retryCurrentTrack(rawCode: string): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const current = room.state.playback.currentTrack;
    if (!current) return room.state;
    room.idleCycleFailedKeys.clear();
    await this.activateTrack(room, current, 0);
    return room.state;
  }

  async retryFailedTrack(rawCode: string, recordId: string): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const idx = room.state.failedTracks.findIndex((r) => r.id === recordId);
    if (idx === -1) return room.state;
    const candidate = room.state.failedTracks[idx];
    const foliaCheck = this.validateFoliaExclusiveSubmission(room, candidate.track);
    if (!foliaCheck.ok) {
      room.state.playback = {
        ...room.state.playback,
        streamWarning: foliaCheck.message,
        playbackError: foliaCheck.message,
        updatedAt: Date.now(),
      };
      this.broadcastRoomState(room);
      return room.state;
    }
    const [rec] = room.state.failedTracks.splice(idx, 1);
    room.idleCycleFailedKeys.clear();
    const retryTrack: MediaTrack = {
      ...rec.track,
      id: crypto.randomUUID(),
      addedAt: Date.now(),
    };
    await this.activateTrack(room, retryTrack, 0);
    return room.state;
  }

  clearFailedTracks(rawCode: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.state.failedTracks = [];
    this.broadcastRoomState(room);
    return room.state;
  }

  rematchTrack(
    rawCode: string,
    listType: 'queue' | 'idle',
    trackId: string,
    replacement: SearchResultItem,
  ): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    const list = listType === 'idle' ? room.state.idlePlaylist : room.state.queue;
    const idx = list.findIndex((t) => t.id === trackId);
    if (idx === -1) {
      throw new Error('未找到需要重新匹配的曲目');
    }
    if (replacement.source === 'kugou' || replacement.source === 'unknown') {
      throw new Error('所选音源不可用，请选择网易云、QQ音乐、B站或 Folia 曲目');
    }
    const existing = list[idx];
    // L4: When rematching a retired Kugou track, NEVER fall back to its old external Kugou coverUrl
    const nextCoverUrl =
      existing.source === 'kugou' || existing.retiredSource
        ? replacement.coverUrl || ''
        : replacement.coverUrl || existing.coverUrl;
    list[idx] = {
      ...existing,
      sourceId: replacement.sourceId,
      extraId: replacement.extraId,
      foliaSongRef: replacement.foliaSongRef,
      foliaProvider:
        replacement.foliaProvider || (replacement.source === 'folia' ? replacement.extraId : undefined),
      bvid: replacement.bvid,
      cid: replacement.cid,
      source: replacement.source,
      mediaKind: replacement.mediaKind,
      title: replacement.title,
      artist: replacement.artist,
      album: replacement.album,
      coverUrl: nextCoverUrl,
      durationSec: replacement.durationSec || existing.durationSec,
      directUrl: replacement.directUrl,
      embedUrl: replacement.embedUrl,
      versionTag: replacement.versionTag,
      alternateCandidates: replacement.alternateCandidates,
      retiredSource: false,
      unknownSource: false,
      originalSource: undefined,
      matchedFoliaSongRef: undefined,
      matchedFoliaProvider: undefined,
      matchedFoliaTitle: undefined,
    };
    if (listType === 'idle') {
      room.idleCustomized = true;
      room.idleCycleFailedKeys.clear();
    }
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  private async activateTrack(
    room: ActiveRoom,
    track: MediaTrack,
    skipBudget = 0,
  ): Promise<void> {
    const gen = ++room.activationSeq;
    room.handledErrorTrackId = null;
    room.triedFailoverKeys = new Set();
    room.localFailoverAttemptsUsed = 0;
    room.foliaMonitor.clearManagedTrack();

    // =====================================================
    // MODE 1: Folia Takeover Mode (Strict Single-Output)
    // =====================================================
    if (room.state.foliaBridge.takeoverMode) {
      // NEVER resolve local audio/video or Bilibili fallback while Folia is taking over!
      if (!room.state.foliaBridge.enabled) {
        const errMsg = 'Folia 舞台连接未开启，已保留当前曲目与队列，请在「Folia 舞台」中开启连接。';
        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: false,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          playbackEngine: 'folia',
          externalPlaybackStarted: false,
          foliaConfirmationState: 'unconfirmed',
          playbackError: errMsg,
          streamWarning: errMsg,
          foliaPlayerState: 'IDLE',
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // F5 / D02: If autoConnectOnStartup was disabled, lazily attach the monitor on first active play
      if (!room.foliaMonitor.isActive()) {
        room.foliaMonitor.configure({
          enabled: true,
          baseUrl: room.state.foliaBridge.baseUrl,
          token: room.secrets.foliaToken,
          autoReconnect: room.state.foliaBridge.autoReconnect,
        });
      }

      // Immediately surface currentTrack in awaiting state (NOT isPlaying=true yet!)
      const playSentAtMs = Date.now();
      room.state.playback = {
        ...room.state.playback,
        currentTrack: track,
        isPlaying: false,
        positionSec: 0,
        updatedAt: playSentAtMs,
        resolvedStreamUrl: undefined,
        resolvedMediaKind: 'audio',
        resolvedEmbedUrl: undefined,
        streamWarning: '正在向 Folia 提交点播请求，等待 Folia 确认…',
        playbackEngine: 'folia',
        externalPlaybackStarted: false,
        foliaConfirmationState: 'awaiting',
        playbackError: undefined,
        foliaPlayerState: room.state.playback.foliaPlayerState,
      };
      this.broadcastRoomState(room);

      const baseUrlAtCall = room.state.foliaBridge.baseUrl;
      const tokenAtCall = room.secrets.foliaToken;
      const pushed = await triggerFoliaStagePlay(track, baseUrlAtCall, tokenAtCall, {
        shouldContinue: () => room.activationSeq === gen && room.state.foliaBridge.takeoverMode,
        serializePlay: (fn) => runSerializedForFoliaInstance(baseUrlAtCall, fn),
      });

      if (pushed.cancelled || room.activationSeq !== gen || !room.state.foliaBridge.takeoverMode) {
        return;
      }

      if (pushed.ok) {
        room.consecutiveFoliaProtocolErrors = 0;
        room.lastFoliaProtocolErrorCode = null;

        const canonicalRef =
          pushed.songRef ||
          (() => {
            try {
              return buildFoliaSongRef(track);
            } catch {
              return track.sourceId;
            }
          })();

        // Preserve original source/title/requester; store matched Folia metadata separately
        if (track.source === 'folia') {
          track.foliaSongRef = canonicalRef;
          if (pushed.provider) track.foliaProvider = pushed.provider;
        } else {
          track.matchedFoliaSongRef = canonicalRef;
          track.matchedFoliaProvider = pushed.provider;
          track.matchedFoliaTitle = pushed.matchedTitle;
        }

        // F2 / B03-B06 / B11: HTTP 2xx + ok=true ONLY means request accepted.
        // Confirm authoritative playerState + matching current track before marking isPlaying=true!
        const confirm = await this.confirmFoliaPlaybackStart(room, gen, canonicalRef, playSentAtMs);
        if (confirm.outcome === 'cancelled') return;

        if (confirm.outcome === 'confirmed_playing') {
          this.applyConfirmedFoliaSnapshot(room, track, canonicalRef, confirm.snapshot, true);
          this.schedulePersist();
          this.broadcastRoomState(room);
          return;
        }

        if (confirm.outcome === 'confirmed_paused') {
          this.applyConfirmedFoliaSnapshot(room, track, canonicalRef, confirm.snapshot, false);
          this.schedulePersist();
          this.broadcastRoomState(room);
          return;
        }

        // Unconfirmed outcomes (B04 IDLE, B05 status 503/failed, B06 foreign track, auth_failed):
        // Keep currentTrack + entire queue intact, NEVER mark isPlaying=true, NEVER control foreign song!
        room.foliaMonitor.clearManagedTrack();
        let unconfirmedMsg: string;
        if (confirm.outcome === 'auth_failed') {
          room.state.foliaBridge.connected = false;
          room.state.foliaBridge.connectionState = 'auth_failed';
          room.state.foliaBridge.lastErrorCode = confirm.errorCode || 'UNAUTHORIZED';
          unconfirmedMsg =
            confirm.message ||
            'Folia 鉴权失败，无法确认播放状态；已保留当前曲目与队列，请重新校验 Token。';
          room.state.foliaBridge.statusMessage = unconfirmedMsg;
        } else if (confirm.outcome === 'foreign_track') {
          const foreignTitle = confirm.snapshot.current?.title || '其他曲目';
          unconfirmedMsg = `Folia 当前正在播放其他曲目《${foreignTitle}》，未确认为目标曲目《${track.title}》；已保留当前队列，且不会控制该外部曲目。`;
          room.state.foliaBridge.statusMessage = unconfirmedMsg;
        } else if (confirm.outcome === 'status_failed') {
          const codeLabel = confirm.errorCode || (confirm.status ? `HTTP ${confirm.status}` : '状态查询异常');
          unconfirmedMsg = `Folia 已接收请求，但状态查询失败（${codeLabel}），播放尚未确认；已保留当前曲目与队列，可稍后重试。`;
          room.state.foliaBridge.lastErrorCode = confirm.errorCode;
          room.state.foliaBridge.statusMessage = unconfirmedMsg;
        } else {
          unconfirmedMsg = `Folia 已接收点播请求，但播放器仍处于空闲（IDLE），未确认《${track.title}》开始播放；已保留当前曲目与队列，可点击重试。`;
          room.state.foliaBridge.playerState = 'IDLE';
          room.state.foliaBridge.statusMessage = unconfirmedMsg;
        }

        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: false,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          streamWarning: unconfirmedMsg,
          playbackEngine: 'folia',
          externalPlaybackStarted: false,
          foliaConfirmationState: 'unconfirmed',
          playbackError: unconfirmedMsg,
          foliaPlayerState:
            confirm.outcome === 'unconfirmed_idle' ? 'IDLE' : room.state.playback.foliaPlayerState,
          foliaSampledAtMs: undefined,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // Folia playback failed — strictly separate Failure Categories (F1 / B07-B10)
      const category = pushed.failureCategory || classifyFoliaFailure(pushed);

      // 1. Auth Failure (B07)
      if (category === 'auth_failed') {
        room.state.foliaBridge.connected = false;
        room.state.foliaBridge.connectionState = 'auth_failed';
        room.state.foliaBridge.lastErrorCode = pushed.errorCode || 'UNAUTHORIZED';
        room.state.foliaBridge.statusMessage = pushed.message;
        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: false,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          streamWarning: pushed.message,
          playbackEngine: 'folia',
          externalPlaybackStarted: false,
          foliaConfirmationState: 'unconfirmed',
          playbackError: pushed.message,
          foliaPlayerState: 'IDLE',
          foliaSampledAtMs: undefined,
          foliaDurationSec: track.durationSec || 0,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // 2. Timeout / 504 (B09): First reconcile real Folia status before concluding failure!
      if (
        pushed.errorKind === 'timeout' ||
        pushed.status === 504 ||
        pushed.errorCode === 'STAGE_PLAY_TIMEOUT'
      ) {
        const reconcileRes = await getFoliaPlayerStatus(baseUrlAtCall, tokenAtCall);
        if (room.activationSeq !== gen || !room.state.foliaBridge.takeoverMode) return;

        if (
          reconcileRes.ok &&
          reconcileRes.snapshot?.current &&
          pushed.songRef &&
          matchesFoliaSongRef(reconcileRes.snapshot.current, pushed.songRef) &&
          (reconcileRes.snapshot.playerState === 'PLAYING' ||
            reconcileRes.snapshot.playerState === 'PAUSED')
        ) {
          this.applyConfirmedFoliaSnapshot(
            room,
            track,
            pushed.songRef,
            reconcileRes.snapshot,
            reconcileRes.snapshot.playerState === 'PLAYING',
          );
          this.schedulePersist();
          this.broadcastRoomState(room);
          return;
        }

        const timeoutMsg =
          pushed.message ||
          'Folia 播放请求超时，已核查真实播放器状态且未确认开始；已保留当前曲目与队列，未自动重发。';
        room.state.foliaBridge.lastErrorCode = pushed.errorCode || 'STAGE_PLAY_TIMEOUT';
        room.state.foliaBridge.statusMessage = timeoutMsg;
        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: false,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          streamWarning: timeoutMsg,
          playbackEngine: 'folia',
          externalPlaybackStarted: false,
          foliaConfirmationState: 'unconfirmed',
          playbackError: timeoutMsg,
          foliaPlayerState: reconcileRes.snapshot?.playerState || 'IDLE',
          foliaSampledAtMs: undefined,
          foliaDurationSec: track.durationSec || 0,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // 3. Service Unavailable / 503 / 429 / 5xx / Network / Parse / Unknown (B08)
      // Preserve currentTrack AND entire queue; NEVER skip; NEVER record single-track failure; NEVER fallback to local!
      if (category === 'service_unavailable' || category === 'unknown') {
        if (pushed.errorKind === 'network' || pushed.errorCode === 'STAGE_API_NOT_READY') {
          room.state.foliaBridge.connected = false;
          room.state.foliaBridge.connectionState = 'unavailable';
        }
        room.state.foliaBridge.lastErrorCode = pushed.errorCode;
        room.state.foliaBridge.statusMessage = pushed.message;
        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: false,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          streamWarning: pushed.message,
          playbackEngine: 'folia',
          externalPlaybackStarted: false,
          foliaConfirmationState: 'unconfirmed',
          playbackError: pushed.message,
          foliaPlayerState: 'IDLE',
          foliaSampledAtMs: undefined,
          foliaDurationSec: track.durationSec || 0,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // 4. Protocol Error (unrecognized 4xx / repeated protocol error — F1):
      // Do NOT treat arbitrary 400 errors as bad songs or drain the queue!
      if (category === 'protocol_error') {
        const code = pushed.errorCode || `HTTP_${pushed.status || 400}`;
        if (room.lastFoliaProtocolErrorCode === code) {
          room.consecutiveFoliaProtocolErrors += 1;
        } else {
          room.lastFoliaProtocolErrorCode = code;
          room.consecutiveFoliaProtocolErrors = 1;
        }
        const protoMsg =
          room.consecutiveFoliaProtocolErrors >= 2
            ? `连续收到 Folia 协议错误（${code}），已暂停在当前曲目并保留队列，请检查 Folia 版本与接口兼容性。`
            : `${pushed.message}（已保留当前曲目与队列，请检查连接或兼容性后重试）`;
        room.state.foliaBridge.lastErrorCode = code;
        room.state.foliaBridge.statusMessage = protoMsg;
        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: false,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          streamWarning: protoMsg,
          playbackEngine: 'folia',
          externalPlaybackStarted: false,
          foliaConfirmationState: 'unconfirmed',
          playbackError: protoMsg,
          foliaPlayerState: 'IDLE',
          foliaSampledAtMs: undefined,
          foliaDurationSec: track.durationSec || 0,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // 5. Explicit Single-Track Failure (B10: INVALID_STAGE_PLAYER_PLAY_SONG_ID / FOLIA_NO_MATCH / FOLIA_UNSUPPORTED_SOURCE / RETIRED_SOURCE):
      // Record ONE failure, NEVER fallback to local, auto-skip once if budget & candidates remain.
      room.consecutiveFoliaProtocolErrors = 0;
      room.lastFoliaProtocolErrorCode = null;
      if (track.isIdleTrack) {
        room.idleCycleFailedKeys.add(this.stableTrackIdentity(track));
      }
      this.recordFailedTrack(room, track, 'folia', pushed.message, pushed.errorCode);
      room.state.foliaBridge.lastErrorCode = pushed.errorCode;
      room.state.foliaBridge.statusMessage = `《${track.title}》无法在 Folia 播放：${pushed.message}`;

      const hasMoreCandidates =
        room.state.queue.length > 0 || this.hasEligibleIdleCandidates(room);

      if (skipBudget > 0 && hasMoreCandidates) {
        await this.playNext(room.state.roomCode, {
          skipBudget: skipBudget - 1,
          isAutoSkip: true,
        });
        return;
      }

      const stopMsg = `${pushed.message}（无可继续自动跳过的曲目，已停止，可在失败记录中手动重试）`;
      room.state.playback = {
        ...room.state.playback,
        currentTrack: track,
        isPlaying: false,
        positionSec: 0,
        updatedAt: Date.now(),
        resolvedStreamUrl: undefined,
        resolvedMediaKind: 'audio',
        resolvedEmbedUrl: undefined,
        streamWarning: stopMsg,
        playbackEngine: 'folia',
        externalPlaybackStarted: false,
        foliaConfirmationState: 'unconfirmed',
        playbackError: stopMsg,
        foliaPlayerState: 'IDLE',
        foliaSampledAtMs: undefined,
        foliaDurationSec: track.durationSec || 0,
      };
      this.schedulePersist();
      this.broadcastRoomState(room);
      return;
    }

    // =====================================================
    // MODE 2: Local Playback Mode (Strict Single-Output)
    // =====================================================
    if (track.source === 'folia') {
      const msg =
        '该曲目为 Folia 专属曲目，当前处于「本地播放模式」，请前往「Folia 舞台」开启「由 Folia 接管播放」后再试。';
      this.recordFailedTrack(room, track, 'local', msg, 'FOLIA_TAKEOVER_REQUIRED');
      room.state.playback = {
        ...room.state.playback,
        currentTrack: track,
        isPlaying: false,
        positionSec: 0,
        updatedAt: Date.now(),
        resolvedStreamUrl: undefined,
        resolvedMediaKind: 'audio',
        resolvedEmbedUrl: undefined,
        playbackEngine: 'local',
        externalPlaybackStarted: undefined,
        foliaConfirmationState: undefined,
        playbackError: msg,
        streamWarning: msg,
      };
      this.schedulePersist();
      this.broadcastRoomState(room);
      return;
    }

    if (track.source === 'kugou' || track.source === 'unknown') {
      if (track.source === 'kugou') track.retiredSource = true;
      if (track.source === 'unknown') track.unknownSource = true;
      const msg = track.source === 'kugou' ? '音源已下架，可重新匹配' : '未知音源曲目，请先重新匹配后再播放';
      if (track.isIdleTrack) {
        room.idleCycleFailedKeys.add(this.stableTrackIdentity(track));
      }
      this.recordFailedTrack(
        room,
        track,
        'local',
        msg,
        track.source === 'kugou' ? 'RETIRED_SOURCE' : 'UNKNOWN_SOURCE',
      );
      const hasMoreCandidates =
        room.state.queue.length > 0 || this.hasEligibleIdleCandidates(room);
      if (room.state.rules.localPlaybackPolicy.skipWhenAllFailed && skipBudget > 0 && hasMoreCandidates) {
        await this.playNext(room.state.roomCode, {
          skipBudget: skipBudget - 1,
          isAutoSkip: true,
        });
        return;
      }
      room.state.playback = {
        ...room.state.playback,
        currentTrack: track,
        isPlaying: false,
        positionSec: 0,
        updatedAt: Date.now(),
        resolvedStreamUrl: undefined,
        resolvedMediaKind: 'audio',
        resolvedEmbedUrl: undefined,
        playbackEngine: 'local',
        externalPlaybackStarted: undefined,
        foliaConfirmationState: undefined,
        playbackError: msg,
        streamWarning: msg,
      };
      this.schedulePersist();
      this.broadcastRoomState(room);
      return;
    }

    const authCtx = this.getProviderAuthContext(room.state.roomCode);
    const rules = room.state.rules;
    const resolved = await resolveLocalTrackWithPolicy(track, authCtx, {
      preferVideoMode: room.state.playback.preferVideoMode,
      bilibiliMode: rules.bilibiliSourceMode,
      enabledLocalSources: rules.enabledLocalSources,
      sourcePriority: rules.sourcePriority,
      policy: rules.localPlaybackPolicy,
      excludeKeys: room.triedFailoverKeys,
    });

    if (room.activationSeq !== gen || room.state.foliaBridge.takeoverMode) return;

    if (Array.isArray(resolved.triedKeys)) {
      for (const k of resolved.triedKeys) {
        room.triedFailoverKeys.add(k);
      }
    }
    if (typeof resolved.failoverAttemptsUsed === 'number' && resolved.failoverAttemptsUsed > 0) {
      room.localFailoverAttemptsUsed += resolved.failoverAttemptsUsed;
    } else if (resolved.failoverSource && resolved.failoverSourceId) {
      room.localFailoverAttemptsUsed += 1;
    }
    if (resolved.failoverSource && resolved.failoverSourceId) {
      room.triedFailoverKeys.add(`${resolved.failoverSource}:${resolved.failoverSourceId}`);
    }
    if (resolved.fallbackBvid) {
      track.isVipFallback = true;
      track.bvid = resolved.fallbackBvid;
      track.fallbackNote = resolved.failoverNote || `自动换源至 B站 ${resolved.fallbackBvid}`;
    } else if (resolved.failoverNote) {
      track.fallbackNote = resolved.failoverNote;
    }

    if (resolved.streamUrl || resolved.embedUrl) {
      room.state.playback = {
        ...room.state.playback,
        currentTrack: track,
        isPlaying: true,
        positionSec: 0,
        updatedAt: Date.now(),
        resolvedStreamUrl: resolved.streamUrl,
        resolvedMediaKind: resolved.mediaKind,
        resolvedEmbedUrl: resolved.embedUrl,
        streamWarning: resolved.warning,
        playbackEngine: 'local',
        externalPlaybackStarted: undefined,
        foliaConfirmationState: undefined,
        playbackError: undefined,
        foliaPlayerState: undefined,
        foliaPlaybackContext: undefined,
        foliaSampledAtMs: undefined,
        foliaDurationSec: undefined,
        foliaControlCapabilities: undefined,
      };
      this.schedulePersist();
      this.broadcastRoomState(room);
      return;
    }

    // All local candidates failed
    if (track.isIdleTrack) {
      room.idleCycleFailedKeys.add(this.stableTrackIdentity(track));
    }
    const failReason = resolved.playbackError || resolved.warning || '当前曲目及备用音源均不可播放';
    this.recordFailedTrack(room, track, 'local', failReason);

    const hasMoreCandidates =
      room.state.queue.length > 0 || this.hasEligibleIdleCandidates(room);

    if (rules.localPlaybackPolicy.skipWhenAllFailed && skipBudget > 0 && hasMoreCandidates) {
      await this.playNext(room.state.roomCode, {
        skipBudget: skipBudget - 1,
        isAutoSkip: true,
      });
      return;
    }

    room.state.playback = {
      ...room.state.playback,
      currentTrack: track,
      isPlaying: false,
      positionSec: 0,
      updatedAt: Date.now(),
      resolvedStreamUrl: undefined,
      resolvedMediaKind: track.mediaKind,
      resolvedEmbedUrl: undefined,
      streamWarning: failReason,
      playbackEngine: 'local',
      externalPlaybackStarted: undefined,
      foliaConfirmationState: undefined,
      playbackError: failReason,
      foliaPlayerState: undefined,
      foliaPlaybackContext: undefined,
      foliaSampledAtMs: undefined,
      foliaDurationSec: undefined,
      foliaControlCapabilities: undefined,
    };
    this.schedulePersist();
    this.broadcastRoomState(room);
  }

  /**
   * Unified single-shot handler for local HTMLAudio/HTMLVideo runtime playback errors.
   * Guarded by handledErrorTrackId, activationSeq, unified localFailoverAttemptsUsed (L3/D04),
   * and idleCycleFailedKeys (L3/B12) so repeated browser errors NEVER exceed maxFailoverAttempts
   * or cause infinite reload loops on failing idle tracks.
   */
  async reportLocalPlaybackError(
    rawCode: string,
    trackId: string,
    detail?: string,
  ): Promise<{ ok: boolean; recovered: boolean; skipped: boolean; state: RoomState }> {
    const room = this.getOrCreateRoom(rawCode);
    const current = room.state.playback.currentTrack;

    if (
      room.state.foliaBridge.takeoverMode ||
      room.state.playback.playbackEngine === 'folia' ||
      !current ||
      current.id !== trackId
    ) {
      return { ok: false, recovered: false, skipped: false, state: room.state };
    }

    if (room.handledErrorTrackId === trackId) {
      return { ok: true, recovered: false, skipped: false, state: room.state };
    }
    room.handledErrorTrackId = trackId;
    const gen = room.activationSeq;

    const rules = room.state.rules;
    const maxAttempts = Math.max(0, rules.localPlaybackPolicy.maxFailoverAttempts);
    const remainingBudget = Math.max(0, maxAttempts - room.localFailoverAttemptsUsed);

    if (rules.localPlaybackPolicy.enableFailover && remainingBudget > 0) {
      const authCtx = this.getProviderAuthContext(room.state.roomCode);
      const failover = await resolveLocalTrackWithPolicy(current, authCtx, {
        preferVideoMode: room.state.playback.preferVideoMode,
        bilibiliMode: rules.bilibiliSourceMode,
        enabledLocalSources: rules.enabledLocalSources,
        sourcePriority: rules.sourcePriority,
        policy: {
          ...rules.localPlaybackPolicy,
          maxFailoverAttempts: remainingBudget,
        },
        excludeKeys: room.triedFailoverKeys,
        skipPrimary: true,
      });

      if (room.activationSeq !== gen || room.state.foliaBridge.takeoverMode) {
        return { ok: false, recovered: false, skipped: false, state: room.state };
      }

      if (Array.isArray(failover.triedKeys)) {
        for (const k of failover.triedKeys) {
          room.triedFailoverKeys.add(k);
        }
      }
      const usedNow =
        typeof failover.failoverAttemptsUsed === 'number' && failover.failoverAttemptsUsed > 0
          ? failover.failoverAttemptsUsed
          : 1;
      room.localFailoverAttemptsUsed += usedNow;

      if (failover.streamUrl || failover.embedUrl) {
        if (failover.failoverSource && failover.failoverSourceId) {
          room.triedFailoverKeys.add(`${failover.failoverSource}:${failover.failoverSourceId}`);
        }
        if (failover.fallbackBvid) {
          current.isVipFallback = true;
          current.bvid = failover.fallbackBvid;
        }
        if (failover.failoverNote) {
          current.fallbackNote = failover.failoverNote;
        }
        // Allow error handler for the new failover stream ONLY while total attempts remain within budget
        room.handledErrorTrackId = null;
        room.state.playback = {
          ...room.state.playback,
          currentTrack: current,
          isPlaying: true,
          positionSec: 0,
          updatedAt: Date.now(),
          resolvedStreamUrl: failover.streamUrl,
          resolvedMediaKind: failover.mediaKind,
          resolvedEmbedUrl: failover.embedUrl,
          streamWarning: failover.warning || '原播放流加载异常，已自动换源播放',
          playbackError: undefined,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return { ok: true, recovered: true, skipped: false, state: room.state };
      }
    }

    // Track failed completely — mark stable identity failed for current idle cycle (B12)
    if (current.isIdleTrack) {
      room.idleCycleFailedKeys.add(this.stableTrackIdentity(current));
    }

    const reason = detail || '浏览器音频/视频流加载失败，且无可用备用音源';
    this.recordFailedTrack(room, current, 'local', reason);

    const hasMoreCandidates =
      room.state.queue.length > 0 || this.hasEligibleIdleCandidates(room);
    if (rules.localPlaybackPolicy.skipWhenAllFailed && hasMoreCandidates) {
      const nextState = await this.playNext(room.state.roomCode, { isAutoSkip: true });
      return { ok: true, recovered: false, skipped: true, state: nextState };
    }

    const stopReason = current.isIdleTrack
      ? `${reason}（空闲歌单本轮已无可播曲目，已停止自动重试，请检查后手动重试）`
      : reason;
    room.state.playback = {
      ...room.state.playback,
      isPlaying: false,
      resolvedStreamUrl: undefined,
      resolvedEmbedUrl: undefined,
      playbackError: stopReason,
      streamWarning: stopReason,
      updatedAt: Date.now(),
    };
    this.schedulePersist();
    this.broadcastRoomState(room);
    return { ok: true, recovered: false, skipped: false, state: room.state };
  }

  async updatePlayback(
    rawCode: string,
    patch: Partial<{
      isPlaying: boolean;
      positionSec: number;
      volume: number;
      muted: boolean;
      preferVideoMode: boolean;
    }>,
    options: { fromUser?: boolean; isProgressHeartbeat?: boolean } = {},
  ): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const fromUser = options.fromUser !== false;
    const isProgressHeartbeat = Boolean(options.isProgressHeartbeat);

    const isFoliaEngine =
      room.state.foliaBridge.takeoverMode || room.state.playback.playbackEngine === 'folia';
    const currentTrack = room.state.playback.currentTrack;

    // Ignore local progress heartbeats while Folia is driving playback
    if (isProgressHeartbeat && isFoliaEngine) {
      return room.state;
    }

    // F4 / D03: In Folia takeover mode, volume & muted are NOT supported by Folia Stage API;
    // never mutate local muted or volume state from UI, hotkeys, tray, or API while Folia takes over!
    const effectivePatch = isFoliaEngine
      ? {
          isPlaying: patch.isPlaying,
          positionSec: patch.positionSec,
        }
      : patch;

    if (
      isFoliaEngine &&
      effectivePatch.isPlaying === undefined &&
      effectivePatch.positionSec === undefined
    ) {
      return room.state;
    }

    // If a Folia track was unconfirmed / detached / not started and user hits Play, retry activating it
    if (
      fromUser &&
      isFoliaEngine &&
      currentTrack &&
      (room.state.playback.externalPlaybackStarted === false ||
        room.state.playback.foliaConfirmationState === 'unconfirmed' ||
        room.state.playback.foliaConfirmationState === 'detached') &&
      effectivePatch.isPlaying === true
    ) {
      await this.activateTrack(room, currentTrack, 0);
      return room.state;
    }

    const modeChanged =
      !isFoliaEngine &&
      typeof effectivePatch.preferVideoMode === 'boolean' &&
      effectivePatch.preferVideoMode !== room.state.playback.preferVideoMode;
    const playStateChanged =
      typeof effectivePatch.isPlaying === 'boolean' &&
      effectivePatch.isPlaying !== room.state.playback.isPlaying;
    const explicitUserSeek =
      fromUser &&
      !isProgressHeartbeat &&
      typeof effectivePatch.positionSec === 'number' &&
      Number.isFinite(effectivePatch.positionSec);

    // Handle outbound Folia 0.8.4 control commands ONLY in Folia takeover mode on user actions
    if (fromUser && room.state.foliaBridge.enabled && isFoliaEngine) {
      // F2 / B06 / D01: Verify managed track ownership BEFORE sending any pause/resume/seek command!
      if (playStateChanged || explicitUserSeek) {
        const managed = room.foliaMonitor.getManagedTrack();
        const ownsFoliaTrack =
          Boolean(managed && !managed.detached) && room.foliaMonitor.isCurrentSnapshotManaged();
        if (!ownsFoliaTrack) {
          const notice =
            '当前 Folia 正在播放非受管曲目或尚未确认控制权，已拒绝发送播控指令以避免误操作；如需接管请点击「重试播放」。';
          room.state.playback = {
            ...room.state.playback,
            streamWarning: notice,
            playbackError: notice,
            updatedAt: Date.now(),
          };
          this.broadcastRoomState(room);
          return room.state;
        }
      }

      const caps =
        room.state.playback.foliaControlCapabilities || room.state.foliaBridge.controlCapabilities;

      if (playStateChanged && typeof effectivePatch.isPlaying === 'boolean') {
        const action = effectivePatch.isPlaying ? 'resume' : 'pause';
        const ctrlRes = await sendFoliaStageControl(
          action,
          room.state.foliaBridge.baseUrl,
          room.secrets.foliaToken,
          { capabilities: caps },
        );
        if (!ctrlRes.ok) {
          const errMsg = ctrlRes.message || 'Folia 播控请求失败';
          room.state.playback = {
            ...room.state.playback,
            playbackError: errMsg,
            streamWarning: errMsg,
            updatedAt: Date.now(),
          };
          if (ctrlRes.errorKind === 'auth') {
            room.state.foliaBridge.connected = false;
            room.state.foliaBridge.connectionState = 'auth_failed';
          }
          room.state.foliaBridge.lastErrorCode = ctrlRes.errorCode;
          room.state.foliaBridge.statusMessage = errMsg;
          this.broadcastRoomState(room);
          return room.state;
        }
        room.state.playback.foliaPlayerState = effectivePatch.isPlaying ? 'PLAYING' : 'PAUSED';
        room.state.playback.foliaSampledAtMs = Date.now();
        room.state.playback.playbackError = undefined;
        room.state.playback.streamWarning = undefined;
      }

      if (explicitUserSeek && typeof effectivePatch.positionSec === 'number') {
        const clampedSec = Math.max(0, effectivePatch.positionSec);
        const ctrlRes = await sendFoliaStageControl(
          'seek',
          room.state.foliaBridge.baseUrl,
          room.secrets.foliaToken,
          { positionSec: clampedSec, capabilities: caps },
        );
        if (!ctrlRes.ok) {
          const errMsg = ctrlRes.message || 'Folia 进度跳转失败';
          room.state.playback = {
            ...room.state.playback,
            playbackError: errMsg,
            streamWarning: errMsg,
            updatedAt: Date.now(),
          };
          room.state.foliaBridge.lastErrorCode = ctrlRes.errorCode;
          room.state.foliaBridge.statusMessage = errMsg;
          this.broadcastRoomState(room);
          return room.state;
        }
        room.foliaMonitor.notifyExternalSeek(clampedSec * 1000);
        room.state.playback.foliaSampledAtMs = Date.now();
        room.state.playback.playbackError = undefined;
        room.state.playback.streamWarning = undefined;
      }
    }

    const shouldPersistPref =
      !isFoliaEngine &&
      (typeof effectivePatch.volume === 'number' ||
        typeof effectivePatch.preferVideoMode === 'boolean');

    room.state.playback = {
      ...room.state.playback,
      ...(typeof effectivePatch.isPlaying === 'boolean'
        ? { isPlaying: effectivePatch.isPlaying }
        : {}),
      ...(typeof effectivePatch.positionSec === 'number'
        ? { positionSec: Math.max(0, effectivePatch.positionSec) }
        : {}),
      ...(typeof effectivePatch.volume === 'number'
        ? { volume: Math.min(1, Math.max(0, effectivePatch.volume)) }
        : {}),
      ...(typeof effectivePatch.muted === 'boolean' ? { muted: effectivePatch.muted } : {}),
      ...(typeof effectivePatch.preferVideoMode === 'boolean'
        ? { preferVideoMode: effectivePatch.preferVideoMode }
        : {}),
      updatedAt: Date.now(),
    };

    if (shouldPersistPref) {
      this.schedulePersist();
    }

    // Re-resolve current track if user switched between Audio and Video mode (local playback only)
    // L3 / D01: Guard with activationSeq, engine, and track ID so stale async results NEVER overwrite a newer stream!
    if (modeChanged && room.state.playback.currentTrack) {
      const modeSeq = ++room.activationSeq;
      const current = room.state.playback.currentTrack;
      const targetTrackId = current.id;
      const rules = room.state.rules;
      const resolved = await resolveLocalTrackWithPolicy(
        current,
        this.getProviderAuthContext(room.state.roomCode),
        {
          preferVideoMode: room.state.playback.preferVideoMode,
          bilibiliMode: rules.bilibiliSourceMode,
          enabledLocalSources: rules.enabledLocalSources,
          sourcePriority: rules.sourcePriority,
          policy: rules.localPlaybackPolicy,
        },
      );
      if (
        room.activationSeq !== modeSeq ||
        room.state.foliaBridge.takeoverMode ||
        room.state.playback.playbackEngine !== 'local' ||
        room.state.playback.currentTrack?.id !== targetTrackId
      ) {
        return room.state;
      }
      if (resolved.fallbackBvid) {
        current.isVipFallback = true;
        current.bvid = resolved.fallbackBvid;
        current.fallbackNote = resolved.failoverNote || `自动匹配 B站 ${resolved.fallbackBvid}`;
      }
      room.state.playback.resolvedStreamUrl = resolved.streamUrl;
      room.state.playback.resolvedMediaKind = resolved.mediaKind;
      room.state.playback.resolvedEmbedUrl = resolved.embedUrl;
      room.state.playback.streamWarning = resolved.warning;
    }

    this.broadcastPlaybackUpdate(room);
    return room.state;
  }

  mutateQueue(
    rawCode: string,
    action: 'pin' | 'remove' | 'moveUp' | 'moveDown' | 'clear',
    trackId?: string,
  ): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    const q = room.state.queue;

    if (action === 'clear') {
      room.state.queue = [];
    } else if (trackId) {
      const idx = q.findIndex((t) => t.id === trackId);
      if (idx !== -1) {
        if (action === 'remove') {
          q.splice(idx, 1);
        } else if (action === 'pin') {
          const [item] = q.splice(idx, 1);
          item.pinned = true;
          q.unshift(item);
        } else if (action === 'moveUp' && idx > 0) {
          [q[idx - 1], q[idx]] = [q[idx], q[idx - 1]];
        } else if (action === 'moveDown' && idx < q.length - 1) {
          [q[idx + 1], q[idx]] = [q[idx], q[idx + 1]];
        }
      }
    }

    this.schedulePersist();
    this.broadcastQueueUpdate(room);
    return room.state;
  }

  getEnabledSources(rawCode: string): ConfigurableMediaSource[] {
    const room = this.getOrCreateRoom(rawCode);
    return deriveLegacyEnabledSources(
      room.state.rules.enabledLocalSources,
      room.state.rules.bilibiliSourceMode,
    );
  }

  updateRules(rawCode: string, patch: Partial<RequestRuleConfig>): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    const mergedRaw: Partial<RequestRuleConfig> = {
      ...room.state.rules,
      ...patch,
      localPlaybackPolicy: patch.localPlaybackPolicy
        ? { ...room.state.rules.localPlaybackPolicy, ...patch.localPlaybackPolicy }
        : room.state.rules.localPlaybackPolicy,
    };
    room.state.rules = migrateLegacyRules(mergedRaw);
    this.schedulePersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  updateOverlay(rawCode: string, patch: Partial<OverlayConfig>): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    const nextPatch: Partial<OverlayConfig> = { ...patch };
    if (nextPatch.layoutMode !== undefined) {
      nextPatch.layoutMode = nextPatch.layoutMode === 'horizontal' ? 'horizontal' : 'vertical';
    }
    const targetMode = nextPatch.layoutMode || room.state.overlay.layoutMode || 'vertical';
    const limits = GLOBAL_OVERLAY_LIMITS[targetMode];
    if (nextPatch.customSizeEnabled !== undefined) {
      nextPatch.customSizeEnabled = Boolean(nextPatch.customSizeEnabled);
    }
    if (nextPatch.customWidth !== undefined) {
      nextPatch.customWidth = clampInt(Number(nextPatch.customWidth), limits.minWidth, limits.maxWidth);
    }
    if (nextPatch.customHeight !== undefined) {
      nextPatch.customHeight = clampInt(Number(nextPatch.customHeight), limits.minHeight, limits.maxHeight);
    }
    room.state.overlay = { ...room.state.overlay, ...nextPatch };
    this.schedulePersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  updateRoomMeta(rawCode: string, roomName: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    if (roomName.trim()) {
      room.state.roomName = roomName.trim().slice(0, 48);
      this.schedulePersist();
      this.broadcastRoomState(room);
    }
    return room.state;
  }

  addIdleTrack(rawCode: string, item: SearchResultItem): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    const track: MediaTrack = {
      id: `idle-${crypto.randomUUID()}`,
      sourceId: item.sourceId,
      extraId: item.extraId,
      foliaSongRef: item.foliaSongRef,
      foliaProvider: item.foliaProvider || (item.source === 'folia' ? item.extraId : undefined),
      bvid: item.bvid,
      cid: item.cid,
      source: item.source,
      mediaKind: item.mediaKind,
      title: item.title,
      artist: item.artist,
      album: item.album,
      coverUrl: item.coverUrl,
      durationSec: item.durationSec,
      requesterName: '空闲歌单',
      addedAt: Date.now(),
      isIdleTrack: true,
      directUrl: item.directUrl,
      embedUrl: item.embedUrl,
    };
    room.state.idlePlaylist.push(track);
    room.idleCustomized = true;
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  importIdleTracks(
    rawCode: string,
    items: SearchResultItem[],
    mode: 'append' | 'replace' = 'append',
  ): {
    state: RoomState;
    addedCount: number;
    skippedDuplicates: number;
    truncatedCount: number;
  } {
    const MAX_IDLE_TRACKS = MAX_PORTABLE_IDLE_TRACKS;
    const room = this.getOrCreateRoom(rawCode);
    const baseList: MediaTrack[] = mode === 'replace' ? [] : [...room.state.idlePlaylist];
    const trackKey = (t: {
      source: string;
      sourceId: string;
      foliaSongRef?: string;
      foliaProvider?: string;
      extraId?: string;
    }) =>
      t.source === 'folia'
        ? `folia:${t.foliaSongRef || `${t.foliaProvider || t.extraId || ''}:${t.sourceId}`}`
        : `${t.source}:${t.sourceId}`;
    const seen = new Set<string>(baseList.map(trackKey));

    let addedCount = 0;
    let skippedDuplicates = 0;
    let truncatedCount = 0;
    const now = Date.now();

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item?.sourceId || !item?.title) continue;
      const key = trackKey(item);
      if (seen.has(key)) {
        skippedDuplicates += 1;
        continue;
      }
      if (baseList.length >= MAX_IDLE_TRACKS) {
        truncatedCount += 1;
        continue;
      }
      seen.add(key);
      baseList.push({
        id: `idle-${crypto.randomUUID()}`,
        sourceId: String(item.sourceId),
        extraId: item.extraId,
        foliaSongRef: item.foliaSongRef,
        foliaProvider: item.foliaProvider || (item.source === 'folia' ? item.extraId : undefined),
        bvid: item.bvid,
        cid: item.cid,
        source: item.source,
        mediaKind: item.mediaKind === 'video' ? 'video' : 'audio',
        title: String(item.title).slice(0, 120),
        artist: String(item.artist || '未知歌手').slice(0, 80),
        album: item.album ? String(item.album).slice(0, 80) : undefined,
        coverUrl: typeof item.coverUrl === 'string' ? item.coverUrl : '',
        durationSec:
          typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)
            ? Math.max(0, Math.round(item.durationSec))
            : 0,
        requesterName: '空闲歌单',
        addedAt: now + idx,
        isIdleTrack: true,
        directUrl: item.directUrl,
        embedUrl: item.embedUrl,
      });
      addedCount += 1;
    }

    room.state.idlePlaylist = baseList;
    room.idleCustomized = true;
    this.flushPersist();
    this.broadcastRoomState(room);
    return {
      state: room.state,
      addedCount,
      skippedDuplicates,
      truncatedCount,
    };
  }

  removeIdleTrack(rawCode: string, trackId: string): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    room.state.idlePlaylist = room.state.idlePlaylist.filter((t) => t.id !== trackId);
    room.idleCustomized = true;
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  mutateIdlePlaylist(
    rawCode: string,
    action: 'moveUp' | 'moveDown' | 'moveToTop' | 'reorder' | 'shuffle',
    payload?: { trackId?: string; fromIndex?: number; toIndex?: number },
  ): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    const list = room.state.idlePlaylist;

    if (action === 'shuffle') {
      if (list.length > 1) {
        const beforeOrder = list.map((t) => t.id).join(',');
        for (let i = list.length - 1; i > 0; i--) {
          const j = crypto.randomInt(i + 1);
          [list[i], list[j]] = [list[j], list[i]];
        }
        if (list.map((t) => t.id).join(',') === beforeOrder) {
          [list[0], list[1]] = [list[1], list[0]];
        }
      }
    } else if (action === 'reorder') {
      const from = payload?.fromIndex;
      const to = payload?.toIndex;
      if (
        typeof from === 'number' &&
        typeof to === 'number' &&
        Number.isInteger(from) &&
        Number.isInteger(to) &&
        from >= 0 &&
        from < list.length &&
        to >= 0 &&
        to < list.length &&
        from !== to
      ) {
        const [moved] = list.splice(from, 1);
        list.splice(to, 0, moved);
      }
    } else if (payload?.trackId) {
      const idx = list.findIndex((t) => t.id === payload.trackId);
      if (idx !== -1) {
        if (action === 'moveUp' && idx > 0) {
          [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
        } else if (action === 'moveDown' && idx < list.length - 1) {
          [list[idx + 1], list[idx]] = [list[idx], list[idx + 1]];
        } else if (action === 'moveToTop' && idx > 0) {
          const [moved] = list.splice(idx, 1);
          list.unshift(moved);
        }
      }
    }

    room.idleCustomized = true;
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  replaceIdlePlaylist(
    rawCode: string,
    tracks: MediaTrack[],
    onlyIfDefault = false,
  ): RoomState {
    const room = this.getOrCreateRoom(rawCode);
    if (onlyIfDefault && room.idleCustomized) {
      return room.state;
    }
    const sanitized: MediaTrack[] = tracks
      .filter((t) => t && typeof t.sourceId === 'string' && typeof t.title === 'string')
      .slice(0, MAX_PORTABLE_IDLE_TRACKS)
      .map((t, index) =>
        migrateLegacyTrack({
          id: typeof t.id === 'string' && t.id.trim() ? t.id : `idle-${Date.now()}-${index}`,
          sourceId: String(t.sourceId),
          extraId: typeof t.extraId === 'string' ? t.extraId : undefined,
          foliaSongRef: typeof t.foliaSongRef === 'string' ? t.foliaSongRef : undefined,
          foliaProvider: typeof t.foliaProvider === 'string' ? t.foliaProvider : undefined,
          bvid: typeof t.bvid === 'string' ? t.bvid : undefined,
          cid: typeof t.cid === 'number' ? t.cid : undefined,
          source:
            t.source === 'netease' ||
            t.source === 'qqmusic' ||
            t.source === 'kugou' ||
            t.source === 'bilibili_video' ||
            t.source === 'bilibili_audio' ||
            t.source === 'folia' ||
            t.source === 'direct' ||
            t.source === 'unknown'
              ? t.source
              : 'unknown',
          mediaKind: t.mediaKind === 'video' ? 'video' : 'audio',
          title: String(t.title).slice(0, 120),
          artist: String(t.artist || '未知歌手').slice(0, 80),
          album: typeof t.album === 'string' ? t.album.slice(0, 80) : undefined,
          coverUrl: scrubSensitiveUrl(typeof t.coverUrl === 'string' ? t.coverUrl : '') || '',
          durationSec:
            typeof t.durationSec === 'number' && Number.isFinite(t.durationSec)
              ? Math.max(0, t.durationSec)
              : 0,
          requesterName: '空闲歌单',
          addedAt: typeof t.addedAt === 'number' ? t.addedAt : Date.now(),
          isIdleTrack: true,
          directUrl: scrubSensitiveUrl(typeof t.directUrl === 'string' ? t.directUrl : undefined, {
            dropIfTokenized: true,
          }),
          embedUrl: scrubSensitiveUrl(typeof t.embedUrl === 'string' ? t.embedUrl : undefined),
        }),
      );
    room.state.idlePlaylist = sanitized;
    room.idleCustomized = true;
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  exportPortableConfig(rawCode: string): PortableRoomConfig {
    const room = this.getOrCreateRoom(rawCode);
    // S3 / D06: Strict allowlist export — excludes ALL secrets, cookies, Folia tokens, passcodes, and tokenized URLs
    const foliaPreferences: PortableFoliaPreferences = {
      enabled: room.state.foliaBridge.enabled,
      baseUrl: room.state.foliaBridge.baseUrl,
      takeoverMode: room.state.foliaBridge.takeoverMode,
      autoConnectOnStartup: room.state.foliaBridge.autoConnectOnStartup,
      autoReconnect: room.state.foliaBridge.autoReconnect,
      allowDanmakuControl: room.state.foliaBridge.allowDanmakuControl,
    };
    const r = room.state.rules;
    const exportedRules: RequestRuleConfig = {
      commandPrefix: r.commandPrefix,
      skipCommand: r.skipCommand,
      withdrawCommand: r.withdrawCommand,
      pinCommand: r.pinCommand,
      userCooldownSec: r.userCooldownSec,
      maxQueueSize: r.maxQueueSize,
      maxPerUser: r.maxPerUser,
      guardMaxPerUser: r.guardMaxPerUser,
      maxDurationSec: r.maxDurationSec,
      danmakuKeywordFilterOnly: r.danmakuKeywordFilterOnly,
      danmakuCaptureKeywords: [...r.danmakuCaptureKeywords],
      blacklistKeywords: [...r.blacklistKeywords],
      enabledLocalSources: [...r.enabledLocalSources],
      sourcePriority: [...r.sourcePriority],
      bilibiliSourceMode: r.bilibiliSourceMode,
      mergeSearchResults: r.mergeSearchResults,
      preferOriginalVersion: r.preferOriginalVersion,
      localPlaybackPolicy: { ...r.localPlaybackPolicy },
      enabledSources: [...r.enabledSources],
      defaultSource: r.defaultSource,
      autoVipFallback: r.autoVipFallback,
      allowAudienceWebRequest: r.allowAudienceWebRequest,
      allowVideoRequests: r.allowVideoRequests,
      allowRequesterSkip: r.allowRequesterSkip,
      guardPriority: r.guardPriority,
      giftPinThresholdCoin: r.giftPinThresholdCoin,
      idleAutoPlay: r.idleAutoPlay,
    };
    const o = room.state.overlay;
    const exportedOverlay: OverlayConfig = {
      skin: o.skin,
      layoutMode: o.layoutMode,
      customSizeEnabled: o.customSizeEnabled,
      customWidth: o.customWidth,
      customHeight: o.customHeight,
      showCover: o.showCover,
      showRequester: o.showRequester,
      showUpcoming: o.showUpcoming,
      upcomingCount: o.upcomingCount,
      accentColor: o.accentColor,
      fontScale: o.fontScale,
      showVideoInOverlay: o.showVideoInOverlay,
    };
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      roomName: room.state.roomName,
      bilibiliRoomId: room.state.liveBridge.bilibiliRoomId,
      rules: exportedRules,
      overlay: exportedOverlay,
      idlePlaylist: room.state.idlePlaylist.map(sanitizeTrackForPortableExport),
      foliaPreferences,
      playbackPreferences: {
        volume: room.state.playback.volume,
        preferVideoMode: room.state.playback.preferVideoMode,
      },
    };
  }

  previewPortableConfigImport(cfg: unknown): PortableImportPreview {
    const warnings: string[] = [];
    const errors: string[] = [];
    const sectionsToOverwrite: string[] = [];

    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return {
        valid: false,
        schemaVersion: 'unknown',
        sectionsToOverwrite: [],
        warnings: [],
        errors: ['配置文件格式无效：根节点必须是 JSON 对象'],
        idleTrackCount: 0,
        retiredKugouCount: 0,
      };
    }

    const obj = cfg as Partial<PortableRoomConfig> & Record<string, unknown>;
    let schemaVersion: PortableImportPreview['schemaVersion'] = 'unknown';

    // S3 / A10: Reject unknown/unsupported schemaVersion (e.g. 33) immediately!
    if (obj.schemaVersion === 2) {
      schemaVersion = 2;
    } else if (obj.schemaVersion === 1) {
      schemaVersion = 1;
    } else if (obj.schemaVersion === undefined) {
      schemaVersion = 1;
      warnings.push('配置未声明 schemaVersion，按旧版（v1）兼容解析。');
    } else {
      return {
        valid: false,
        schemaVersion: 'unknown',
        sectionsToOverwrite: [],
        warnings: [],
        errors: [`不支持的配置版本号（schemaVersion: ${String(obj.schemaVersion)}），当前仅支持 v1 或 v2 配置。`],
        idleTrackCount: 0,
        retiredKugouCount: 0,
      };
    }

    if (obj.roomName !== undefined) {
      if (typeof obj.roomName !== 'string') {
        errors.push('字段 roomName 必须为字符串');
      } else if (obj.roomName.trim()) {
        sectionsToOverwrite.push('直播台名称');
      }
    }

    if (obj.bilibiliRoomId !== undefined) {
      if (typeof obj.bilibiliRoomId !== 'string') {
        errors.push('字段 bilibiliRoomId 必须为字符串');
      } else {
        sectionsToOverwrite.push('B站直播间号');
      }
    }

    if (obj.rules !== undefined) {
      if (!obj.rules || typeof obj.rules !== 'object' || Array.isArray(obj.rules)) {
        errors.push('字段 rules 必须为对象');
      } else {
        sectionsToOverwrite.push('弹幕规则与音源优先级');
        const rawRules = obj.rules as Record<string, unknown>;
        const numChecks: Array<[string, number, number]> = [
          ['maxQueueSize', 1, 500],
          ['maxPerUser', 1, 100],
          ['userCooldownSec', 0, 3600],
          ['maxDurationSec', 0, 86400],
          ['giftPinThresholdCoin', 0, 1000000],
        ];
        for (const [k, min, max] of numChecks) {
          if (rawRules[k] !== undefined) {
            if (typeof rawRules[k] !== 'number' || !Number.isFinite(rawRules[k]) || (rawRules[k] as number) < min || (rawRules[k] as number) > max) {
              errors.push(`rules.${k} 必须是 ${min}～${max} 之间的有效数字`);
            }
          }
        }
        const boolChecks = [
          'allowAudienceWebRequest',
          'allowVideoRequests',
          'danmakuKeywordFilterOnly',
          'mergeSearchResults',
          'preferOriginalVersion',
          'autoVipFallback',
          'allowRequesterSkip',
          'guardPriority',
          'idleAutoPlay',
        ];
        for (const k of boolChecks) {
          if (rawRules[k] !== undefined && typeof rawRules[k] !== 'boolean') {
            errors.push(`rules.${k} 必须是布尔值`);
          }
        }
        if (
          rawRules.bilibiliSourceMode !== undefined &&
          rawRules.bilibiliSourceMode !== 'aggregate_and_fallback' &&
          rawRules.bilibiliSourceMode !== 'fallback_only' &&
          rawRules.bilibiliSourceMode !== 'disabled'
        ) {
          errors.push('rules.bilibiliSourceMode 取值无效');
        }
        if (rawRules.enabledLocalSources !== undefined) {
          if (!Array.isArray(rawRules.enabledLocalSources)) {
            errors.push('rules.enabledLocalSources 必须为数组');
          } else if (rawRules.enabledLocalSources.some((s) => !ALL_LOCAL_PLATFORMS.includes(s as LocalPlatformSource))) {
            errors.push('rules.enabledLocalSources 包含不受支持的平台标识');
          }
        }
        if (rawRules.sourcePriority !== undefined) {
          if (!Array.isArray(rawRules.sourcePriority)) {
            errors.push('rules.sourcePriority 必须为数组');
          } else if (rawRules.sourcePriority.some((s) => !ALL_LOCAL_PLATFORMS.includes(s as LocalPlatformSource))) {
            errors.push('rules.sourcePriority 包含不受支持的平台标识');
          }
        }
        if (rawRules.localPlaybackPolicy !== undefined) {
          if (
            !rawRules.localPlaybackPolicy ||
            typeof rawRules.localPlaybackPolicy !== 'object' ||
            Array.isArray(rawRules.localPlaybackPolicy)
          ) {
            errors.push('rules.localPlaybackPolicy 必须为对象');
          }
        }
        if (
          Array.isArray(rawRules.enabledSources) &&
          rawRules.enabledSources.includes('kugou')
        ) {
          warnings.push('旧版配置包含已下架的酷狗音源，导入时将自动剔除酷狗。');
        }
        if (errors.length === 0) {
          const migrated = migrateLegacyRules(rawRules as Partial<RequestRuleConfig>);
          if (migrated.enabledLocalSources.length === 0) {
            warnings.push('迁移后本地启用音源为空（如旧配置仅启用酷狗或 Folia），导入后不会自动启用其他平台。');
          }
        }
      }
    }

    if (obj.overlay !== undefined) {
      if (!obj.overlay || typeof obj.overlay !== 'object' || Array.isArray(obj.overlay)) {
        errors.push('字段 overlay 必须为对象');
      } else {
        sectionsToOverwrite.push('OBS 透明组件样式与布局');
        const ov = obj.overlay as Record<string, unknown>;
        if (ov.opacity !== undefined && (typeof ov.opacity !== 'number' || !Number.isFinite(ov.opacity))) {
          errors.push('overlay.opacity 必须为数字');
        }
        if (ov.scale !== undefined && (typeof ov.scale !== 'number' || !Number.isFinite(ov.scale))) {
          errors.push('overlay.scale 必须为数字');
        }
        if (ov.customCss !== undefined && typeof ov.customCss !== 'string') {
          errors.push('overlay.customCss 必须为字符串');
        }
      }
    }

    let idleTrackCount = 0;
    let retiredKugouCount = 0;
    if (obj.idlePlaylist !== undefined) {
      if (!Array.isArray(obj.idlePlaylist)) {
        errors.push('字段 idlePlaylist 必须为数组');
      } else {
        if (obj.idlePlaylist.length > MAX_PORTABLE_IDLE_TRACKS) {
          errors.push(
            `空闲歌单曲目数量超过上限（最多支持 ${MAX_PORTABLE_IDLE_TRACKS} 首，当前 ${obj.idlePlaylist.length} 首）`,
          );
        }
        for (let i = 0; i < obj.idlePlaylist.length; i++) {
          const item = obj.idlePlaylist[i] as unknown as Record<string, unknown> | null;
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            errors.push(`idlePlaylist[${i}] 格式无效`);
            break;
          }
          if (typeof item.title !== 'string' || !item.title.trim() || typeof item.sourceId !== 'string' || !item.sourceId.trim()) {
            errors.push(`idlePlaylist[${i}] 缺少必需的 title 或 sourceId`);
            break;
          }
          if (
            isUnsafeScriptOrDataUrl(item.coverUrl) ||
            isUnsafeScriptOrDataUrl(item.directUrl) ||
            isUnsafeScriptOrDataUrl(item.embedUrl)
          ) {
            errors.push(`idlePlaylist[${i}] 包含不安全的 URL 协议（已拒绝导入）`);
            break;
          }
        }
        idleTrackCount = obj.idlePlaylist.length;
        sectionsToOverwrite.push(`空闲歌单（${idleTrackCount} 首）`);
        retiredKugouCount = obj.idlePlaylist.filter((t) => t?.source === 'kugou').length;
        if (retiredKugouCount > 0) {
          warnings.push(`空闲歌单中包含 ${retiredKugouCount} 首旧酷狗曲目，导入后会保留歌名并标记为「音源已下架，可重新匹配」。`);
        }
      }
    }

    if (obj.foliaPreferences !== undefined) {
      if (!obj.foliaPreferences || typeof obj.foliaPreferences !== 'object' || Array.isArray(obj.foliaPreferences)) {
        errors.push('字段 foliaPreferences 必须为对象');
      } else {
        sectionsToOverwrite.push('Folia 舞台偏好设置（不含 Token）');
        const fp = obj.foliaPreferences as Record<string, unknown>;
        if (fp.baseUrl !== undefined) {
          if (typeof fp.baseUrl !== 'string') {
            errors.push('foliaPreferences.baseUrl 必须为字符串');
          } else if (fp.baseUrl.trim()) {
            const check = validateFoliaBaseUrl(fp.baseUrl);
            if (!check.ok) {
              errors.push(`foliaPreferences.baseUrl 无效：${check.error || '仅允许本机回环地址'}`);
            }
          }
        }
        for (const bk of ['enabled', 'takeoverMode', 'autoConnectOnStartup', 'autoReconnect', 'allowDanmakuControl']) {
          if (fp[bk] !== undefined && typeof fp[bk] !== 'boolean') {
            errors.push(`foliaPreferences.${bk} 必须为布尔值`);
          }
        }
      }
    }

    if (obj.playbackPreferences !== undefined) {
      if (!obj.playbackPreferences || typeof obj.playbackPreferences !== 'object' || Array.isArray(obj.playbackPreferences)) {
        errors.push('字段 playbackPreferences 必须为对象');
      } else {
        sectionsToOverwrite.push('本地播放偏好（音量 / 音视频模式）');
        const pp = obj.playbackPreferences as Record<string, unknown>;
        if (pp.volume !== undefined && (typeof pp.volume !== 'number' || !Number.isFinite(pp.volume) || pp.volume < 0 || pp.volume > 1)) {
          errors.push('playbackPreferences.volume 必须为 0～1 之间的有效数字');
        }
        if (pp.preferVideoMode !== undefined && typeof pp.preferVideoMode !== 'boolean') {
          errors.push('playbackPreferences.preferVideoMode 必须为布尔值');
        }
      }
    }

    if (errors.length > 0) {
      return {
        valid: false,
        schemaVersion,
        sectionsToOverwrite,
        warnings,
        errors,
        idleTrackCount,
        retiredKugouCount,
      };
    }

    if (sectionsToOverwrite.length === 0) {
      return {
        valid: false,
        schemaVersion,
        sectionsToOverwrite: [],
        warnings,
        errors: ['未在 JSON 中检测到可导入的 Vespertide 配置项'],
        idleTrackCount: 0,
        retiredKugouCount: 0,
      };
    }

    if (schemaVersion === 1) {
      warnings.push('检测到旧版（v1）配置，未包含的新版字段将保持当前本地设置不变，不会被重置。');
    }

    return {
      valid: true,
      schemaVersion,
      sectionsToOverwrite,
      warnings,
      errors: [],
      idleTrackCount,
      retiredKugouCount,
    };
  }

  async importPortableConfig(rawCode: string, cfg: Partial<PortableRoomConfig>): Promise<RoomState> {
    const preview = this.previewPortableConfigImport(cfg);
    if (!preview.valid) {
      throw new Error(preview.errors[0] || preview.warnings[0] || '无效的配置文件');
    }
    const room = this.getOrCreateRoom(rawCode);

    // Snapshot for atomic rollback if any step (such as Folia engine switch) throws
    const rollbackSnapshot = {
      roomName: room.state.roomName,
      rules: structuredClone(room.state.rules),
      overlay: structuredClone(room.state.overlay),
      idlePlaylist: structuredClone(room.state.idlePlaylist),
      idleCustomized: room.idleCustomized,
      bilibiliRoomId: room.state.liveBridge.bilibiliRoomId,
      foliaBridge: structuredClone(room.state.foliaBridge),
      playback: structuredClone(room.state.playback),
    };

    try {
      // 1. Room name
      if (typeof cfg.roomName === 'string' && cfg.roomName.trim()) {
        room.state.roomName = cfg.roomName.trim().slice(0, 48);
      }

      // 2. Rules — S3 / A11: Strict field-by-field merge preserving omitted local fields (like maxQueueSize: 77) and explicit false/0/[]
      if (cfg.rules && typeof cfg.rules === 'object' && !Array.isArray(cfg.rules)) {
        const incoming = cfg.rules as Partial<RequestRuleConfig>;
        const cur = room.state.rules;
        const mergedPolicy: LocalPlaybackPolicy = incoming.localPlaybackPolicy
          ? {
              ...cur.localPlaybackPolicy,
              ...(typeof incoming.localPlaybackPolicy.enableFailover === 'boolean'
                ? { enableFailover: incoming.localPlaybackPolicy.enableFailover }
                : {}),
              ...(typeof incoming.localPlaybackPolicy.maxFailoverAttempts === 'number'
                ? { maxFailoverAttempts: incoming.localPlaybackPolicy.maxFailoverAttempts }
                : {}),
              ...(typeof incoming.localPlaybackPolicy.skipWhenAllFailed === 'boolean'
                ? { skipWhenAllFailed: incoming.localPlaybackPolicy.skipWhenAllFailed }
                : {}),
              ...(typeof incoming.localPlaybackPolicy.resolveTimeoutSec === 'number'
                ? { resolveTimeoutSec: incoming.localPlaybackPolicy.resolveTimeoutSec }
                : {}),
            }
          : typeof incoming.autoVipFallback === 'boolean'
            ? { ...cur.localPlaybackPolicy, enableFailover: incoming.autoVipFallback }
            : { ...cur.localPlaybackPolicy };

        // Start from current rules, then apply ONLY keys explicitly present in incoming
        const mergedPatch: Partial<RequestRuleConfig> = {
          ...cur,
          localPlaybackPolicy: mergedPolicy,
        };

        const definedKeys: Array<keyof RequestRuleConfig> = [
          'commandPrefix',
          'skipCommand',
          'withdrawCommand',
          'pinCommand',
          'userCooldownSec',
          'maxQueueSize',
          'maxPerUser',
          'guardMaxPerUser',
          'maxDurationSec',
          'danmakuKeywordFilterOnly',
          'danmakuCaptureKeywords',
          'blacklistKeywords',
          'mergeSearchResults',
          'preferOriginalVersion',
          'autoVipFallback',
          'allowAudienceWebRequest',
          'allowVideoRequests',
          'allowRequesterSkip',
          'guardPriority',
          'giftPinThresholdCoin',
          'idleAutoPlay',
        ];
        for (const k of definedKeys) {
          if (incoming[k] !== undefined) {
            (mergedPatch as Record<string, unknown>)[k] = Array.isArray(incoming[k])
              ? [...(incoming[k] as unknown[])]
              : incoming[k];
          }
        }

        // Source-related fields: distinguish explicit v2 fields vs legacy v1 enabledSources/defaultSource
        if (incoming.enabledLocalSources !== undefined) {
          mergedPatch.enabledLocalSources = [...incoming.enabledLocalSources];
        } else if (incoming.enabledSources !== undefined) {
          delete mergedPatch.enabledLocalSources;
          mergedPatch.enabledSources = [...incoming.enabledSources];
        }
        if (incoming.bilibiliSourceMode !== undefined) {
          mergedPatch.bilibiliSourceMode = incoming.bilibiliSourceMode;
        } else if (incoming.enabledSources !== undefined && incoming.enabledLocalSources === undefined) {
          delete mergedPatch.bilibiliSourceMode;
        }
        if (incoming.sourcePriority !== undefined) {
          mergedPatch.sourcePriority = [...incoming.sourcePriority];
        } else if (
          incoming.defaultSource !== undefined &&
          incoming.defaultSource !== 'auto' &&
          incoming.defaultSource !== 'folia'
        ) {
          delete mergedPatch.sourcePriority;
          mergedPatch.defaultSource = incoming.defaultSource;
        }

        room.state.rules = migrateLegacyRules(mergedPatch);
      }

      // 3. Overlay — field-by-field merge preserving omitted fields
      if (cfg.overlay && typeof cfg.overlay === 'object' && !Array.isArray(cfg.overlay)) {
        const nextOverlay: OverlayConfig = { ...room.state.overlay };
        for (const [k, v] of Object.entries(cfg.overlay)) {
          if (v !== undefined) {
            (nextOverlay as unknown as Record<string, unknown>)[k] = v;
          }
        }
        const targetMode = nextOverlay.layoutMode === 'horizontal' ? 'horizontal' : 'vertical';
        nextOverlay.layoutMode = targetMode;
        const limits = GLOBAL_OVERLAY_LIMITS[targetMode];
        nextOverlay.customWidth = clampInt(Number(nextOverlay.customWidth), limits.minWidth, limits.maxWidth);
        nextOverlay.customHeight = clampInt(Number(nextOverlay.customHeight), limits.minHeight, limits.maxHeight);
        room.state.overlay = nextOverlay;
      }

      // 4. Idle playlist — full round-trip up to MAX_PORTABLE_IDLE_TRACKS (500), never silently truncated at 100
      if (Array.isArray(cfg.idlePlaylist)) {
        room.state.idlePlaylist = cfg.idlePlaylist.map((t) => {
          const migrated = migrateLegacyTrack(t);
          return {
            ...migrated,
            coverUrl: scrubSensitiveUrl(migrated.coverUrl) || '',
            directUrl: scrubSensitiveUrl(migrated.directUrl, { dropIfTokenized: true }),
            embedUrl: scrubSensitiveUrl(migrated.embedUrl),
          };
        });
        room.idleCustomized = true;
      }

      // 5. Bilibili room ID
      if (typeof cfg.bilibiliRoomId === 'string') {
        room.state.liveBridge.bilibiliRoomId = cfg.bilibiliRoomId.replace(/\D/g, '');
      }

      // 6. Playback preferences (persisted, never auto-starts playback)
      if (cfg.playbackPreferences && typeof cfg.playbackPreferences === 'object') {
        if (
          typeof cfg.playbackPreferences.volume === 'number' &&
          Number.isFinite(cfg.playbackPreferences.volume)
        ) {
          room.state.playback.volume = Math.min(1, Math.max(0, cfg.playbackPreferences.volume));
        }
        if (typeof cfg.playbackPreferences.preferVideoMode === 'boolean') {
          room.state.playback.preferVideoMode = cfg.playbackPreferences.preferVideoMode;
        }
      }

      // 7. S3 / A12: Folia preferences MUST route through configureFoliaBridge (F4 controlled switch)
      if (cfg.foliaPreferences && typeof cfg.foliaPreferences === 'object') {
        const fp = cfg.foliaPreferences;
        const patch: Parameters<RoomManager['configureFoliaBridge']>[1] = {};
        if (typeof fp.enabled === 'boolean') patch.enabled = fp.enabled;
        if (typeof fp.baseUrl === 'string' && fp.baseUrl.trim()) patch.baseUrl = fp.baseUrl.trim();
        if (typeof fp.takeoverMode === 'boolean') patch.takeoverMode = fp.takeoverMode;
        if (typeof fp.autoConnectOnStartup === 'boolean') patch.autoConnectOnStartup = fp.autoConnectOnStartup;
        if (typeof fp.autoReconnect === 'boolean') patch.autoReconnect = fp.autoReconnect;
        if (typeof fp.allowDanmakuControl === 'boolean') patch.allowDanmakuControl = fp.allowDanmakuControl;
        if (Object.keys(patch).length > 0) {
          await this.configureFoliaBridge(rawCode, patch);
        }
      }

      this.flushPersist();
      this.broadcastRoomState(room);
      return room.state;
    } catch (err) {
      // Atomic rollback on any failure during import
      room.state.roomName = rollbackSnapshot.roomName;
      room.state.rules = rollbackSnapshot.rules;
      room.state.overlay = rollbackSnapshot.overlay;
      room.state.idlePlaylist = rollbackSnapshot.idlePlaylist;
      room.idleCustomized = rollbackSnapshot.idleCustomized;
      room.state.liveBridge.bilibiliRoomId = rollbackSnapshot.bilibiliRoomId;
      room.state.foliaBridge = rollbackSnapshot.foliaBridge;
      room.state.playback = rollbackSnapshot.playback;
      this.broadcastRoomState(room);
      throw err;
    }
  }

  // ==========================================
  // Danmaku & Gift Command Processor
  // ==========================================
  private matchesCaptureKeywords(room: ActiveRoom, rawContent: string): boolean {
    const content = rawContent.trim().toLowerCase();
    if (!content) return false;
    const rules = room.state.rules;
    const keywords = [
      rules.commandPrefix,
      rules.skipCommand,
      rules.withdrawCommand,
      rules.pinCommand,
      ...(Array.isArray(rules.danmakuCaptureKeywords) ? rules.danmakuCaptureKeywords : []),
    ]
      .map((kw) => String(kw || '').trim().toLowerCase())
      .filter(Boolean);
    if (keywords.length === 0) return false;
    return keywords.some((kw) => content.includes(kw));
  }

  shouldCaptureDanmaku(room: ActiveRoom, rawContent: string): boolean {
    if (!room.state.rules.danmakuKeywordFilterOnly) return true;
    return this.matchesCaptureKeywords(room, rawContent);
  }

  async handleIncomingDanmaku(
    roomOrCode: ActiveRoom | string,
    username: string,
    rawContent: string,
    uid?: string,
    guardLevel: GuardLevel = 0,
  ): Promise<{ handled: boolean; resultNote?: string }> {
    const room = typeof roomOrCode === 'string' ? this.getOrCreateRoom(roomOrCode) : roomOrCode;
    const content = rawContent.trim();
    if (!content) return { handled: false };

    const rules = room.state.rules;
    const prefix = rules.commandPrefix.trim() || '点歌';

    // 1. Song Request command: 点歌 [网易云|QQ|B站|Folia] <关键词/BV号/链接>
    if (content.startsWith(prefix)) {
      let query = content.slice(prefix.length).trim();
      let preferredSource: SearchSourceFilter = rules.defaultSource;

      if (/^(酷狗音乐|酷狗|kugou|kg)\s*/i.test(query)) {
        const note = '酷狗音源已下架，请直接发送歌名或指定网易云 / QQ音乐 / B站';
        this.pushDanmakuEvent(room, {
          id: `dm-${crypto.randomUUID()}`,
          type: 'command',
          username,
          uid,
          guardLevel,
          content,
          resultNote: note,
          accepted: false,
          timestamp: Date.now(),
        });
        return { handled: true, resultNote: note };
      }

      if (query.startsWith('网易云') || query.toLowerCase().startsWith('wy')) {
        preferredSource = 'netease';
        query = query.replace(/^(网易云|wy)/i, '').trim();
      } else if (/^(qq音乐|qq)\s*/i.test(query)) {
        preferredSource = 'qqmusic';
        query = query.replace(/^(qq音乐|qq)/i, '').trim();
      } else if (/^folia\s*/i.test(query)) {
        preferredSource = 'folia';
        query = query.replace(/^folia/i, '').trim();
      } else if (query.startsWith('B站') || query.startsWith('b站') || query.toLowerCase().startsWith('bili')) {
        preferredSource = 'bilibili';
        query = query.replace(/^(B站|b站|bili)/i, '').trim();
      }

      if (!query) {
        const note = `用法：${prefix} 歌名 / BV号 / 网易云或QQ音乐链接`;
        this.pushDanmakuEvent(room, {
          id: `dm-${crypto.randomUUID()}`,
          type: 'command',
          username,
          uid,
          guardLevel,
          content,
          resultNote: note,
          accepted: false,
          timestamp: Date.now(),
        });
        return { handled: true, resultNote: note };
      }

      const authCtx = this.getProviderAuthContext(room.state.roomCode);
      let results: SearchResultItem[] = [];
      let searchErrorNote = '';
      try {
        results = await searchAndRankTracks(query, authCtx, {
          preferredSource,
          enabledLocalSources: rules.enabledLocalSources,
          sourcePriority: rules.sourcePriority,
          bilibiliMode: rules.bilibiliSourceMode,
          mergeResults: rules.mergeSearchResults,
          preferOriginal: rules.preferOriginalVersion,
          limit: 6,
        });
      } catch (err) {
        searchErrorNote = err instanceof Error ? err.message : '音源检索失败';
      }

      // If auto search returned nothing because local sources are empty, and Folia takeover is active, try Folia catalog cleanly
      if (
        results.length === 0 &&
        !searchErrorNote &&
        preferredSource === 'auto' &&
        rules.enabledLocalSources.length === 0 &&
        room.state.foliaBridge.enabled &&
        room.state.foliaBridge.takeoverMode
      ) {
        try {
          results = await searchAndRankTracks(query, authCtx, {
            preferredSource: 'folia',
            enabledLocalSources: rules.enabledLocalSources,
            sourcePriority: rules.sourcePriority,
            bilibiliMode: rules.bilibiliSourceMode,
            limit: 6,
          });
        } catch (err) {
          searchErrorNote = err instanceof Error ? err.message : 'Folia 曲库搜索失败';
        }
      }

      if (results.length === 0) {
        const note = searchErrorNote || `未搜索到「${query}」相关音源`;
        this.pushDanmakuEvent(room, {
          id: `dm-${crypto.randomUUID()}`,
          type: 'command',
          username,
          uid,
          guardLevel,
          content,
          resultNote: note,
          accepted: false,
          timestamp: Date.now(),
        });
        return { handled: true, resultNote: note };
      }

      const enqueueRes = await this.enqueueTrack(room.state.roomCode, results[0], {
        name: username,
        uid,
        guardLevel,
      });

      this.pushDanmakuEvent(room, {
        id: `dm-${crypto.randomUUID()}`,
        type: 'command',
        username,
        uid,
        guardLevel,
        content,
        resultNote: enqueueRes.message,
        accepted: enqueueRes.ok,
        timestamp: Date.now(),
      });
      return { handled: true, resultNote: enqueueRes.message };
    }

    // 2. Skip command (切歌)
    if (content === rules.skipCommand.trim()) {
      if (room.state.foliaBridge.takeoverMode && !room.state.foliaBridge.allowDanmakuControl) {
        const note = '主播已关闭 Folia 接管模式下的弹幕切歌权限';
        this.pushDanmakuEvent(room, {
          id: `dm-${crypto.randomUUID()}`,
          type: 'command',
          username,
          uid,
          guardLevel,
          content,
          resultNote: note,
          accepted: false,
          timestamp: Date.now(),
        });
        return { handled: true, resultNote: note };
      }

      const current = room.state.playback.currentTrack;
      const isRequester =
        current && ((uid && current.requesterUid === uid) || current.requesterName === username);
      if (current && ((rules.allowRequesterSkip && isRequester) || guardLevel > 0)) {
        await this.playNext(room.state.roomCode);
        const note = `已切歌（跳过《${current.title}》）`;
        this.pushDanmakuEvent(room, {
          id: `dm-${crypto.randomUUID()}`,
          type: 'command',
          username,
          uid,
          guardLevel,
          content,
          resultNote: note,
          accepted: true,
          timestamp: Date.now(),
        });
        return { handled: true, resultNote: note };
      }
      const note = '仅点歌本人或大航海舰长可执行切歌';
      this.pushDanmakuEvent(room, {
        id: `dm-${crypto.randomUUID()}`,
        type: 'command',
        username,
        uid,
        guardLevel,
        content,
        resultNote: note,
        accepted: false,
        timestamp: Date.now(),
      });
      return { handled: true, resultNote: note };
    }

    // 3. Withdraw command (撤回)
    if (content === rules.withdrawCommand.trim()) {
      const userKey = uid || username;
      const idx = [...room.state.queue]
        .reverse()
        .findIndex((t) => (t.requesterUid || t.requesterName) === userKey);
      if (idx !== -1) {
        const realIdx = room.state.queue.length - 1 - idx;
        const [removed] = room.state.queue.splice(realIdx, 1);
        this.schedulePersist();
        this.broadcastQueueUpdate(room);
        const note = `已撤回《${removed.title}》`;
        this.pushDanmakuEvent(room, {
          id: `dm-${crypto.randomUUID()}`,
          type: 'command',
          username,
          uid,
          guardLevel,
          content,
          resultNote: note,
          accepted: true,
          timestamp: Date.now(),
        });
        return { handled: true, resultNote: note };
      }
      const note = '队列中没有你点播的歌曲';
      this.pushDanmakuEvent(room, {
        id: `dm-${crypto.randomUUID()}`,
        type: 'command',
        username,
        uid,
        guardLevel,
        content,
        resultNote: note,
        accepted: false,
        timestamp: Date.now(),
      });
      return { handled: true, resultNote: note };
    }

    // 4. Pin command (置顶 - guards only)
    if (content === rules.pinCommand.trim()) {
      if (guardLevel > 0) {
        const userKey = uid || username;
        const found = room.state.queue.find((t) => (t.requesterUid || t.requesterName) === userKey);
        if (found) {
          this.mutateQueue(room.state.roomCode, 'pin', found.id);
          const note = `舰长特权已置顶《${found.title}》`;
          this.pushDanmakuEvent(room, {
            id: `dm-${crypto.randomUUID()}`,
            type: 'command',
            username,
            uid,
            guardLevel,
            content,
            resultNote: note,
            accepted: true,
            timestamp: Date.now(),
          });
          return { handled: true, resultNote: note };
        }
      }
    }

    // Non-command danmaku: only capture if keyword filter is disabled or content contains a configured keyword
    if (rules.danmakuKeywordFilterOnly && !this.matchesCaptureKeywords(room, content)) {
      return { handled: false, resultNote: '弹幕未包含关键词，已自动过滤' };
    }

    this.pushDanmakuEvent(room, {
      id: `dm-${crypto.randomUUID()}`,
      type: 'danmaku',
      username,
      uid,
      guardLevel,
      content,
      timestamp: Date.now(),
    });
    return { handled: false };
  }

  handleIncomingGift(
    roomOrCode: ActiveRoom | string,
    username: string,
    uid: string | undefined,
    giftName: string,
    num: number,
    totalCoinYuan: number,
  ): void {
    const room = typeof roomOrCode === 'string' ? this.getOrCreateRoom(roomOrCode) : roomOrCode;
    const threshold = room.state.rules.giftPinThresholdCoin;
    let resultNote: string | undefined;
    let accepted = false;

    if (threshold > 0 && totalCoinYuan >= threshold) {
      const userKey = uid || username;
      const target = room.state.queue.find((t) => (t.requesterUid || t.requesterName) === userKey);
      if (target) {
        this.mutateQueue(room.state.roomCode, 'pin', target.id);
        resultNote = `触发礼物插队规则，已自动置顶《${target.title}》`;
        accepted = true;
      } else {
        resultNote = `已达到 ¥${threshold} 插队门槛（队列暂无该用户歌曲）`;
      }
    }

    this.pushDanmakuEvent(room, {
      id: `gift-${crypto.randomUUID()}`,
      type: 'gift',
      username,
      uid,
      content: `投喂 ${giftName} × ${num}${totalCoinYuan > 0 ? `（¥${totalCoinYuan.toFixed(1)}）` : ''}`,
      resultNote,
      accepted,
      timestamp: Date.now(),
    });
  }
}
