import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountProfile,
  ClientRole,
  ConnectedDevice,
  DanmakuEventItem,
  FoliaConnectionState,
  FoliaPlayerState,
  GuardLevel,
  IdlePlaylistImportResult,
  MediaTrack,
  OverlayConfig,
  PlaybackState,
  PortableImportPreview,
  PortableRoomConfig,
  RequestRuleConfig,
  RoomState,
  SearchResultItem,
  SearchSourceFilter,
  WsServerMessage,
} from '../types';

export interface RoomDiagnosticsInfo {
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
}

export interface FoliaAutoDetectResponse {
  ok: boolean;
  found: boolean;
  connected: boolean;
  connectionState: FoliaConnectionState;
  baseUrl?: string;
  hasToken: boolean;
  message: string;
  state: RoomState;
}

export interface FoliaTestResponse {
  ok: boolean;
  isTemporary: boolean;
  result: {
    connected: boolean;
    connectionState: FoliaConnectionState;
    statusMessage: string;
    currentFoliaTitle?: string;
    playerState?: FoliaPlayerState;
    errorCode?: string;
  };
  state: RoomState;
}

export interface RoomApiError {
  message: string;
  needsPasscode?: boolean;
}

const DEFAULT_IDLE_IDS = ['idle-1', 'idle-2', 'idle-3'];

function getIdleStorageKey(roomCode: string): string {
  return `syncbeat_idle_playlist_v1:${roomCode.toUpperCase()}`;
}

function saveRememberedIdlePlaylist(roomCode: string, tracks: MediaTrack[]): void {
  try {
    localStorage.setItem(getIdleStorageKey(roomCode), JSON.stringify(tracks));
  } catch {
    // ignore storage quota errors
  }
}

function loadRememberedIdlePlaylist(roomCode: string): MediaTrack[] | null {
  try {
    const raw = localStorage.getItem(getIdleStorageKey(roomCode));
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as MediaTrack[]) : null;
  } catch {
    return null;
  }
}

function isUntouchedDefaultIdleList(tracks: MediaTrack[]): boolean {
  if (tracks.length !== DEFAULT_IDLE_IDS.length) return false;
  return tracks.every((t, idx) => t.id === DEFAULT_IDLE_IDS[idx]);
}

export function useRoomSync(
  roomCode: string,
  role: ClientRole,
  deviceLabel?: string,
  initialHostToken?: string,
) {
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [hostToken, setHostToken] = useState<string>(initialHostToken || '');
  const [authRequired, setAuthRequired] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hostTokenRef = useRef<string>(initialHostToken || '');

  useEffect(() => {
    const seeded = initialHostToken || '';
    hostTokenRef.current = seeded;
    setHostToken(seeded);
    if (seeded) {
      setAuthRequired(false);
    }
  }, [roomCode, initialHostToken]);

  useEffect(() => {
    hostTokenRef.current = hostToken;
  }, [hostToken]);

  const apiFetch = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const headers = new Headers(init?.headers || {});
      headers.set('X-Requested-With', 'SyncBeat-Client');
      if (init?.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      if (hostTokenRef.current) {
        headers.set('Authorization', `Bearer ${hostTokenRef.current}`);
      }
      const res = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        headers,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setAuthRequired(true);
        throw new Error(data.error || '需要验证身份码或房间主控口令');
      }
      if (!res.ok) {
        throw new Error(data.error || data.message || `请求失败 (${res.status})`);
      }
      return data as T;
    },
    [],
  );

  // Initial REST hydration + WebSocket real-time connection
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setAuthRequired(false);

    // Fetch initial snapshot over HTTP immediately (sends HttpOnly host session cookie automatically)
    const initHeaders: Record<string, string> = {};
    if (hostTokenRef.current) {
      initHeaders.Authorization = `Bearer ${hostTokenRef.current}`;
    }
    fetch(`/api/rooms/${encodeURIComponent(roomCode)}?role=${encodeURIComponent(role)}`, {
      credentials: 'same-origin',
      headers: initHeaders,
    })
      .then(async (r) => {
        const serverAuthorized = r.headers.get('X-SyncBeat-Host-Authorized') === '1';
        const data = (await r.json()) as RoomState;
        return { data, serverAuthorized };
      })
      .then(({ data, serverAuthorized }) => {
        if (disposed) return;
        setRoomState(data);
        setLoading(false);
        const isHostUnlocked = Boolean(hostTokenRef.current || serverAuthorized);
        if ((role === 'console' || role === 'remote') && data.hasHostPasscode && !isHostUnlocked) {
          setAuthRequired(true);
        }

        // If server restarted on an ephemeral container with default 3 tracks, restore locally remembered idle playlist
        if (role === 'console' && isUntouchedDefaultIdleList(data.idlePlaylist)) {
          const remembered = loadRememberedIdlePlaylist(roomCode);
          if (remembered !== null && (!data.hasHostPasscode || isHostUnlocked)) {
            const headers: Record<string, string> = {
              'Content-Type': 'application/json',
              'X-Requested-With': 'SyncBeat-Client',
            };
            if (hostTokenRef.current) {
              headers.Authorization = `Bearer ${hostTokenRef.current}`;
            }
            fetch(`/api/rooms/${encodeURIComponent(roomCode)}/idle`, {
              method: 'PUT',
              credentials: 'same-origin',
              headers,
              body: JSON.stringify({ tracks: remembered, onlyIfDefault: true }),
            })
              .then((res) => (res.ok ? res.json() : null))
              .then((restored: RoomState | null) => {
                if (!disposed && restored) {
                  setRoomState(restored);
                }
              })
              .catch(() => {});
          }
        }
      })
      .catch(() => {
        if (!disposed) setLoading(false);
      });

    let retryMs = 1000;

    const connectWs = () => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const params = new URLSearchParams({ room: roomCode, role });
      if (deviceLabel) params.set('label', deviceLabel);
      const wsUrl = `${protocol}//${window.location.host}/ws?${params.toString()}`;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) return;
        retryMs = 1000;
        setWsConnected(true);
        if ((role === 'console' || role === 'remote') && hostTokenRef.current) {
          ws.send(JSON.stringify({ type: 'auth:upgrade', token: hostTokenRef.current }));
        }
      };

      ws.onmessage = (event) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(event.data) as WsServerMessage;
          if (msg.type === 'room:state') {
            setRoomState(msg.payload as RoomState);
            setLoading(false);
          } else if (msg.type === 'playback:update') {
            const playback = msg.payload as PlaybackState;
            setRoomState((prev) => (prev ? { ...prev, playback } : prev));
          } else if (msg.type === 'queue:update') {
            const queue = msg.payload as MediaTrack[];
            setRoomState((prev) => (prev ? { ...prev, queue } : prev));
          } else if (msg.type === 'devices:update') {
            const devices = msg.payload as ConnectedDevice[];
            const msgWithCount = msg as WsServerMessage & { obsOverlayCount?: unknown };
            const obsCount =
              typeof msgWithCount.obsOverlayCount === 'number'
                ? msgWithCount.obsOverlayCount
                : undefined;
            setRoomState((prev) =>
              prev
                ? {
                    ...prev,
                    devices,
                    obsOverlayCount: obsCount ?? prev.obsOverlayCount,
                  }
                : prev,
            );
          } else if (msg.type === 'danmaku:event') {
            const item = msg.payload as DanmakuEventItem;
            setRoomState((prev) => {
              if (!prev) return prev;
              if (prev.danmakuLog.some((existing) => existing.id === item.id)) {
                return prev;
              }
              return {
                ...prev,
                danmakuLog: [item, ...prev.danmakuLog].slice(0, 80),
              };
            });
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        setWsConnected(false);
        reconnectTimerRef.current = setTimeout(() => {
          retryMs = Math.min(retryMs * 1.6, 8000);
          connectWs();
        }, retryMs);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connectWs();

    return () => {
      disposed = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
      }
    };
  }, [roomCode, role, deviceLabel]);

  const sendPlaybackProgress = useCallback((positionSec: number) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'playback:progress',
          payload: { positionSec },
          token: hostTokenRef.current || undefined,
        }),
      );
    }
  }, []);

  const verifyPasscode = useCallback(
    async (passcode: string) => {
      const res = await apiFetch<{ ok: boolean; token: string; state?: RoomState }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/auth/verify`,
        {
          method: 'POST',
          body: JSON.stringify({ passcode }),
        },
      );
      hostTokenRef.current = res.token;
      setHostToken(res.token);
      setAuthRequired(false);
      if (res.state) {
        setRoomState(res.state);
      }
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && (role === 'console' || role === 'remote')) {
        ws.send(JSON.stringify({ type: 'auth:upgrade', token: res.token }));
      }
      return res.token;
    },
    [apiFetch, roomCode, role],
  );

  const setPasscode = useCallback(
    async (passcode: string) => {
      const res = await apiFetch<{ ok: boolean; token: string; hasHostPasscode: boolean }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/auth/passcode`,
        {
          method: 'POST',
          body: JSON.stringify({ passcode }),
        },
      );
      hostTokenRef.current = res.token;
      setHostToken(res.token);
      setAuthRequired(false);
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && (role === 'console' || role === 'remote')) {
        if (res.token) {
          ws.send(JSON.stringify({ type: 'auth:upgrade', token: res.token }));
        } else if (!res.hasHostPasscode) {
          ws.send(JSON.stringify({ type: 'auth:upgrade' }));
        }
      }
      return res;
    },
    [apiFetch, roomCode, role],
  );

  const logoutHost = useCallback(async () => {
    await apiFetch<{ ok: boolean }>(
      `/api/rooms/${encodeURIComponent(roomCode)}/auth/logout`,
      { method: 'POST' },
    );
    hostTokenRef.current = '';
    setHostToken('');
    setAuthRequired(true);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'auth:downgrade' }));
    }
  }, [apiFetch, roomCode]);

  const migrateLockedRoomToLocal = useCallback(
    async (passcode: string) => {
      const res = await apiFetch<{ ok: boolean; state: RoomState }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/auth/migrate-local`,
        {
          method: 'POST',
          body: JSON.stringify({ passcode }),
        },
      );
      hostTokenRef.current = '';
      setHostToken('');
      setAuthRequired(false);
      setRoomState(res.state);
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && role === 'console') {
        ws.send(JSON.stringify({ type: 'auth:upgrade' }));
      }
      return res.state;
    },
    [apiFetch, roomCode, role],
  );

  const searchTracks = useCallback(
    async (q: string, source: SearchSourceFilter = 'auto') => {
      const res = await apiFetch<{ results: SearchResultItem[] }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}`,
      );
      return res.results;
    },
    [apiFetch, roomCode],
  );

  const enqueueTrack = useCallback(
    async (
      track: SearchResultItem,
      opts: { requesterName: string; bypassRules?: boolean; pin?: boolean; guardLevel?: GuardLevel },
    ) => {
      return apiFetch<{ ok: boolean; message: string; track?: MediaTrack }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/queue`,
        {
          method: 'POST',
          body: JSON.stringify({ track, ...opts }),
        },
      );
    },
    [apiFetch, roomCode],
  );

  const queueAction = useCallback(
    async (
      action: 'next' | 'playNow' | 'pin' | 'remove' | 'moveUp' | 'moveDown' | 'clear',
      trackId?: string,
    ) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/queue/${action}`,
        {
          method: 'POST',
          body: JSON.stringify({ trackId }),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const updatePlayback = useCallback(
    async (
      patch: Partial<{
        isPlaying: boolean;
        positionSec: number;
        volume: number;
        muted: boolean;
        preferVideoMode: boolean;
      }>,
    ) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/playback`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const reportLocalPlaybackError = useCallback(
    async (trackId: string, detail?: string) => {
      const res = await apiFetch<{
        handled: boolean;
        action: 'ignored' | 'failover' | 'skipped' | 'stopped';
        state: RoomState;
      }>(`/api/rooms/${encodeURIComponent(roomCode)}/playback/local-error`, {
        method: 'POST',
        body: JSON.stringify({ trackId, detail }),
      });
      if (res.state) {
        setRoomState(res.state);
      }
      return res;
    },
    [apiFetch, roomCode],
  );

  const retryCurrentTrack = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/playback/retry`,
      { method: 'POST' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const retryFailedTrack = useCallback(
    async (recordId: string) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/playback/failed/${encodeURIComponent(recordId)}/retry`,
        { method: 'POST' },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const clearFailedTracks = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/playback/failed`,
      { method: 'DELETE' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const rematchTrack = useCallback(
    async (listType: 'queue' | 'idle', trackId: string, replacement: SearchResultItem) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/tracks/rematch`,
        {
          method: 'POST',
          body: JSON.stringify({ listType, trackId, replacement }),
        },
      );
      if (listType === 'idle') {
        saveRememberedIdlePlaylist(roomCode, state.idlePlaylist);
      }
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const updateRules = useCallback(
    async (patch: Partial<RequestRuleConfig>) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/rules`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const updateOverlay = useCallback(
    async (patch: Partial<OverlayConfig>) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/overlay`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const updateRoomName = useCallback(
    async (roomName: string) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/meta`,
        {
          method: 'PATCH',
          body: JSON.stringify({ roomName }),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const addIdleTrack = useCallback(
    async (track: SearchResultItem) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/idle`,
        {
          method: 'POST',
          body: JSON.stringify({ track }),
        },
      );
      saveRememberedIdlePlaylist(roomCode, state.idlePlaylist);
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const removeIdleTrack = useCallback(
    async (trackId: string) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/idle/${encodeURIComponent(trackId)}`,
        { method: 'DELETE' },
      );
      saveRememberedIdlePlaylist(roomCode, state.idlePlaylist);
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const mutateIdlePlaylist = useCallback(
    async (
      action: 'moveUp' | 'moveDown' | 'moveToTop' | 'reorder' | 'shuffle',
      payload?: { trackId?: string; fromIndex?: number; toIndex?: number },
    ) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/idle/${action}`,
        {
          method: 'POST',
          body: JSON.stringify(payload || {}),
        },
      );
      saveRememberedIdlePlaylist(roomCode, state.idlePlaylist);
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const importIdlePlaylist = useCallback(
    async (
      url: string,
      options?: { mode?: 'append' | 'replace'; limit?: number },
    ): Promise<IdlePlaylistImportResult> => {
      const result = await apiFetch<IdlePlaylistImportResult>(
        `/api/rooms/${encodeURIComponent(roomCode)}/idle/import-playlist`,
        {
          method: 'POST',
          body: JSON.stringify({
            url,
            mode: options?.mode || 'append',
            limit: options?.limit || 50,
          }),
        },
      );
      saveRememberedIdlePlaylist(roomCode, result.state.idlePlaylist);
      setRoomState(result.state);
      return result;
    },
    [apiFetch, roomCode],
  );

  const connectBilibiliLive = useCallback(
    async (bilibiliRoomId: string) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/live/connect`,
        {
          method: 'POST',
          body: JSON.stringify({ bilibiliRoomId }),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const disconnectBilibiliLive = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/live/disconnect`,
      { method: 'POST' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const sendTestDanmaku = useCallback(
    async (payload: {
      kind: 'danmaku' | 'gift';
      username: string;
      content?: string;
      guardLevel?: GuardLevel;
      giftName?: string;
      num?: number;
      totalCoinYuan?: number;
    }) => {
      return apiFetch<{ ok: boolean; resultNote?: string }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/danmaku/test`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
    },
    [apiFetch, roomCode],
  );

  const generateBiliQr = useCallback(async () => {
    return apiFetch<{ qrcodeKey: string; url: string; qrDataUrl: string }>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/bilibili/qr/generate`,
      { method: 'POST' },
    );
  }, [apiFetch, roomCode]);

  const pollBiliQr = useCallback(
    async (qrcodeKey: string) => {
      return apiFetch<{
        status: 'waiting' | 'scanned' | 'expired' | 'confirmed';
        message: string;
        profile?: AccountProfile;
      }>(`/api/rooms/${encodeURIComponent(roomCode)}/accounts/bilibili/qr/poll`, {
        method: 'POST',
        body: JSON.stringify({ qrcodeKey }),
      });
    },
    [apiFetch, roomCode],
  );

  const loginBiliCookie = useCallback(
    async (cookie: string) => {
      return apiFetch<{ ok: boolean; profile: AccountProfile; state: RoomState }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/accounts/bilibili/cookie`,
        {
          method: 'POST',
          body: JSON.stringify({ cookie }),
        },
      );
    },
    [apiFetch, roomCode],
  );

  const logoutBili = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/bilibili`,
      { method: 'DELETE' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const generateNetEaseQr = useCallback(async () => {
    return apiFetch<{ unikey: string; url: string; qrDataUrl: string }>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/netease/qr/generate`,
      { method: 'POST' },
    );
  }, [apiFetch, roomCode]);

  const pollNetEaseQr = useCallback(
    async (unikey: string) => {
      return apiFetch<{
        status: 'waiting' | 'scanned' | 'expired' | 'confirmed';
        message: string;
        profile?: AccountProfile;
      }>(`/api/rooms/${encodeURIComponent(roomCode)}/accounts/netease/qr/poll`, {
        method: 'POST',
        body: JSON.stringify({ unikey }),
      });
    },
    [apiFetch, roomCode],
  );

  const loginNetEaseCookie = useCallback(
    async (cookie: string) => {
      return apiFetch<{ ok: boolean; profile: AccountProfile; state: RoomState }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/accounts/netease/cookie`,
        {
          method: 'POST',
          body: JSON.stringify({ cookie }),
        },
      );
    },
    [apiFetch, roomCode],
  );

  const logoutNetEase = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/netease`,
      { method: 'DELETE' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const generateQQQr = useCallback(async () => {
    return apiFetch<{ qrSessionId: string; qrDataUrl: string }>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/qqmusic/qr/generate`,
      { method: 'POST' },
    );
  }, [apiFetch, roomCode]);

  const pollQQQr = useCallback(
    async (qrSessionId: string) => {
      return apiFetch<{
        status: 'waiting' | 'scanned' | 'expired' | 'confirmed' | 'cancelled' | 'invalid' | 'network_error';
        message: string;
        profile?: AccountProfile;
      }>(`/api/rooms/${encodeURIComponent(roomCode)}/accounts/qqmusic/qr/poll`, {
        method: 'POST',
        body: JSON.stringify({ qrSessionId }),
      });
    },
    [apiFetch, roomCode],
  );

  const cancelQQQr = useCallback(
    async (qrSessionId: string) => {
      return apiFetch<{ ok: boolean }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/accounts/qqmusic/qr/cancel`,
        {
          method: 'POST',
          body: JSON.stringify({ qrSessionId }),
        },
      );
    },
    [apiFetch, roomCode],
  );

  const loginQQMusicCookie = useCallback(
    async (cookie: string) => {
      const res = await apiFetch<{ ok: boolean; profile: AccountProfile; state: RoomState }>(
        `/api/rooms/${encodeURIComponent(roomCode)}/accounts/qqmusic/cookie`,
        {
          method: 'POST',
          body: JSON.stringify({ cookie }),
        },
      );
      setRoomState(res.state);
      return res;
    },
    [apiFetch, roomCode],
  );

  const logoutQQMusic = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/qqmusic`,
      { method: 'DELETE' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const verifyAccounts = useCallback(async () => {
    const state = await apiFetch<RoomState>(
      `/api/rooms/${encodeURIComponent(roomCode)}/accounts/verify`,
      { method: 'POST' },
    );
    setRoomState(state);
    return state;
  }, [apiFetch, roomCode]);

  const saveFoliaConfig = useCallback(
    async (cfg: {
      enabled?: boolean;
      baseUrl?: string;
      token?: string;
      clearToken?: boolean;
      takeoverMode?: boolean;
      autoConnectOnStartup?: boolean;
      autoReconnect?: boolean;
      allowDanmakuControl?: boolean;
      dismissUpgradeNotice?: boolean;
    }) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/folia/config`,
        {
          method: 'POST',
          body: JSON.stringify(cfg),
        },
      );
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const autoDetectFolia = useCallback(async () => {
    const res = await apiFetch<FoliaAutoDetectResponse>(
      `/api/rooms/${encodeURIComponent(roomCode)}/folia/autodetect`,
      { method: 'POST' },
    );
    if (res.state) {
      setRoomState(res.state);
    }
    return res;
  }, [apiFetch, roomCode]);

  const testFoliaConnection = useCallback(
    async (draft?: { baseUrl?: string; token?: string }) => {
      const payload: { baseUrl?: string; token?: string } = {};
      if (draft?.baseUrl !== undefined) payload.baseUrl = draft.baseUrl;
      if (draft?.token !== undefined && draft.token.trim()) payload.token = draft.token;
      const res = await apiFetch<FoliaTestResponse>(
        `/api/rooms/${encodeURIComponent(roomCode)}/folia/test`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
      if (!res.isTemporary && res.state) {
        setRoomState(res.state);
      }
      return res;
    },
    [apiFetch, roomCode],
  );

  const exportConfig = useCallback(async () => {
    return apiFetch<PortableRoomConfig>(`/api/rooms/${encodeURIComponent(roomCode)}/export`);
  }, [apiFetch, roomCode]);

  const previewImportConfig = useCallback(
    async (cfg: unknown) => {
      return apiFetch<PortableImportPreview>(
        `/api/rooms/${encodeURIComponent(roomCode)}/import/preview`,
        {
          method: 'POST',
          body: JSON.stringify(cfg),
        },
      );
    },
    [apiFetch, roomCode],
  );

  const importConfig = useCallback(
    async (cfg: Partial<PortableRoomConfig>) => {
      const state = await apiFetch<RoomState>(
        `/api/rooms/${encodeURIComponent(roomCode)}/import`,
        {
          method: 'POST',
          body: JSON.stringify(cfg),
        },
      );
      saveRememberedIdlePlaylist(roomCode, state.idlePlaylist);
      setRoomState(state);
      return state;
    },
    [apiFetch, roomCode],
  );

  const getDiagnostics = useCallback(async () => {
    return apiFetch<RoomDiagnosticsInfo>(
      `/api/rooms/${encodeURIComponent(roomCode)}/diagnostics`,
    );
  }, [apiFetch, roomCode]);

  return {
    roomState,
    wsConnected,
    loading,
    authRequired,
    setAuthRequired,
    hostToken,
    hasHostToken: Boolean(hostToken),
    verifyPasscode,
    setPasscode,
    logoutHost,
    migrateLockedRoomToLocal,
    sendPlaybackProgress,
    searchTracks,
    enqueueTrack,
    queueAction,
    updatePlayback,
    reportLocalPlaybackError,
    retryCurrentTrack,
    retryFailedTrack,
    clearFailedTracks,
    rematchTrack,
    updateRules,
    updateOverlay,
    updateRoomName,
    addIdleTrack,
    removeIdleTrack,
    mutateIdlePlaylist,
    importIdlePlaylist,
    connectBilibiliLive,
    disconnectBilibiliLive,
    sendTestDanmaku,
    generateBiliQr,
    pollBiliQr,
    loginBiliCookie,
    logoutBili,
    generateNetEaseQr,
    pollNetEaseQr,
    loginNetEaseCookie,
    logoutNetEase,
    generateQQQr,
    pollQQQr,
    cancelQQQr,
    loginQQMusicCookie,
    logoutQQMusic,
    verifyAccounts,
    saveFoliaConfig,
    autoDetectFolia,
    testFoliaConnection,
    exportConfig,
    previewImportConfig,
    importConfig,
    getDiagnostics,
  };
}
