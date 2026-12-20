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
  loadEncryptedVault,
  saveEncryptedVault,
} from './credentialVault.ts';
import {
  DEFAULT_FOLIA_BASE_URL,
  type FoliaConnectionCheckResult,
  buildFoliaSongRef,
  checkFoliaStageConnection,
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

export interface RoomManagerOptions {
  dataDir?: string;
  skipStartupBackgroundTasks?: boolean;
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

  const sourcePriority = sanitizeLocalPriority(rawInput.sourcePriority);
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

export function migrateLegacyTrack(track: MediaTrack): MediaTrack {
  if (track.source === 'kugou') {
    return {
      ...track,
      retiredSource: true,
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

  constructor(options: RoomManagerOptions = {}) {
    this.dataDir = options.dataDir
      ? path.resolve(options.dataDir)
      : process.env.SYNCBEAT_DATA_DIR
        ? path.resolve(process.env.SYNCBEAT_DATA_DIR)
        : path.resolve(process.cwd(), 'data');
    this.storePath = path.resolve(this.dataDir, 'rooms.json');
    this.backupV1Path = path.resolve(this.dataDir, 'rooms.backup-v1.json');
    this.skipStartupBackgroundTasks = Boolean(options.skipStartupBackgroundTasks);
    this.loadPersistedRooms();
  }

  getDataDir(): string {
    return this.dataDir;
  }

  private loadPersistedRooms(): void {
    try {
      const vault = loadEncryptedVault(this.dataDir);
      if (vault.lastActiveRoomCode) {
        this.lastActiveRoomCode = sanitizeRoomCode(vault.lastActiveRoomCode);
      }
      if (!fs.existsSync(this.storePath)) return;
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, PersistedRoomSnapshot>;
      const snapshots = Object.values(parsed).filter((s) => Boolean(s?.roomCode));
      const needsV1Backup = snapshots.some((s) => s.schemaVersion !== 2);

      // Write one-time backup before migrating v1 rooms.json so rollback is always safe
      if (needsV1Backup && !fs.existsSync(this.backupV1Path)) {
        try {
          if (this.backupV1Path.startsWith(this.dataDir + path.sep)) {
            fs.writeFileSync(this.backupV1Path, raw, 'utf8');
          }
        } catch {
          // non-fatal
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

      if (needsV1Backup && snapshots.length > 0) {
        this.savePersistedRooms();
      }
    } catch {
      // start fresh if store is empty or unreadable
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
        };
      }
      const payload = JSON.stringify(out, null, 2);
      const tmpPath = `${this.storePath}.tmp`;
      try {
        fs.writeFileSync(tmpPath, payload, 'utf8');
        fs.renameSync(tmpPath, this.storePath);
      } catch {
        fs.writeFileSync(this.storePath, payload, 'utf8');
      }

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
        volume: 0.8,
        muted: false,
        preferVideoMode: false,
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
      foliaMonitor: new FoliaPlayerMonitor({
        roomCode,
        onStateChange: (update) => {
          this.handleFoliaMonitorUpdate(room, update);
        },
        onManagedTrackEnded: (endedTrackId) => {
          void this.handleManagedFoliaTrackEnded(room, endedTrackId);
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
    const { requesterUid: _uid, alternateCandidates: _alts, ...safeTrack } = track;
    return safeTrack;
  }

  private redactPlaybackForPublic(playback: RoomState['playback']): RoomState['playback'] {
    return {
      ...playback,
      currentTrack: playback.currentTrack ? this.redactTrackForPublic(playback.currentTrack) : null,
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
      bilibili: room.secrets.bilibiliCookie,
      netease: room.secrets.neteaseCookie,
      qqmusic: room.secrets.qqmusicCookie,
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
    room.secrets.bilibiliCookie = undefined;
    room.state.accounts.bilibili = { loggedIn: false };
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  setNetEaseSession(rawCode: string, cookieString: string, profile: AccountProfile): RoomState {
    const room = this.getOrCreateRoom(rawCode);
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
    room.secrets.neteaseCookie = undefined;
    room.state.accounts.netease = { loggedIn: false };
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  setQQMusicSession(rawCode: string, cookieString: string, profile: AccountProfile): RoomState {
    const room = this.getOrCreateRoom(rawCode);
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
      tasks.push(
        verifyBilibiliCookieDetailed(room.secrets.bilibiliCookie).then((res) => {
          if (!room.secrets.bilibiliCookie) return;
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
      tasks.push(
        verifyNetEaseCookieDetailed(room.secrets.neteaseCookie).then((res) => {
          if (!room.secrets.neteaseCookie) return;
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
      tasks.push(
        verifyQQMusicCookieDetailed(room.secrets.qqmusicCookie).then((res) => {
          if (!room.secrets.qqmusicCookie) return;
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

  private handleFoliaMonitorUpdate(room: ActiveRoom, update: FoliaMonitorStateUpdate): void {
    const snap = update.snapshot;
    const currentFoliaTitle = snap?.current?.title
      ? snap.current.artist
        ? `${snap.current.title} - ${snap.current.artist}`
        : snap.current.title
      : undefined;
    const currentPosSec = snap ? Math.max(0, Math.floor(estimateFoliaPositionMs(snap, Date.now()) / 1000)) : undefined;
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
      lastCheckedAt: Date.now(),
    };

    // Synchronize inbound Folia state to local playback ONLY in Folia takeover mode
    let playbackUpdated = false;
    if (room.state.playback.playbackEngine === 'folia' && room.state.playback.currentTrack) {
      if (snap && room.state.playback.externalPlaybackStarted) {
        const estPosMs = estimateFoliaPositionMs(snap, Date.now());
        const nextDurationSec =
          snap.durationMs > 0
            ? Math.round(snap.durationMs / 1000)
            : room.state.playback.foliaDurationSec || room.state.playback.currentTrack.durationSec;
        if (nextDurationSec > 0 && room.state.playback.currentTrack.durationSec <= 0) {
          room.state.playback.currentTrack.durationSec = nextDurationSec;
        }
        room.state.playback = {
          ...room.state.playback,
          isPlaying: snap.playerState === 'PLAYING',
          positionSec: Math.max(0, Math.floor(estPosMs / 1000)),
          updatedAt: Date.now(),
          foliaPlayerState: snap.playerState,
          foliaPlaybackContext: snap.playbackContext,
          foliaSampledAtMs: snap.sampledAtMs,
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
          updatedAt: Date.now(),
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

    if (cfg.clearToken) {
      room.secrets.foliaToken = undefined;
    } else if (typeof cfg.token === 'string' && cfg.token.trim()) {
      room.secrets.foliaToken = cfg.token.trim().slice(0, 512);
    }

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

    // Single-output mode switch protection:
    // Switching Folia -> Local: pause Vespertide-managed Folia track first and confirm before releasing takeover
    if (prevTakeover && !nextTakeover) {
      const managedActive =
        room.foliaMonitor.hasManagedTrack() &&
        room.state.playback.playbackEngine === 'folia' &&
        room.state.playback.isPlaying &&
        room.state.foliaBridge.connected;

      if (managedActive) {
        const pauseRes = await sendFoliaStageControl(
          'pause',
          room.state.foliaBridge.baseUrl,
          room.secrets.foliaToken,
          { capabilities: room.state.playback.foliaControlCapabilities },
        );
        if (!pauseRes.ok && pauseRes.errorKind !== 'network') {
          // Verify whether Folia is already paused/idle before rejecting switch
          const verifyStatus = await getFoliaPlayerStatus(
            room.state.foliaBridge.baseUrl,
            room.secrets.foliaToken,
          );
          if (verifyStatus.ok && verifyStatus.snapshot?.playerState === 'PLAYING') {
            throw new Error(
              '无法确认暂停 Folia 正在播放的曲目，为避免双端同时出声已取消切换，请先手动暂停 Folia 后重试。',
            );
          }
        }
      }
      room.activationSeq += 1;
      room.foliaMonitor.clearManagedTrack();
      room.state.playback = {
        ...room.state.playback,
        isPlaying: false,
        playbackEngine: 'local',
        externalPlaybackStarted: undefined,
        resolvedStreamUrl: undefined,
        resolvedEmbedUrl: undefined,
        updatedAt: Date.now(),
      };
    }

    // Switching Local -> Folia Takeover: immediately stop/clear local audio output
    if (!prevTakeover && nextTakeover) {
      room.activationSeq += 1;
      room.handledErrorTrackId = null;
      room.state.playback = {
        ...room.state.playback,
        isPlaying: false,
        playbackEngine: 'folia',
        resolvedStreamUrl: undefined,
        resolvedEmbedUrl: undefined,
        externalPlaybackStarted: false,
        streamWarning: undefined,
        playbackError: undefined,
        updatedAt: Date.now(),
      };
    }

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
    if (!detected.baseUrl) {
      return {
        ok: false,
        found: false,
        connected: false,
        connectionState: room.state.foliaBridge.connectionState,
        hasToken: Boolean(room.secrets.foliaToken),
        message: detected.error || '未检测到可用的本机 Folia Stage 配置',
        state: room.state,
      };
    }

    // Save detected address and token strictly on Node.js backend (NEVER return raw token to frontend)
    if (detected.token) {
      room.secrets.foliaToken = detected.token;
    }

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
        detected.error ||
        '已检测到本机 Folia Stage 配置',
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
      const itemTrackKey =
        item.source === 'folia'
          ? item.foliaSongRef || `${item.foliaProvider || item.extraId || ''}:${item.sourceId}`
          : item.sourceId;
      const duplicateInQueue = room.state.queue.some((t) => {
        if (t.source !== item.source) return false;
        if (t.source === 'folia') {
          const existingKey =
            t.foliaSongRef || `${t.foliaProvider || t.extraId || ''}:${t.sourceId}`;
          return existingKey === itemTrackKey;
        }
        return t.sourceId === item.sourceId;
      });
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

    if (item.source === 'kugou') {
      return { ok: false, message: '酷狗音源已下架，请改点其他平台曲目' };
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
        current.source === track.source &&
        (track.source === 'folia'
          ? (current.foliaSongRef || `${current.foliaProvider || current.extraId || ''}:${current.sourceId}`) ===
            (track.foliaSongRef || `${track.foliaProvider || track.extraId || ''}:${track.sourceId}`)
          : current.sourceId === track.sourceId),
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

    const totalAvailable =
      room.state.queue.length +
      (room.state.rules.idleAutoPlay ? room.state.idlePlaylist.length : 0);
    const skipBudget =
      typeof options?.skipBudget === 'number'
        ? options.skipBudget
        : Math.max(0, totalAvailable - 1);

    let nextTrack = room.state.queue.shift() || null;

    if (!nextTrack && room.state.rules.idleAutoPlay && room.state.idlePlaylist.length > 0) {
      const nextIdle = room.state.idlePlaylist.shift()!;
      room.state.idlePlaylist.push(nextIdle);
      nextTrack = { ...nextIdle, id: `idle-${Date.now()}-${Math.floor(Math.random() * 1000)}`, isIdleTrack: true };
    }

    if (!nextTrack) {
      room.activationSeq += 1;
      room.handledErrorTrackId = null;
      room.triedFailoverKeys.clear();
      room.foliaMonitor.clearManagedTrack();
      room.state.playback = {
        ...room.state.playback,
        currentTrack: null,
        isPlaying: false,
        positionSec: 0,
        updatedAt: Date.now(),
        resolvedStreamUrl: undefined,
        resolvedEmbedUrl: undefined,
        streamWarning: undefined,
        playbackEngine: room.state.foliaBridge.takeoverMode ? 'folia' : 'local',
        externalPlaybackStarted: undefined,
        playbackError: undefined,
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
    const [picked] = room.state.queue.splice(idx, 1);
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
    await this.activateTrack(room, current, 0);
    return room.state;
  }

  async retryFailedTrack(rawCode: string, recordId: string): Promise<RoomState> {
    const room = this.getOrCreateRoom(rawCode);
    const idx = room.state.failedTracks.findIndex((r) => r.id === recordId);
    if (idx === -1) return room.state;
    const [rec] = room.state.failedTracks.splice(idx, 1);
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
    if (replacement.source === 'kugou') {
      throw new Error('酷狗音源已下架，请选择其他平台曲目');
    }
    const existing = list[idx];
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
      coverUrl: replacement.coverUrl || existing.coverUrl,
      durationSec: replacement.durationSec || existing.durationSec,
      directUrl: replacement.directUrl,
      embedUrl: replacement.embedUrl,
      versionTag: replacement.versionTag,
      alternateCandidates: replacement.alternateCandidates,
      retiredSource: false,
      matchedFoliaSongRef: undefined,
      matchedFoliaProvider: undefined,
      matchedFoliaTitle: undefined,
    };
    if (listType === 'idle') {
      room.idleCustomized = true;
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
    room.triedFailoverKeys = new Set([`${track.source}:${track.sourceId}`]);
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
          playbackError: errMsg,
          streamWarning: errMsg,
          foliaPlayerState: 'IDLE',
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      const pushed = await triggerFoliaStagePlay(
        track,
        room.state.foliaBridge.baseUrl,
        room.secrets.foliaToken,
      );
      if (room.activationSeq !== gen) return;

      if (pushed.ok) {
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

        const statusRes = await getFoliaPlayerStatus(
          room.state.foliaBridge.baseUrl,
          room.secrets.foliaToken,
        );
        if (room.activationSeq !== gen) return;

        const snap = statusRes.ok ? statusRes.snapshot ?? null : null;
        const durationSec =
          snap && snap.durationMs > 0
            ? Math.round(snap.durationMs / 1000)
            : track.durationSec || 0;
        if (durationSec > 0 && track.durationSec <= 0) {
          track.durationSec = durationSec;
        }
        const positionSec = snap ? Math.max(0, Math.floor(snap.positionMs / 1000)) : 0;
        const confirmedPlaying = snap ? snap.playerState !== 'PAUSED' : true;
        const foliaState = snap?.playerState === 'PAUSED' ? 'PAUSED' : 'PLAYING';

        room.state.foliaBridge = {
          ...room.state.foliaBridge,
          connected: true,
          connectionState: 'connected',
          lastErrorCode: undefined,
          currentFoliaTitle: `${track.title}${track.artist ? ` - ${track.artist}` : ''}`,
          currentPositionSec: positionSec,
          currentDurationSec: durationSec,
          playerState: foliaState,
          playbackContext: snap?.playbackContext,
          controlCapabilities: snap?.controlCapabilities,
          statusMessage: `Folia 正在播放：${track.title}`,
          lastCheckedAt: Date.now(),
        };

        room.state.playback = {
          ...room.state.playback,
          currentTrack: track,
          isPlaying: confirmedPlaying,
          positionSec,
          updatedAt: Date.now(),
          resolvedStreamUrl: undefined,
          resolvedMediaKind: 'audio',
          resolvedEmbedUrl: undefined,
          streamWarning: undefined,
          playbackEngine: 'folia',
          externalPlaybackStarted: true,
          playbackError: undefined,
          foliaPlayerState: foliaState,
          foliaPlaybackContext: snap?.playbackContext,
          foliaSampledAtMs: snap?.sampledAtMs ?? Date.now(),
          foliaDurationSec: durationSec,
          foliaControlCapabilities: snap?.controlCapabilities,
        };

        room.foliaMonitor.setManagedTrack({
          trackId: track.id,
          songRef: canonicalRef,
          title: track.title,
          durationSec,
          initialSnapshot: snap,
        });

        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // Folia playback failed — distinguish Global Outage vs Single-Track Failure (Strategy A)
      const isGlobalOutage =
        pushed.errorKind === 'auth' ||
        pushed.errorKind === 'network' ||
        pushed.errorKind === 'timeout' ||
        pushed.errorCode === 'UNAUTHORIZED' ||
        pushed.errorCode === 'STAGE_API_NOT_READY' ||
        pushed.errorCode === 'INVALID_BASE_URL';

      if (isGlobalOutage) {
        if (pushed.errorKind === 'auth' || pushed.errorCode === 'UNAUTHORIZED') {
          room.state.foliaBridge.connected = false;
          room.state.foliaBridge.connectionState = 'auth_failed';
        } else {
          room.state.foliaBridge.connected = false;
          room.state.foliaBridge.connectionState = 'unavailable';
        }
        room.state.foliaBridge.lastErrorCode = pushed.errorCode;
        room.state.foliaBridge.statusMessage = pushed.message;

        // Global outage: preserve currentTrack AND entire queue, do NOT auto-skip, do NOT fallback to local!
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
          playbackError: pushed.message,
          foliaPlayerState: 'IDLE',
          foliaSampledAtMs: undefined,
          foliaDurationSec: track.durationSec || 0,
        };
        this.schedulePersist();
        this.broadcastRoomState(room);
        return;
      }

      // Single-track failure (unmatched, unsupported, retired, HTTP 400):
      // 1. Record in failedTracks (allow manual retry)
      // 2. NEVER fallback to local output
      // 3. Auto-skip ONCE to next track if remaining budget & tracks exist; stop cleanly if none left
      this.recordFailedTrack(room, track, 'folia', pushed.message, pushed.errorCode);
      room.state.foliaBridge.lastErrorCode = pushed.errorCode;
      room.state.foliaBridge.statusMessage = `《${track.title}》无法在 Folia 播放：${pushed.message}`;

      const hasMoreCandidates =
        room.state.queue.length > 0 ||
        (room.state.rules.idleAutoPlay && room.state.idlePlaylist.length > 0);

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
        playbackError: msg,
        streamWarning: msg,
      };
      this.schedulePersist();
      this.broadcastRoomState(room);
      return;
    }

    if (track.source === 'kugou') {
      track.retiredSource = true;
      const msg = '音源已下架，可重新匹配';
      this.recordFailedTrack(room, track, 'local', msg, 'RETIRED_SOURCE');
      const hasMoreCandidates =
        room.state.queue.length > 0 ||
        (room.state.rules.idleAutoPlay && room.state.idlePlaylist.length > 0);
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
    });

    if (room.activationSeq !== gen) return;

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
    const failReason = resolved.playbackError || resolved.warning || '当前曲目及备用音源均不可播放';
    this.recordFailedTrack(room, track, 'local', failReason);

    const hasMoreCandidates =
      room.state.queue.length > 0 ||
      (room.state.rules.idleAutoPlay && room.state.idlePlaylist.length > 0);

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
   * Guarded by handledErrorTrackId & activationSeq so it never causes duplicate failover or infinite loops,
   * and strictly ignored while Folia takeover mode is active.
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
    if (rules.localPlaybackPolicy.enableFailover) {
      const authCtx = this.getProviderAuthContext(room.state.roomCode);
      const failover = await resolveLocalTrackWithPolicy(current, authCtx, {
        preferVideoMode: room.state.playback.preferVideoMode,
        bilibiliMode: rules.bilibiliSourceMode,
        enabledLocalSources: rules.enabledLocalSources,
        sourcePriority: rules.sourcePriority,
        policy: rules.localPlaybackPolicy,
        excludeKeys: room.triedFailoverKeys,
      });

      if (room.activationSeq !== gen) {
        return { ok: false, recovered: false, skipped: false, state: room.state };
      }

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
        // Allow one more error guard if the newly switched stream itself fails later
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

    const reason = detail || '浏览器音频/视频流加载失败，且无可用备用音源';
    this.recordFailedTrack(room, current, 'local', reason);

    const hasMoreCandidates =
      room.state.queue.length > 0 ||
      (rules.idleAutoPlay && room.state.idlePlaylist.length > 0);
    if (rules.localPlaybackPolicy.skipWhenAllFailed && hasMoreCandidates) {
      const nextState = await this.playNext(room.state.roomCode);
      return { ok: true, recovered: false, skipped: true, state: nextState };
    }

    room.state.playback = {
      ...room.state.playback,
      isPlaying: false,
      resolvedStreamUrl: undefined,
      resolvedEmbedUrl: undefined,
      playbackError: reason,
      streamWarning: reason,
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

    // If a Folia track failed to start and user hits Play, retry activating it
    if (
      fromUser &&
      isFoliaEngine &&
      currentTrack &&
      room.state.playback.externalPlaybackStarted === false &&
      patch.isPlaying === true
    ) {
      await this.activateTrack(room, currentTrack, 0);
      return room.state;
    }

    const modeChanged =
      !isFoliaEngine &&
      typeof patch.preferVideoMode === 'boolean' &&
      patch.preferVideoMode !== room.state.playback.preferVideoMode;
    const playStateChanged =
      typeof patch.isPlaying === 'boolean' &&
      patch.isPlaying !== room.state.playback.isPlaying;
    const explicitUserSeek =
      fromUser &&
      !isProgressHeartbeat &&
      typeof patch.positionSec === 'number' &&
      Number.isFinite(patch.positionSec);

    // Handle outbound Folia 0.8.4 control commands ONLY in Folia takeover mode on user actions
    if (fromUser && room.state.foliaBridge.enabled && isFoliaEngine) {
      const caps =
        room.state.playback.foliaControlCapabilities || room.state.foliaBridge.controlCapabilities;

      if (playStateChanged && typeof patch.isPlaying === 'boolean') {
        const action = patch.isPlaying ? 'resume' : 'pause';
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
        room.state.playback.foliaPlayerState = patch.isPlaying ? 'PLAYING' : 'PAUSED';
        room.state.playback.foliaSampledAtMs = Date.now();
        room.state.playback.playbackError = undefined;
        room.state.playback.streamWarning = undefined;
      }

      if (explicitUserSeek && typeof patch.positionSec === 'number') {
        const clampedSec = Math.max(0, patch.positionSec);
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
        room.state.playback.foliaSampledAtMs = Date.now();
        room.state.playback.playbackError = undefined;
        room.state.playback.streamWarning = undefined;
      }
    }

    room.state.playback = {
      ...room.state.playback,
      ...(typeof patch.isPlaying === 'boolean' ? { isPlaying: patch.isPlaying } : {}),
      ...(typeof patch.positionSec === 'number'
        ? { positionSec: Math.max(0, patch.positionSec) }
        : {}),
      ...(typeof patch.volume === 'number'
        ? { volume: Math.min(1, Math.max(0, patch.volume)) }
        : {}),
      ...(typeof patch.muted === 'boolean' ? { muted: patch.muted } : {}),
      ...(typeof patch.preferVideoMode === 'boolean'
        ? { preferVideoMode: patch.preferVideoMode }
        : {}),
      updatedAt: Date.now(),
    };

    // Re-resolve current track if user switched between Audio and Video mode (local playback only)
    if (modeChanged && room.state.playback.currentTrack) {
      const current = room.state.playback.currentTrack;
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
    const MAX_IDLE_TRACKS = 100;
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
      .slice(0, 100)
      .map((t, index) => ({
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
          t.source === 'direct'
            ? t.source
            : 'netease',
        mediaKind: t.mediaKind === 'video' ? 'video' : 'audio',
        title: String(t.title).slice(0, 120),
        artist: String(t.artist || '未知歌手').slice(0, 80),
        album: typeof t.album === 'string' ? t.album.slice(0, 80) : undefined,
        coverUrl: typeof t.coverUrl === 'string' ? t.coverUrl : '',
        durationSec: typeof t.durationSec === 'number' && Number.isFinite(t.durationSec) ? Math.max(0, t.durationSec) : 0,
        requesterName: '空闲歌单',
        addedAt: typeof t.addedAt === 'number' ? t.addedAt : Date.now(),
        isIdleTrack: true,
        directUrl: typeof t.directUrl === 'string' ? t.directUrl : undefined,
        embedUrl: typeof t.embedUrl === 'string' ? t.embedUrl : undefined,
      }));
    room.state.idlePlaylist = sanitized;
    room.idleCustomized = true;
    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
  }

  exportPortableConfig(rawCode: string): PortableRoomConfig {
    const room = this.getOrCreateRoom(rawCode);
    // Strictly exclude ALL secrets: cookies, Folia Token, vault keys, passcodes, identity codes
    const foliaPreferences: PortableFoliaPreferences = {
      enabled: room.state.foliaBridge.enabled,
      baseUrl: room.state.foliaBridge.baseUrl,
      takeoverMode: room.state.foliaBridge.takeoverMode,
      autoConnectOnStartup: room.state.foliaBridge.autoConnectOnStartup,
      autoReconnect: room.state.foliaBridge.autoReconnect,
      allowDanmakuControl: room.state.foliaBridge.allowDanmakuControl,
    };
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      roomName: room.state.roomName,
      bilibiliRoomId: room.state.liveBridge.bilibiliRoomId,
      rules: room.state.rules,
      overlay: room.state.overlay,
      idlePlaylist: room.state.idlePlaylist,
      foliaPreferences,
      playbackPreferences: {
        volume: room.state.playback.volume,
        preferVideoMode: room.state.playback.preferVideoMode,
      },
    };
  }

  previewPortableConfigImport(cfg: unknown): PortableImportPreview {
    const warnings: string[] = [];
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
    const schemaVersion: PortableImportPreview['schemaVersion'] =
      obj.schemaVersion === 2 ? 2 : obj.schemaVersion === 1 ? 1 : 'unknown';

    if (typeof obj.roomName === 'string' && obj.roomName.trim()) {
      sectionsToOverwrite.push('直播台名称');
    }
    if (typeof obj.bilibiliRoomId === 'string') {
      sectionsToOverwrite.push('B站直播间号');
    }
    if (obj.rules && typeof obj.rules === 'object' && !Array.isArray(obj.rules)) {
      sectionsToOverwrite.push('弹幕规则与音源优先级');
      const legacyRules = obj.rules as Partial<RequestRuleConfig>;
      if (
        Array.isArray(legacyRules.enabledSources) &&
        legacyRules.enabledSources.includes('kugou' as ConfigurableMediaSource)
      ) {
        warnings.push('旧版配置包含已下架的酷狗音源，导入时将自动剔除酷狗。');
      }
      const migrated = migrateLegacyRules(legacyRules);
      if (migrated.enabledLocalSources.length === 0) {
        warnings.push('迁移后本地启用音源为空（如旧配置仅启用酷狗或 Folia），导入后不会自动启用其他平台。');
      }
    }
    if (obj.overlay && typeof obj.overlay === 'object' && !Array.isArray(obj.overlay)) {
      sectionsToOverwrite.push('OBS 透明组件样式与布局');
    }

    let idleTrackCount = 0;
    let retiredKugouCount = 0;
    if (Array.isArray(obj.idlePlaylist)) {
      sectionsToOverwrite.push(`空闲歌单（${Math.min(100, obj.idlePlaylist.length)} 首）`);
      idleTrackCount = Math.min(100, obj.idlePlaylist.length);
      retiredKugouCount = obj.idlePlaylist.filter((t) => t?.source === 'kugou').length;
      if (retiredKugouCount > 0) {
        warnings.push(`空闲歌单中包含 ${retiredKugouCount} 首旧酷狗曲目，导入后会保留歌名并标记为「音源已下架，可重新匹配」。`);
      }
    }

    if (obj.foliaPreferences && typeof obj.foliaPreferences === 'object') {
      sectionsToOverwrite.push('Folia 舞台偏好设置（不含 Token）');
    }
    if (obj.playbackPreferences && typeof obj.playbackPreferences === 'object') {
      sectionsToOverwrite.push('本地播放偏好（音量 / 音视频模式）');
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

  importPortableConfig(rawCode: string, cfg: Partial<PortableRoomConfig>): RoomState {
    const preview = this.previewPortableConfigImport(cfg);
    if (!preview.valid) {
      throw new Error(preview.errors[0] || preview.warnings[0] || '无效的配置文件');
    }
    const room = this.getOrCreateRoom(rawCode);

    // Only overwrite sections explicitly present in the imported JSON; missing fields NEVER reset existing preferences
    if (typeof cfg.roomName === 'string' && cfg.roomName.trim()) {
      room.state.roomName = cfg.roomName.trim().slice(0, 48);
    }
    if (cfg.rules && typeof cfg.rules === 'object' && !Array.isArray(cfg.rules)) {
      const migrated = migrateLegacyRules(cfg.rules);
      // Preserve existing v2-only fields if legacy v1 JSON omitted them
      if (cfg.schemaVersion === 1) {
        if (!Array.isArray(cfg.rules.sourcePriority)) {
          migrated.sourcePriority = [...room.state.rules.sourcePriority];
        }
        if (typeof cfg.rules.mergeSearchResults !== 'boolean') {
          migrated.mergeSearchResults = room.state.rules.mergeSearchResults;
        }
        if (typeof cfg.rules.preferOriginalVersion !== 'boolean') {
          migrated.preferOriginalVersion = room.state.rules.preferOriginalVersion;
        }
        if (!cfg.rules.localPlaybackPolicy) {
          migrated.localPlaybackPolicy = {
            ...room.state.rules.localPlaybackPolicy,
            enableFailover:
              typeof cfg.rules.autoVipFallback === 'boolean'
                ? cfg.rules.autoVipFallback
                : room.state.rules.localPlaybackPolicy.enableFailover,
          };
        }
      }
      room.state.rules = migrated;
    }
    if (cfg.overlay && typeof cfg.overlay === 'object' && !Array.isArray(cfg.overlay)) {
      room.state.overlay = { ...room.state.overlay, ...cfg.overlay };
    }
    if (Array.isArray(cfg.idlePlaylist)) {
      room.state.idlePlaylist = cfg.idlePlaylist.slice(0, 100).map(migrateLegacyTrack);
      room.idleCustomized = true;
    }
    if (typeof cfg.bilibiliRoomId === 'string') {
      room.state.liveBridge.bilibiliRoomId = cfg.bilibiliRoomId.replace(/\D/g, '');
    }
    if (cfg.foliaPreferences && typeof cfg.foliaPreferences === 'object') {
      const fp = cfg.foliaPreferences;
      const validUrl = fp.baseUrl ? validateFoliaBaseUrl(fp.baseUrl) : { ok: false, url: undefined };
      room.state.foliaBridge = {
        ...room.state.foliaBridge,
        ...(typeof fp.enabled === 'boolean' ? { enabled: fp.enabled } : {}),
        ...(validUrl.ok && validUrl.url ? { baseUrl: validUrl.url } : {}),
        ...(typeof fp.takeoverMode === 'boolean'
          ? { takeoverMode: Boolean((typeof fp.enabled === 'boolean' ? fp.enabled : room.state.foliaBridge.enabled) && fp.takeoverMode) }
          : {}),
        ...(typeof fp.autoConnectOnStartup === 'boolean'
          ? { autoConnectOnStartup: fp.autoConnectOnStartup }
          : {}),
        ...(typeof fp.autoReconnect === 'boolean' ? { autoReconnect: fp.autoReconnect } : {}),
        ...(typeof fp.allowDanmakuControl === 'boolean'
          ? { allowDanmakuControl: fp.allowDanmakuControl }
          : {}),
      };
    }
    if (cfg.playbackPreferences && typeof cfg.playbackPreferences === 'object') {
      if (typeof cfg.playbackPreferences.volume === 'number' && Number.isFinite(cfg.playbackPreferences.volume)) {
        room.state.playback.volume = Math.min(1, Math.max(0, cfg.playbackPreferences.volume));
      }
      if (typeof cfg.playbackPreferences.preferVideoMode === 'boolean') {
        room.state.playback.preferVideoMode = cfg.playbackPreferences.preferVideoMode;
      }
    }

    this.flushPersist();
    this.broadcastRoomState(room);
    return room.state;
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
