import WebSocket from 'ws';
import type {
  FoliaConnectionState,
  FoliaControlCapabilities,
  FoliaPlayerState,
} from '../src/types.ts';
import {
  type FoliaCurrentTrackInfo,
  type FoliaPlayerSnapshot,
  checkFoliaStageConnection,
  getFoliaPlayerStatus,
  getFoliaPlayerTime,
  normalizeFoliaPlayerState,
  parseFoliaCapabilities,
  parseFoliaCurrentTrack,
  toFoliaWsUrl,
  validateFoliaBaseUrl,
} from './foliaBridge.ts';

const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];
const DEFAULT_TIME_POLL_MS = 4000;
const DEFAULT_HTTP_FALLBACK_POLL_MS = 5000;

/**
 * Coordinates multi-room setups pointing at the same local Folia instance:
 * only the room that most recently claimed active Folia playback will drive auto-advance.
 */
const foliaInstanceOwners = new Map<string, string>();

export function claimFoliaInstanceOwnership(baseUrl: string, roomCode: string): void {
  const check = validateFoliaBaseUrl(baseUrl);
  if (check.ok && check.url) {
    foliaInstanceOwners.set(check.url, roomCode);
  }
}

export function releaseFoliaInstanceOwnership(baseUrl: string, roomCode: string): void {
  const check = validateFoliaBaseUrl(baseUrl);
  if (check.ok && check.url && foliaInstanceOwners.get(check.url) === roomCode) {
    foliaInstanceOwners.delete(check.url);
  }
}

export function isFoliaInstanceOwner(baseUrl: string, roomCode: string): boolean {
  const check = validateFoliaBaseUrl(baseUrl);
  if (!check.ok || !check.url) return false;
  const owner = foliaInstanceOwners.get(check.url);
  return !owner || owner === roomCode;
}

export interface FoliaMonitorStateUpdate {
  connected: boolean;
  connectionState: FoliaConnectionState;
  wsConnected: boolean;
  statusMessage?: string;
  lastErrorCode?: string;
  snapshot: FoliaPlayerSnapshot | null;
}

export interface ManagedFoliaTrack {
  trackId: string;
  songRef: string;
  title: string;
  durationMs: number;
  startedAtMs: number;
  observedPlaying: boolean;
  confirmed: boolean;
  detached: boolean;
  playbackContext?: string;
  maxObservedPositionMs: number;
  lastObservedState: FoliaPlayerState;
}

export interface FoliaPlayerMonitorOptions {
  roomCode: string;
  onStateChange: (update: FoliaMonitorStateUpdate) => void;
  onManagedTrackEnded: (trackId: string) => void;
  onManagedTrackDetached?: (trackId: string, foreignTrack: FoliaCurrentTrackInfo) => void;
  timePollIntervalMs?: number;
  httpFallbackPollIntervalMs?: number;
}

export function estimateFoliaPositionMs(
  snapshot: Pick<FoliaPlayerSnapshot, 'playerState' | 'positionMs' | 'durationMs' | 'sampledAtMs'>,
  nowMs = Date.now(),
): number {
  const basePos = Math.max(0, Math.round(snapshot.positionMs || 0));
  let estimated = basePos;
  if (snapshot.playerState === 'PLAYING' && snapshot.sampledAtMs > 0) {
    estimated = basePos + Math.max(0, nowMs - snapshot.sampledAtMs);
  }
  if (snapshot.durationMs > 0) {
    return Math.min(snapshot.durationMs, estimated);
  }
  return estimated;
}

export function matchesFoliaSongRef(
  current: FoliaCurrentTrackInfo | null,
  managedSongRef: string,
): boolean {
  if (!current || !managedSongRef) return false;
  const ref = managedSongRef.trim().toLowerCase();
  const colonIdx = ref.indexOf(':');
  const expectedProvider = colonIdx > 0 ? ref.slice(0, colonIdx) : '';
  const expectedId = colonIdx > 0 ? ref.slice(colonIdx + 1) : ref;

  const curId = String(current.id || '').trim().toLowerCase();
  const curSource = String(current.source || '').trim().toLowerCase();
  if (!curId) return false;

  if (curId === ref) return true;
  if (curSource && `${curSource}:${curId}` === ref) return true;
  if (curId === expectedId && (!expectedProvider || !curSource || curSource === expectedProvider)) {
    return true;
  }
  return false;
}

export class FoliaPlayerMonitor {
  private readonly roomCode: string;
  private readonly onStateChange: (update: FoliaMonitorStateUpdate) => void;
  private readonly onManagedTrackEnded: (trackId: string) => void;
  private readonly onManagedTrackDetached?: (trackId: string, foreignTrack: FoliaCurrentTrackInfo) => void;
  private readonly timePollIntervalMs: number;
  private readonly httpFallbackPollIntervalMs: number;

  private active = false;
  private autoReconnect = true;
  private baseUrl = '';
  private token?: string;
  private configSeq = 0;

  private ws: WebSocket | null = null;
  private wsConnected = false;
  private connected = false;
  private connectionState: FoliaConnectionState = 'disabled';
  private statusMessage?: string;
  private lastErrorCode?: string;
  private reconnectAttempt = 0;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private timePollTimer: ReturnType<typeof setInterval> | null = null;
  private httpFallbackTimer: ReturnType<typeof setInterval> | null = null;

  private snapshot: FoliaPlayerSnapshot | null = null;
  private managedTrack: ManagedFoliaTrack | null = null;
  private endedFiredForTrackId: string | null = null;

  constructor(options: FoliaPlayerMonitorOptions) {
    this.roomCode = options.roomCode;
    this.onStateChange = options.onStateChange;
    this.onManagedTrackEnded = options.onManagedTrackEnded;
    this.onManagedTrackDetached = options.onManagedTrackDetached;
    this.timePollIntervalMs = options.timePollIntervalMs ?? DEFAULT_TIME_POLL_MS;
    this.httpFallbackPollIntervalMs =
      options.httpFallbackPollIntervalMs ?? DEFAULT_HTTP_FALLBACK_POLL_MS;
  }

  getSnapshot(): FoliaPlayerSnapshot | null {
    return this.snapshot;
  }

  isActive(): boolean {
    return this.active;
  }

  isWsConnected(): boolean {
    return this.wsConnected;
  }

  getAutoReconnect(): boolean {
    return this.autoReconnect;
  }

  /**
   * Apply autoReconnect toggle immediately to the running monitor (C05)
   * without tearing down a healthy active WebSocket connection.
   */
  setAutoReconnect(enabled: boolean): void {
    this.autoReconnect = Boolean(enabled);
    if (!this.autoReconnect) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (!this.wsConnected) {
        this.stopHttpFallbackPolling();
        if (this.connectionState === 'reconnecting') {
          this.connected = false;
          this.connectionState = 'unavailable';
          this.statusMessage = 'Folia 外部播放器连接已断开（自动重连已关闭）。';
          this.emitState();
        }
      }
    } else if (
      this.active &&
      !this.wsConnected &&
      this.connectionState !== 'auth_failed' &&
      this.connectionState !== 'disabled' &&
      !this.reconnectTimer
    ) {
      const seq = this.configSeq;
      this.scheduleReconnect(seq);
    }
  }

  hasManagedTrack(): boolean {
    return Boolean(this.managedTrack && !this.managedTrack.detached);
  }

  getManagedTrack(): ManagedFoliaTrack | null {
    return this.managedTrack ? { ...this.managedTrack } : null;
  }

  isCurrentSnapshotManaged(): boolean {
    if (!this.managedTrack || this.managedTrack.detached) return false;
    if (!this.snapshot?.current) return false;
    return matchesFoliaSongRef(this.snapshot.current, this.managedTrack.songRef);
  }

  notifyExternalSeek(positionMs: number): void {
    if (!this.managedTrack || this.managedTrack.detached) return;
    const clamped = Math.max(0, Math.round(positionMs));
    this.managedTrack.maxObservedPositionMs = clamped;
    if (this.snapshot) {
      this.snapshot = {
        ...this.snapshot,
        positionMs: clamped,
        sampledAtMs: Date.now(),
        updatedAt: Date.now(),
      };
    }
  }

  setManagedTrack(track: {
    trackId: string;
    songRef: string;
    title: string;
    durationSec?: number;
    initialSnapshot?: FoliaPlayerSnapshot | null;
    confirmed?: boolean;
  }): void {
    const snapMatches = Boolean(
      track.initialSnapshot?.current &&
        matchesFoliaSongRef(track.initialSnapshot.current, track.songRef),
    );
    const durationMs =
      snapMatches && track.initialSnapshot?.durationMs && track.initialSnapshot.durationMs > 0
        ? track.initialSnapshot.durationMs
        : Math.max(0, Math.round((track.durationSec || 0) * 1000));

    const initState: FoliaPlayerState = snapMatches
      ? track.initialSnapshot!.playerState
      : 'IDLE';
    const initPos = snapMatches ? track.initialSnapshot!.positionMs || 0 : 0;
    const observedPlaying = snapMatches && initState === 'PLAYING';
    const isConfirmed =
      typeof track.confirmed === 'boolean'
        ? track.confirmed
        : snapMatches && (initState === 'PLAYING' || initState === 'PAUSED');

    this.managedTrack = {
      trackId: track.trackId,
      songRef: track.songRef,
      title: track.title,
      durationMs,
      startedAtMs: Date.now(),
      observedPlaying,
      confirmed: isConfirmed,
      detached: false,
      playbackContext: snapMatches ? track.initialSnapshot?.playbackContext : undefined,
      maxObservedPositionMs: initPos,
      lastObservedState: initState,
    };
    this.endedFiredForTrackId = null;

    if (this.baseUrl) {
      claimFoliaInstanceOwnership(this.baseUrl, this.roomCode);
    }
    if (track.initialSnapshot) {
      this.snapshot = { ...track.initialSnapshot };
    }
    this.syncTimePollTimer();
  }

  clearManagedTrack(): void {
    this.managedTrack = null;
  }

  /**
   * Configure or restart monitoring for a given Folia endpoint.
   * Releasing any existing WebSocket and timers guarantees no duplicate listeners.
   */
  configure(config: {
    enabled: boolean;
    baseUrl: string;
    token?: string;
    autoReconnect?: boolean;
    initialCheck?: {
      connected: boolean;
      connectionState: FoliaConnectionState;
      statusMessage: string;
      errorCode?: string;
      playerStatus?: FoliaPlayerSnapshot;
    };
  }): void {
    const prevBase = this.baseUrl;
    this.autoReconnect = config.autoReconnect !== false;
    this.teardownConnections();
    this.configSeq += 1;
    const seq = this.configSeq;

    if (!config.enabled) {
      this.active = false;
      this.managedTrack = null;
      if (prevBase) {
        releaseFoliaInstanceOwnership(prevBase, this.roomCode);
      }
      this.baseUrl = '';
      this.token = undefined;
      this.connected = false;
      this.wsConnected = false;
      this.connectionState = 'disabled';
      this.statusMessage = 'Folia Stage 联动已停用';
      this.lastErrorCode = undefined;
      this.snapshot = null;
      this.emitState();
      return;
    }

    const check = validateFoliaBaseUrl(config.baseUrl);
    if (!check.ok || !check.url) {
      this.active = false;
      this.connected = false;
      this.wsConnected = false;
      this.connectionState = 'unavailable';
      this.statusMessage = check.error || 'Folia 地址无效';
      this.lastErrorCode = 'INVALID_BASE_URL';
      this.emitState();
      return;
    }

    if (prevBase && prevBase !== check.url) {
      releaseFoliaInstanceOwnership(prevBase, this.roomCode);
    }

    this.active = true;
    this.baseUrl = check.url;
    this.token = config.token?.trim() || undefined;
    this.reconnectAttempt = 0;

    if (config.initialCheck) {
      this.connected = config.initialCheck.connected;
      this.wsConnected = false;
      this.connectionState = config.initialCheck.connectionState;
      this.statusMessage = config.initialCheck.statusMessage;
      this.lastErrorCode = config.initialCheck.errorCode;
      if (config.initialCheck.playerStatus) {
        this.snapshot = config.initialCheck.playerStatus;
      }
      this.emitState();

      if (config.initialCheck.connected) {
        this.syncTimePollTimer();
        this.openWebSocket(seq);
      } else if (config.initialCheck.connectionState !== 'auth_failed' && this.autoReconnect) {
        this.scheduleReconnect(seq);
      }
      return;
    }

    this.lastErrorCode = undefined;
    this.connectionState = 'waiting';
    this.emitState();

    void this.bootstrapConnection(seq);
  }

  stop(): void {
    this.configSeq += 1;
    this.active = false;
    this.managedTrack = null;
    if (this.baseUrl) {
      releaseFoliaInstanceOwnership(this.baseUrl, this.roomCode);
    }
    this.teardownConnections();
  }

  /**
   * Directly apply a parsed flat WebSocket event payload (also callable in unit tests).
   */
  applyIncomingEvent(raw: Record<string, unknown>): void {
    const eventType = String(raw.event || '').trim().toUpperCase();
    if (!eventType) return;

    const prevSnapshot = this.snapshot;
    const now = Date.now();

    if (eventType === 'STATUS') {
      const current = raw.current === null ? null : parseFoliaCurrentTrack(raw.current);
      const playerState = normalizeFoliaPlayerState(raw.playerState);
      const positionMs =
        typeof raw.positionMs === 'number' && Number.isFinite(raw.positionMs)
          ? Math.max(0, Math.round(raw.positionMs))
          : 0;
      const durationMs =
        typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
          ? Math.max(0, Math.round(raw.durationMs))
          : current?.durationMs || 0;
      const sampledAtMs =
        typeof raw.sampledAtMs === 'number' && Number.isFinite(raw.sampledAtMs)
          ? Math.round(raw.sampledAtMs)
          : now;
      const caps = parseFoliaCapabilities(raw.controlCapabilities);

      this.snapshot = {
        playbackContext:
          typeof raw.playbackContext === 'string'
            ? raw.playbackContext
            : prevSnapshot?.playbackContext,
        current,
        playerState,
        positionMs,
        durationMs,
        sampledAtMs,
        updatedAt:
          typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
            ? Math.round(raw.updatedAt)
            : sampledAtMs,
        controlCapabilities: caps ?? prevSnapshot?.controlCapabilities,
        queue: raw.queue !== undefined ? raw.queue : prevSnapshot?.queue,
      };
      this.handlePostSnapshotMerge(prevSnapshot, this.snapshot);
      return;
    }

    if (eventType === 'TRACK_CHANGED') {
      const hasCurrent = 'current' in raw;
      const nextCurrent = hasCurrent
        ? raw.current === null
          ? null
          : parseFoliaCurrentTrack(raw.current)
        : prevSnapshot?.current ?? null;
      const nextPlayerState =
        raw.playerState !== undefined
          ? normalizeFoliaPlayerState(raw.playerState)
          : prevSnapshot?.playerState ?? 'IDLE';
      const hasPosition = typeof raw.positionMs === 'number' && Number.isFinite(raw.positionMs);
      const hasDuration = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs);
      const nextDuration = hasDuration
        ? Math.max(0, Math.round(raw.durationMs as number))
        : nextCurrent?.durationMs ?? prevSnapshot?.durationMs ?? 0;
      const nextPosition = hasPosition
        ? Math.max(0, Math.round(raw.positionMs as number))
        : prevSnapshot?.positionMs ?? 0;
      const nextSampled =
        typeof raw.sampledAtMs === 'number' && Number.isFinite(raw.sampledAtMs)
          ? Math.round(raw.sampledAtMs)
          : prevSnapshot?.sampledAtMs ?? now;
      const caps = parseFoliaCapabilities(raw.controlCapabilities);

      this.snapshot = {
        playbackContext:
          typeof raw.playbackContext === 'string'
            ? raw.playbackContext
            : prevSnapshot?.playbackContext,
        current: nextCurrent,
        playerState: nextPlayerState,
        positionMs: nextPosition,
        durationMs: nextDuration,
        sampledAtMs: nextSampled,
        updatedAt: now,
        controlCapabilities: caps ?? prevSnapshot?.controlCapabilities,
        queue: prevSnapshot?.queue,
      };
      this.handlePostSnapshotMerge(prevSnapshot, this.snapshot);

      // TRACK_CHANGED may omit timing fields; refresh complete status via HTTP when active
      if ((!hasPosition || !hasDuration) && this.active && this.baseUrl) {
        const seq = this.configSeq;
        void this.refreshStatusOnce(seq);
      }
      return;
    }

    if (eventType === 'PLAYBACK_UPDATED') {
      // Incrementally merge playback & timing fields while preserving existing `current`
      const nextCurrent =
        'current' in raw && raw.current !== undefined
          ? raw.current === null
            ? null
            : parseFoliaCurrentTrack(raw.current)
          : prevSnapshot?.current ?? null;
      const nextPlayerState =
        raw.playerState !== undefined
          ? normalizeFoliaPlayerState(raw.playerState)
          : prevSnapshot?.playerState ?? 'IDLE';
      const nextPosition =
        typeof raw.positionMs === 'number' && Number.isFinite(raw.positionMs)
          ? Math.max(0, Math.round(raw.positionMs))
          : prevSnapshot?.positionMs ?? 0;
      const nextDuration =
        typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
          ? Math.max(0, Math.round(raw.durationMs))
          : prevSnapshot?.durationMs ?? nextCurrent?.durationMs ?? 0;
      const nextSampled =
        typeof raw.sampledAtMs === 'number' && Number.isFinite(raw.sampledAtMs)
          ? Math.round(raw.sampledAtMs)
          : now;
      const caps = parseFoliaCapabilities(raw.controlCapabilities);

      this.snapshot = {
        playbackContext:
          typeof raw.playbackContext === 'string'
            ? raw.playbackContext
            : prevSnapshot?.playbackContext,
        current: nextCurrent,
        playerState: nextPlayerState,
        positionMs: nextPosition,
        durationMs: nextDuration,
        sampledAtMs: nextSampled,
        updatedAt: now,
        controlCapabilities: caps ?? prevSnapshot?.controlCapabilities,
        queue: prevSnapshot?.queue,
      };
      this.handlePostSnapshotMerge(prevSnapshot, this.snapshot);
      return;
    }

    if (eventType === 'QUEUE_UPDATED') {
      // Do not overwrite existing playerState / current / timing fields
      if (!prevSnapshot) {
        this.snapshot = {
          current: null,
          playerState: 'IDLE',
          positionMs: 0,
          durationMs: 0,
          sampledAtMs: now,
          queue: raw.queue,
        };
      } else {
        this.snapshot = {
          ...prevSnapshot,
          ...(raw.queue !== undefined ? { queue: raw.queue } : {}),
          updatedAt: now,
        };
      }
      this.emitState();
    }
  }

  private async bootstrapConnection(seq: number): Promise<void> {
    const check = await checkFoliaStageConnection(this.baseUrl, this.token);
    if (!this.active || seq !== this.configSeq) return;

    if (!check.connected) {
      this.connected = false;
      this.wsConnected = false;
      this.connectionState = check.connectionState;
      this.statusMessage = check.statusMessage;
      this.lastErrorCode = check.errorCode;
      this.emitState();

      // Stop pointless retry loop when Bearer Token is rejected
      if (check.connectionState === 'auth_failed') {
        return;
      }
      this.scheduleReconnect(seq);
      return;
    }

    this.connected = true;
    this.connectionState = 'connected';
    this.statusMessage = check.statusMessage;
    this.lastErrorCode = undefined;
    if (check.playerStatus) {
      const prev = this.snapshot;
      this.snapshot = check.playerStatus;
      this.handlePostSnapshotMerge(prev, this.snapshot);
    } else {
      this.emitState();
    }

    this.openWebSocket(seq);
  }

  private openWebSocket(seq: number): void {
    if (!this.active || seq !== this.configSeq || !this.baseUrl) return;
    this.closeSocketOnly();

    let wsUrl: string;
    try {
      wsUrl = toFoliaWsUrl(this.baseUrl);
    } catch {
      return;
    }

    const headers: Record<string, string> = {};
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, { headers, handshakeTimeout: 5000 });
    } catch {
      this.startHttpFallbackPolling(seq);
      this.scheduleReconnect(seq);
      return;
    }

    this.ws = ws;
    let authRejected = false;

    ws.on('unexpected-response', (_req, res) => {
      if (seq !== this.configSeq || !this.active) return;
      if (res.statusCode === 401 || res.statusCode === 403) {
        authRejected = true;
        this.wsConnected = false;
        this.connected = false;
        this.connectionState = 'auth_failed';
        this.lastErrorCode = 'UNAUTHORIZED';
        this.statusMessage =
          'Folia Bearer Token 校验失败，已停止自动重连，请在 Folia 舞台设置中核对令牌。';
        this.stopAllTimers();
        this.emitState();
      }
    });

    ws.on('open', () => {
      if (seq !== this.configSeq || !this.active) {
        ws.close();
        return;
      }
      this.wsConnected = true;
      this.connected = true;
      this.connectionState = 'connected';
      this.reconnectAttempt = 0;
      this.lastErrorCode = undefined;
      this.stopHttpFallbackPolling();
      this.syncTimePollTimer();
      this.emitState();
    });

    ws.on('message', (rawData) => {
      if (seq !== this.configSeq || !this.active) return;
      try {
        const parsed = JSON.parse(String(rawData)) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          this.applyIncomingEvent(parsed);
        }
      } catch {
        // ignore malformed WS frames
      }
    });

    ws.on('error', () => {
      // handled in close / unexpected-response without leaking token
    });

    ws.on('close', (code) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      if (seq !== this.configSeq || !this.active) return;
      this.wsConnected = false;
      this.stopTimePollTimer();

      // Auth failure (401 handshake or 1008/4401 policy close) -> stop reconnecting
      if (authRejected || code === 1008 || code === 4401 || this.connectionState === 'auth_failed') {
        this.connected = false;
        this.connectionState = 'auth_failed';
        this.lastErrorCode = 'UNAUTHORIZED';
        this.statusMessage =
          'Folia Bearer Token 校验失败，已停止自动重连，请在 Folia 舞台设置中核对令牌。';
        this.stopAllTimers();
        this.emitState();
        return;
      }

      // Disconnect MUST NOT be treated as natural track end
      if (this.autoReconnect) {
        this.connectionState = 'reconnecting';
        this.statusMessage = 'Folia 外部播放器连接已断开，正在尝试重新连接…';
        this.emitState();

        this.startHttpFallbackPolling(seq);
        this.scheduleReconnect(seq);
      } else {
        this.connected = false;
        this.connectionState = 'unavailable';
        this.statusMessage = 'Folia 外部播放器连接已断开（自动重连已关闭）。';
        this.emitState();
      }
    });
  }

  private scheduleReconnect(seq: number): void {
    if (!this.active || !this.autoReconnect || seq !== this.configSeq || this.connectionState === 'auth_failed') return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const idx = Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1);
    const delayMs = RECONNECT_BACKOFF_MS[idx];
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.active || seq !== this.configSeq || this.connectionState === 'auth_failed') return;
      void this.bootstrapConnection(seq);
    }, delayMs);
  }

  private syncTimePollTimer(): void {
    const shouldPoll =
      this.active &&
      this.connected &&
      this.snapshot?.playerState === 'PLAYING';

    if (!shouldPoll) {
      this.stopTimePollTimer();
      return;
    }

    if (this.timePollTimer) return;
    const seq = this.configSeq;
    this.timePollTimer = setInterval(() => {
      if (!this.active || seq !== this.configSeq) return;
      void this.pollTimeOnce(seq);
    }, this.timePollIntervalMs);
  }

  private stopTimePollTimer(): void {
    if (this.timePollTimer) {
      clearInterval(this.timePollTimer);
      this.timePollTimer = null;
    }
  }

  private startHttpFallbackPolling(seq: number): void {
    if (this.httpFallbackTimer || !this.active || this.connectionState === 'auth_failed') return;
    this.httpFallbackTimer = setInterval(() => {
      if (!this.active || seq !== this.configSeq || this.wsConnected) {
        this.stopHttpFallbackPolling();
        return;
      }
      void this.refreshStatusOnce(seq);
    }, this.httpFallbackPollIntervalMs);
  }

  private stopHttpFallbackPolling(): void {
    if (this.httpFallbackTimer) {
      clearInterval(this.httpFallbackTimer);
      this.httpFallbackTimer = null;
    }
  }

  private async refreshStatusOnce(seq: number): Promise<void> {
    if (!this.active || seq !== this.configSeq || !this.baseUrl) return;
    const res = await getFoliaPlayerStatus(this.baseUrl, this.token);
    if (!this.active || seq !== this.configSeq) return;
    if (!res.ok || !res.snapshot) {
      if (res.errorKind === 'auth' || res.status === 401) {
        this.connected = false;
        this.wsConnected = false;
        this.connectionState = 'auth_failed';
        this.lastErrorCode = 'UNAUTHORIZED';
        this.statusMessage =
          'Folia Bearer Token 校验失败，已停止自动重连，请在 Folia 舞台设置中核对令牌。';
        this.stopAllTimers();
        this.closeSocketOnly();
        this.emitState();
      }
      return;
    }

    this.connected = true;
    if (this.wsConnected) {
      this.connectionState = 'connected';
    }
    const prev = this.snapshot;
    this.snapshot = res.snapshot;
    this.handlePostSnapshotMerge(prev, this.snapshot);
  }

  private async pollTimeOnce(seq: number): Promise<void> {
    if (!this.active || seq !== this.configSeq || !this.baseUrl) return;
    const res = await getFoliaPlayerTime(this.baseUrl, this.token);
    if (!this.active || seq !== this.configSeq) return;
    if (!res.ok || !res.snapshot) {
      if (res.errorKind === 'auth' || res.status === 401) {
        this.connected = false;
        this.wsConnected = false;
        this.connectionState = 'auth_failed';
        this.lastErrorCode = 'UNAUTHORIZED';
        this.statusMessage =
          'Folia Bearer Token 校验失败，已停止自动重连，请在 Folia 舞台设置中核对令牌。';
        this.stopAllTimers();
        this.closeSocketOnly();
        this.emitState();
      }
      return;
    }

    const prev = this.snapshot;
    const t = res.snapshot;
    this.snapshot = {
      playbackContext: t.playbackContext ?? prev?.playbackContext,
      current: prev?.current ?? null,
      playerState: t.playerState,
      positionMs: t.positionMs,
      durationMs: t.durationMs > 0 ? t.durationMs : prev?.durationMs ?? 0,
      sampledAtMs: t.sampledAtMs,
      updatedAt: Date.now(),
      controlCapabilities: prev?.controlCapabilities,
      queue: prev?.queue,
    };
    this.handlePostSnapshotMerge(prev, this.snapshot);
  }

  private handlePostSnapshotMerge(
    prev: FoliaPlayerSnapshot | null,
    next: FoliaPlayerSnapshot,
  ): void {
    // Update friendly connected status message when connected
    if (this.connected && this.connectionState === 'connected') {
      const titleLabel = next.current?.title
        ? next.current.artist
          ? `${next.current.title} - ${next.current.artist}`
          : next.current.title
        : undefined;
      const stateLabel =
        next.playerState === 'PLAYING'
          ? '正在播放'
          : next.playerState === 'PAUSED'
            ? '已暂停'
            : '播放器空闲';
      this.statusMessage = titleLabel
        ? `已连接 Folia Stage（${this.baseUrl}）· ${stateLabel}：${titleLabel}`
        : `已连接 Folia Stage（${this.baseUrl}）· ${stateLabel}`;
    }

    this.syncTimePollTimer();
    this.emitState();
    this.evaluateManagedTrackEnd(prev, next);
  }

  private evaluateManagedTrackEnd(
    prev: FoliaPlayerSnapshot | null,
    next: FoliaPlayerSnapshot,
  ): void {
    const managed = this.managedTrack;
    if (!managed || managed.detached) return;
    if (this.endedFiredForTrackId === managed.trackId) return;
    if (this.baseUrl && !isFoliaInstanceOwner(this.baseUrl, this.roomCode)) return;
    if (
      this.connectionState === 'auth_failed' ||
      this.connectionState === 'unavailable' ||
      this.connectionState === 'reconnecting'
    ) {
      return;
    }

    const now = Date.now();
    const isSameTrack = matchesFoliaSongRef(next.current, managed.songRef);

    // Track observed playing progress ONLY when current explicitly matches our managed songRef
    if (next.playerState === 'PLAYING' && isSameTrack) {
      managed.confirmed = true;
      managed.observedPlaying = true;
      managed.lastObservedState = 'PLAYING';
      if (next.playbackContext) {
        managed.playbackContext = next.playbackContext;
      }
      if (next.durationMs > 0) {
        managed.durationMs = next.durationMs;
      }
      const est = estimateFoliaPositionMs(next, now);
      if (est > managed.maxObservedPositionMs) {
        managed.maxObservedPositionMs = est;
      }
      return;
    }

    // Normal pause MUST NEVER trigger auto-advance (A14)
    if (next.playerState === 'PAUSED') {
      if (isSameTrack) {
        managed.confirmed = true;
        managed.lastObservedState = 'PAUSED';
        if (next.playbackContext) {
          managed.playbackContext = next.playbackContext;
        }
        if (next.positionMs > managed.maxObservedPositionMs) {
          managed.maxObservedPositionMs = next.positionMs;
        }
        return;
      }
      // If user manually switched to a different track and paused it while our track was active
      if (next.current && !isSameTrack && managed.observedPlaying) {
        managed.detached = true;
        this.onManagedTrackDetached?.(managed.trackId, next.current);
      }
      return;
    }

    // Calculate best progress estimate right before this transition
    const prevWasSame = Boolean(prev?.current && matchesFoliaSongRef(prev.current, managed.songRef));
    const prevEstimatedMs =
      prev && prevWasSame ? estimateFoliaPositionMs(prev, now) : managed.maxObservedPositionMs;
    const peakPosMs = Math.max(
      managed.maxObservedPositionMs,
      prevEstimatedMs,
      isSameTrack ? next.positionMs : 0,
    );
    const effectiveDurationMs =
      managed.durationMs ||
      (isSameTrack ? next.durationMs : 0) ||
      (prevWasSame ? prev?.durationMs || 0 : 0);

    // Near-end threshold: within last 5s (or 80% for very short tracks <= 5s)
    // Unknown duration (<= 0) NEVER qualifies for auto-advance (F3)
    const nearEndThresholdMs =
      effectiveDurationMs > 5000
        ? effectiveDurationMs - 5000
        : effectiveDurationMs > 0
          ? Math.floor(effectiveDurationMs * 0.8)
          : Infinity;
    const reachedNearEnd = effectiveDurationMs > 0 && peakPosMs >= nearEndThresholdMs;

    // Context continuity check: if playbackContext abruptly switched away while far from end, do NOT treat as natural end
    const contextChangedMidTrack = Boolean(
      managed.playbackContext &&
        next.playbackContext &&
        managed.playbackContext !== next.playbackContext &&
        !reachedNearEnd,
    );

    // If user manually switched Folia to an unrelated song before our track reached near end:
    // detach control immediately and NEVER pause/override/auto-advance the foreign song (F2 / D01)
    if (next.current && !isSameTrack && !reachedNearEnd) {
      if (managed.confirmed || managed.observedPlaying) {
        managed.detached = true;
        this.onManagedTrackDetached?.(managed.trackId, next.current);
      }
      return;
    }

    // Only consider natural end if we previously observed the managed track actively PLAYING
    const wasPlaying = managed.observedPlaying && managed.lastObservedState === 'PLAYING';
    if (!wasPlaying || contextChangedMidTrack) return;

    // Case 1: Folia transitioned from PLAYING -> IDLE near end of song (A15)
    // Manual stop mid-song (e.g. 10s of 240s -> IDLE, current=null) does NOT reach nearEnd, so NEVER auto-advances (A13)
    if (next.playerState === 'IDLE') {
      if (reachedNearEnd) {
        this.fireManagedTrackEnded(managed.trackId);
      }
      return;
    }

    // Case 2: Folia transitioned to another song right after managed track reached near end
    if (next.current && !isSameTrack && reachedNearEnd) {
      this.fireManagedTrackEnded(managed.trackId);
    }
  }

  private fireManagedTrackEnded(trackId: string): void {
    if (this.endedFiredForTrackId === trackId) return;
    this.endedFiredForTrackId = trackId;
    this.managedTrack = null;
    this.onManagedTrackEnded(trackId);
  }

  private emitState(): void {
    this.onStateChange({
      connected: this.connected,
      connectionState: this.connectionState,
      wsConnected: this.wsConnected,
      statusMessage: this.statusMessage,
      lastErrorCode: this.lastErrorCode,
      snapshot: this.snapshot ? { ...this.snapshot } : null,
    });
  }

  private closeSocketOnly(): void {
    if (this.ws) {
      const s = this.ws;
      this.ws = null;
      try {
        s.removeAllListeners();
        // Prevent Node from throwing unhandled 'error' when terminating a CONNECTING socket
        s.on('error', () => {});
        if (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING) {
          s.terminate();
        }
      } catch {
        // ignore
      }
    }
  }

  private stopAllTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopTimePollTimer();
    this.stopHttpFallbackPolling();
  }

  private teardownConnections(): void {
    this.stopAllTimers();
    this.closeSocketOnly();
    this.wsConnected = false;
  }
}
