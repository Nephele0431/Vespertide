import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket as WsClient } from 'ws';

// Isolate all test persistence into a temporary directory BEFORE importing server modules
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vespertide-folia-test-'));
process.env.SYNCBEAT_DATA_DIR = tempDataDir;

interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface MockFoliaSong {
  songId: number | string;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  coverUrl: string;
  provider: string;
  songRef: string;
}

class MockFoliaServer {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  readonly wsClients = new Set<WsClient>();
  baseUrl = '';

  expectedToken = 'folia-secret-token-084';
  healthResponse = {
    enabled: true,
    modeEnabled: true,
    source: 'stage-api',
    port: 32107,
    activeEntryKind: null as string | null,
  };
  playerState: 'IDLE' | 'PLAYING' | 'PAUSED' = 'IDLE';
  playbackContext: 'normal-playback' | 'stage-session' | 'external-playback-source' = 'normal-playback';
  current: {
    id: string;
    source: string;
    title: string;
    artist: string;
    album: string;
    durationMs: number;
    coverUrl: string;
  } | null = null;
  positionMs = 0;
  durationMs = 0;
  sampledAtMs = Date.now();
  controlCapabilities = {
    play: false,
    pause: true,
    resume: true,
    seek: true,
    previous: true,
    next: true,
  };

  searchSongs: MockFoliaSong[] = [
    {
      songId: 123456,
      title: '测试歌曲',
      artists: ['测试歌手'],
      album: '测试专辑',
      durationMs: 240000,
      coverUrl: 'https://example.com/cover.jpg',
      provider: 'netease',
      songRef: 'netease:123456',
    },
    {
      songId: 123456,
      title: '测试歌曲 (QQ版)',
      artists: ['测试歌手', '合唱歌手'],
      album: '测试专辑Q',
      durationMs: 245000,
      coverUrl: 'https://example.com/cover-qq.jpg',
      provider: 'qq',
      songRef: 'qq:123456',
    },
    {
      songId: 222222,
      title: '第二首歌',
      artists: ['歌手二'],
      album: '专辑二',
      durationMs: 180000,
      coverUrl: 'https://example.com/cover-2.jpg',
      provider: 'netease',
      songRef: 'netease:222222',
    },
    {
      songId: 333333,
      title: '第三首歌',
      artists: ['歌手三'],
      album: '专辑三',
      durationMs: 200000,
      coverUrl: 'https://example.com/cover-3.jpg',
      provider: 'netease',
      songRef: 'netease:333333',
    },
  ];

  // Test hooks
  requests: RecordedRequest[] = [];
  forceStatus401 = false;
  playErrorResponse: { status: number; body: Record<string, unknown> } | null = null;
  playDelayBySongRef = new Map<string, number>();
  timeCallCount = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({ noServer: true });

    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/stage/player/ws') {
        socket.destroy();
        return;
      }
      const auth = String(req.headers.authorization || '');
      if (this.forceStatus401 || auth !== `Bearer ${this.expectedToken}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wsClients.add(ws);
        ws.on('close', () => {
          this.wsClients.delete(ws);
        });
        ws.send(JSON.stringify(this.buildStatusEvent('STATUS')));
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        this.healthResponse.port = addr.port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const ws of this.wsClients) {
      ws.close();
    }
    this.wsClients.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve());
      });
    });
  }

  resetRequests(): void {
    this.requests = [];
  }

  broadcastWs(payload: Record<string, unknown>): void {
    const text = JSON.stringify(payload);
    for (const ws of this.wsClients) {
      if (ws.readyState === WsClient.OPEN) {
        ws.send(text);
      }
    }
  }

  disconnectAllWs(code = 1006): void {
    for (const ws of this.wsClients) {
      if (code === 1006) {
        ws.terminate();
      } else {
        ws.close(code);
      }
    }
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    if (this.forceStatus401) return false;
    return req.headers.authorization === `Bearer ${this.expectedToken}`;
  }

  private buildStatusPayload() {
    return {
      domain: 'player-playback',
      direction: 'inside-out',
      playbackContext: this.playbackContext,
      current: this.current,
      playerState: this.playerState,
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      sampledAtMs: this.sampledAtMs,
      updatedAt: Date.now(),
      controlCapabilities: this.controlCapabilities,
      queueCapabilities: {},
      queue: {},
    };
  }

  private buildStatusEvent(event: 'STATUS' | 'TRACK_CHANGED' | 'PLAYBACK_UPDATED' | 'QUEUE_UPDATED') {
    return {
      ...this.buildStatusPayload(),
      event,
    };
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return undefined;
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const body = req.method === 'POST' || req.method === 'PATCH' ? await this.readJsonBody(req) : undefined;
    this.requests.push({
      method: req.method || 'GET',
      path: url.pathname,
      headers: req.headers,
      body,
    });

    if (req.method === 'GET' && url.pathname === '/stage/health') {
      this.sendJson(res, 200, this.healthResponse);
      return;
    }

    if (!this.isAuthorized(req)) {
      this.sendJson(res, 401, { error: 'Unauthorized.' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/stage/player/status') {
      this.sendJson(res, 200, this.buildStatusPayload());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/stage/player/time') {
      this.timeCallCount += 1;
      this.sampledAtMs = Date.now();
      this.sendJson(res, 200, {
        domain: 'player-playback',
        direction: 'inside-out',
        playbackContext: this.playbackContext,
        playerState: this.playerState,
        positionMs: this.positionMs,
        durationMs: this.durationMs,
        sampledAtMs: this.sampledAtMs,
        updatedAt: this.sampledAtMs,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/stage/player/search') {
      const payload = (body || {}) as { query?: string; provider?: string; limit?: number };
      const q = String(payload.query || '').trim().toLowerCase();
      const filtered = this.searchSongs.filter((song) => {
        if (payload.provider && song.provider !== payload.provider) return false;
        if (!q) return true;
        return (
          song.title.toLowerCase().includes(q) ||
          song.artists.some((a) => a.toLowerCase().includes(q))
        );
      });
      const limit = Math.max(1, Math.min(50, Number(payload.limit) || 10));
      this.sendJson(res, 200, {
        domain: 'player-playback',
        direction: 'outside-in',
        query: payload.query || '',
        provider: payload.provider || 'netease',
        songs: filtered.slice(0, limit),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/stage/player/play') {
      const payload = (body || {}) as Record<string, unknown>;
      const rawSongId = payload.songId;

      if (this.playErrorResponse) {
        this.sendJson(res, this.playErrorResponse.status, this.playErrorResponse.body);
        return;
      }

      // Enforce Folia 0.8.4 exact songId rule
      let ref = '';
      if (typeof rawSongId === 'number' && Number.isInteger(rawSongId) && rawSongId > 0) {
        ref = `netease:${rawSongId}`;
      } else if (typeof rawSongId === 'string' && /^[a-z0-9_-]+:.+$/i.test(rawSongId.trim())) {
        ref = rawSongId.trim();
      } else {
        this.sendJson(res, 400, {
          error:
            'Stage player play payload requires a positive integer songId or a "<provider>:<songId>" reference.',
          code: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID',
        });
        return;
      }

      const delayMs = this.playDelayBySongRef.get(ref) || 0;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }

      const matched =
        this.searchSongs.find((s) => s.songRef === ref) || {
          songId: ref.split(':')[1] || ref,
          title: `Track ${ref}`,
          artists: ['Unknown'],
          album: '',
          durationMs: 210000,
          coverUrl: 'https://example.com/fallback.jpg',
          provider: ref.split(':')[0] || 'netease',
          songRef: ref,
        };

      this.current = {
        id: String(matched.songId),
        source: matched.provider,
        title: matched.title,
        artist: matched.artists.join(' / '),
        album: matched.album,
        durationMs: matched.durationMs,
        coverUrl: matched.coverUrl,
      };
      this.playerState = 'PLAYING';
      this.positionMs = 0;
      this.durationMs = matched.durationMs;
      this.sampledAtMs = Date.now();

      this.sendJson(res, 200, {
        domain: 'player-playback',
        direction: 'outside-in',
        ok: true,
        songId: matched.songId,
        provider: matched.provider,
        songRef: matched.songRef,
        appendToQueue: Boolean(payload.appendToQueue),
      });

      this.broadcastWs(this.buildStatusEvent('TRACK_CHANGED'));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/stage/player/control') {
      const payload = (body || {}) as { action?: string; positionMs?: number; command?: string };
      if (payload.command !== undefined) {
        this.sendJson(res, 400, { error: 'Unexpected command field', code: 'UNEXPECTED_COMMAND_FIELD' });
        return;
      }
      const action = payload.action;
      if (action === 'pause') {
        this.playerState = 'PAUSED';
        this.sampledAtMs = Date.now();
        this.sendJson(res, 200, { domain: 'player-playback', direction: 'outside-in', ok: true, action });
        this.broadcastWs(this.buildStatusEvent('PLAYBACK_UPDATED'));
        return;
      }
      if (action === 'resume') {
        this.playerState = 'PLAYING';
        this.sampledAtMs = Date.now();
        this.sendJson(res, 200, { domain: 'player-playback', direction: 'outside-in', ok: true, action });
        this.broadcastWs(this.buildStatusEvent('PLAYBACK_UPDATED'));
        return;
      }
      if (action === 'seek') {
        if (typeof payload.positionMs !== 'number' || !Number.isInteger(payload.positionMs) || payload.positionMs < 0) {
          this.sendJson(res, 400, {
            error: 'Stage player seek requires non-negative integer positionMs.',
            code: 'INVALID_STAGE_PLAYER_SEEK_POSITION',
          });
          return;
        }
        this.positionMs = payload.positionMs;
        this.sampledAtMs = Date.now();
        this.sendJson(res, 200, {
          domain: 'player-playback',
          direction: 'outside-in',
          ok: true,
          action: 'seek',
          positionMs: payload.positionMs,
        });
        this.broadcastWs(this.buildStatusEvent('PLAYBACK_UPDATED'));
        return;
      }
      if (action === 'next' || action === 'prev') {
        this.sendJson(res, 200, { domain: 'player-playback', direction: 'outside-in', ok: true, action });
        return;
      }
      this.sendJson(res, 400, {
        error: `Unsupported stage control action: ${String(action)}`,
        code: 'INVALID_STAGE_PLAYER_CONTROL_ACTION',
      });
      return;
    }

    this.sendJson(res, 404, { error: 'Not Found' });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function runTests() {
  const { checkFoliaStageConnection, searchFoliaStageDetailed } = await import('../server/foliaBridge');
  const { RoomManager } = await import('../server/roomManager');
  const { createSyncBeatApp } = await import('../server/createApp');

  const mock = new MockFoliaServer();
  await mock.start();

  const bundle = createSyncBeatApp();
  const rm = bundle.roomManager;
  const appServer = http.createServer(bundle.app);
  bundle.attachWebSocket(appServer);
  await new Promise<void>((resolve) => {
    appServer.listen(0, '127.0.0.1', () => resolve());
  });
  const appPort = (appServer.address() as AddressInfo).port;
  const appBaseUrl = `http://127.0.0.1:${appPort}`;

  const passed: string[] = [];

  try {
    // ------------------------------------------------------------------
    // Test 1: /stage/health 200 + /stage/player/status 401 -> auth_failed
    // ------------------------------------------------------------------
    {
      const badTokenResult = await checkFoliaStageConnection(mock.baseUrl, 'wrong-token');
      assert.equal(badTokenResult.connected, false);
      assert.equal(badTokenResult.connectionState, 'auth_failed');
      assert.match(badTokenResult.statusMessage, /Token|鉴权/i);
      passed.push('1. /stage/health 200 + /stage/player/status 401 正确判定未连接并提示 Token 错误');
    }

    // ------------------------------------------------------------------
    // Test 2: /stage/health 200 + /stage/player/status 200 (IDLE, current: null) -> connected = true
    // ------------------------------------------------------------------
    {
      mock.playerState = 'IDLE';
      mock.current = null;
      const idleResult = await checkFoliaStageConnection(mock.baseUrl, mock.expectedToken);
      assert.equal(idleResult.connected, true);
      assert.equal(idleResult.connectionState, 'connected');
      assert.equal(idleResult.playerState, 'IDLE');
      assert.match(idleResult.statusMessage, /空闲/);
      passed.push('2. /stage/health 200 + /stage/player/status 200 (IDLE, current: null) 正确判定已连接并显示空闲');
    }

    // ------------------------------------------------------------------
    // Test 3: /stage/player/search field mapping + same songId across 2 providers
    // ------------------------------------------------------------------
    {
      const searchRes = await searchFoliaStageDetailed('测试歌曲', mock.baseUrl, mock.expectedToken, 10);
      assert.equal(searchRes.ok, true);
      assert.equal(searchRes.items.length, 2);
      const first = searchRes.items[0];
      const second = searchRes.items[1];
      assert.equal(first.source, 'folia');
      assert.equal(first.sourceId, '123456');
      assert.equal(first.foliaProvider, 'netease');
      assert.equal(first.foliaSongRef, 'netease:123456');
      assert.equal(first.artist, '测试歌手');
      assert.ok(!first.artist.includes('netease'), 'artist must not concatenate provider');
      assert.equal(first.durationSec, 240);
      assert.equal(first.coverUrl, 'https://example.com/cover.jpg');
      assert.equal(second.sourceId, '123456');
      assert.equal(second.foliaProvider, 'qq');
      assert.equal(second.foliaSongRef, 'qq:123456');
      assert.equal(second.artist, '测试歌手 / 合唱歌手');
      passed.push('3. /stage/player/search 正确映射 songRef/provider/artists/durationSec/coverUrl，且同 ID 跨 provider 不冲突');
    }

    // Configure room for Folia-only live flow
    const roomCode = 'FOLIA1';
    rm.getOrCreateRoom(roomCode);
    rm.updateRules(roomCode, {
      enabledLocalSources: [],
      autoVipFallback: false,
      idleAutoPlay: false,
    });
    const configured = await rm.configureFoliaBridge(roomCode, {
      enabled: true,
      baseUrl: mock.baseUrl,
      token: mock.expectedToken,
      takeoverMode: true,
    });
    assert.equal(configured.foliaBridge.connected, true);
    assert.equal(configured.foliaBridge.connectionState, 'connected');
    assert.equal(configured.foliaBridge.takeoverMode, true);
    await waitFor(() => mock.wsClients.size >= 1);

    // ------------------------------------------------------------------
    // Test 4: Play searched Folia track -> strict { songId: "netease:123456", appendToQueue: false }
    // ------------------------------------------------------------------
    const searchResForPlay = await searchFoliaStageDetailed('测试歌曲', mock.baseUrl, mock.expectedToken, 10);
    const track1Search = searchResForPlay.items[0];
    {
      mock.resetRequests();
      const enq = await rm.enqueueTrack(roomCode, track1Search, {
        name: '主播',
        bypassRules: true,
      });
      assert.equal(enq.ok, true);
      await waitFor(() => mock.requests.some((r) => r.method === 'POST' && r.path === '/stage/player/play'));
      const playReq = mock.requests.find((r) => r.method === 'POST' && r.path === '/stage/player/play');
      assert.ok(playReq);
      assert.deepEqual(playReq.body, {
        songId: 'netease:123456',
        appendToQueue: false,
      });
      await waitFor(() => {
        const s = rm.getRoomState(roomCode);
        return s.playback.isPlaying === true && s.playback.externalPlaybackStarted === true;
      });
      passed.push('4. 播放 Folia 歌曲时 POST /stage/player/play 严格发送 { songId: "netease:123456", appendToQueue: false }');
    }

    // ------------------------------------------------------------------
    // Test 5: Mock /stage/player/play returns 400 INVALID_STAGE_PLAYER_PLAY_SONG_ID -> honest error + retry
    // ------------------------------------------------------------------
    {
      mock.playErrorResponse = {
        status: 400,
        body: {
          error: 'Stage player play payload requires a positive integer songId or a "<provider>:<songId>" reference.',
          code: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID',
        },
      };
      const track2Search = (await searchFoliaStageDetailed('第二首歌', mock.baseUrl, mock.expectedToken, 10)).items[0];
      await rm.enqueueTrack(roomCode, track2Search, { name: '测试员', bypassRules: true });
      await rm.playNext(roomCode);

      const failedState = rm.getRoomState(roomCode);
      assert.equal(failedState.playback.isPlaying, false);
      assert.equal(failedState.playback.externalPlaybackStarted, false);
      assert.equal(failedState.playback.currentTrack?.title, '第二首歌');
      assert.match(failedState.playback.playbackError || '', /INVALID_STAGE_PLAYER_PLAY_SONG_ID|songId/i);

      // Clear mock error and verify retry works
      mock.playErrorResponse = null;
      const retriedState = await rm.retryCurrentTrack(roomCode);
      assert.equal(retriedState.playback.isPlaying, true);
      assert.equal(retriedState.playback.externalPlaybackStarted, true);
      assert.equal(retriedState.playback.playbackError, undefined);
      passed.push('5. /stage/player/play 返回 HTTP 400 INVALID_STAGE_PLAYER_PLAY_SONG_ID 时如实报错、不假播、保留曲目并支持重试');
    }

    // ------------------------------------------------------------------
    // Test 6: Pause -> { action: "pause" }, Resume -> { action: "resume" } (no "play", no "command")
    // ------------------------------------------------------------------
    {
      mock.resetRequests();
      await rm.updatePlayback(roomCode, { isPlaying: false }, { fromUser: true });
      await rm.updatePlayback(roomCode, { isPlaying: true }, { fromUser: true });
      const controlReqs = mock.requests.filter((r) => r.method === 'POST' && r.path === '/stage/player/control');
      assert.equal(controlReqs.length, 2);
      assert.deepEqual(controlReqs[0].body, { action: 'pause' });
      assert.deepEqual(controlReqs[1].body, { action: 'resume' });
      passed.push('6. 暂停与恢复正确发送 { action: "pause" } 与 { action: "resume" }，不含 play 或 command 字段');
    }

    // ------------------------------------------------------------------
    // Test 7: Seek 60s -> { action: "seek", positionMs: 60000 }; heartbeat does NOT send seek
    // ------------------------------------------------------------------
    {
      mock.resetRequests();
      await rm.updatePlayback(roomCode, { positionSec: 60 }, { fromUser: true });
      // Simulate playback:progress heartbeat from browser
      await rm.updatePlayback(roomCode, { positionSec: 65 }, { fromUser: false, isProgressHeartbeat: true });
      const controlReqs = mock.requests.filter((r) => r.method === 'POST' && r.path === '/stage/player/control');
      assert.equal(controlReqs.length, 1);
      assert.deepEqual(controlReqs[0].body, { action: 'seek', positionMs: 60000 });
      passed.push('7. 拖拽进度 60s 正确发送 { action: "seek", positionMs: 60000 }，且进度心跳不会触发 seek');
    }

    // ------------------------------------------------------------------
    // Test 8: WS PLAYBACK_UPDATED without current preserves current track info
    // ------------------------------------------------------------------
    {
      mock.positionMs = 72000;
      mock.sampledAtMs = Date.now();
      mock.broadcastWs({
        domain: 'player-playback',
        direction: 'inside-out',
        event: 'PLAYBACK_UPDATED',
        playbackContext: 'normal-playback',
        playerState: 'PLAYING',
        positionMs: 72000,
        durationMs: 180000,
        sampledAtMs: mock.sampledAtMs,
        updatedAt: Date.now(),
        controlCapabilities: mock.controlCapabilities,
      });
      await waitFor(() => rm.getRoomState(roomCode).playback.positionSec === 72);
      const st = rm.getRoomState(roomCode);
      assert.equal(st.playback.currentTrack?.title, '第二首歌');
      assert.equal(st.foliaBridge.currentFoliaTitle, '第二首歌 - 歌手二');
      passed.push('8. 收到不含 current 字段的 PLAYBACK_UPDATED 事件时完整保留已有曲目信息');
    }

    // ------------------------------------------------------------------
    // Test 9: Folia external playback without local streamUrl -> no local error/fallback, /time calibrates
    // ------------------------------------------------------------------
    {
      const st = rm.getRoomState(roomCode);
      assert.equal(st.playback.playbackEngine, 'folia');
      assert.equal(st.playback.externalPlaybackStarted, true);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
      assert.equal(st.playback.playbackError, undefined);
      assert.equal(st.playback.streamWarning, undefined);
      assert.ok(typeof st.playback.foliaSampledAtMs === 'number');
      // Verify /stage/player/time calibration advances position while PLAYING
      mock.positionMs = 85000;
      await waitFor(() => mock.timeCallCount >= 1 && rm.getRoomState(roomCode).playback.positionSec >= 85, 6000);
      passed.push('9. Folia 外部播放无本地音频流时正常同步进度（含 /stage/player/time 校准），不误报错误或回退 B 站');
    }

    // ------------------------------------------------------------------
    // Test 10: Folia-only room -> host Folia search, danmaku commands, OBS overlay without token leak
    // ------------------------------------------------------------------
    {
      // Desktop console Folia-exclusive search via real Express route
      const foliaSearchResp = await fetch(
        `${appBaseUrl}/api/rooms/${encodeURIComponent(roomCode)}/search?q=${encodeURIComponent('测试歌曲')}&source=folia`,
      );
      assert.equal(foliaSearchResp.status, 200);
      const foliaSearchData = (await foliaSearchResp.json()) as { results: Array<{ source: string; foliaSongRef?: string }> };
      assert.ok(foliaSearchData.results.length >= 1);
      assert.equal(foliaSearchData.results[0].source, 'folia');
      assert.equal(foliaSearchData.results[0].foliaSongRef, 'netease:123456');

      // Verify OBS overlay public snapshot never exposes Folia token or baseUrl
      const publicRoomResp = await fetch(`${appBaseUrl}/api/rooms/${encodeURIComponent(roomCode)}?role=overlay`);
      const publicRoomText = await publicRoomResp.text();
      assert.ok(!publicRoomText.includes(mock.expectedToken), 'Public OBS API must never leak Folia token');
      assert.ok(!publicRoomText.includes(mock.baseUrl), 'Public OBS API must never leak Folia baseUrl');

      // Danmaku: "点歌 测试歌曲" (in Folia takeover when local sources empty) & "点歌 Folia 第三首歌"
      const dm1 = await rm.handleIncomingDanmaku(roomCode, '弹幕观众A', '点歌 测试歌曲', 'uid-a', 0);
      assert.equal(dm1.handled, true);
      assert.match(dm1.resultNote || '', /已加入/);

      const dm2 = await rm.handleIncomingDanmaku(roomCode, '弹幕观众B', '点歌 Folia 第三首歌', 'uid-b', 0);
      assert.equal(dm2.handled, true);
      assert.match(dm2.resultNote || '', /已加入/);
      passed.push('10. 接管模式下 Folia 专属搜索、弹幕「点歌 歌名 / 点歌 Folia 歌名」全部可用且 OBS 公共快照不泄露凭据');
    }

    // ------------------------------------------------------------------
    // Test 11: 3-track queue order, pause/WS-drop no false end, natural finish advances ONCE without Folia next
    // ------------------------------------------------------------------
    {
      const qRoom = 'FOLIAQ';
      rm.getOrCreateRoom(qRoom);
      // Disable FOLIA1 first so qRoom owns the mock Folia instance cleanly
      await rm.configureFoliaBridge(roomCode, { enabled: false });

      rm.updateRules(qRoom, { enabledLocalSources: [], autoVipFallback: false, idleAutoPlay: false });
      await rm.configureFoliaBridge(qRoom, {
        enabled: true,
        baseUrl: mock.baseUrl,
        token: mock.expectedToken,
        takeoverMode: true,
      });
      await waitFor(() => mock.wsClients.size >= 1);

      const s1 = (await searchFoliaStageDetailed('测试歌曲', mock.baseUrl, mock.expectedToken, 10)).items[0];
      const s2 = (await searchFoliaStageDetailed('第二首歌', mock.baseUrl, mock.expectedToken, 10)).items[0];
      const s3 = (await searchFoliaStageDetailed('第三首歌', mock.baseUrl, mock.expectedToken, 10)).items[0];

      await rm.enqueueTrack(qRoom, s1, { name: 'U1', bypassRules: true });
      await rm.enqueueTrack(qRoom, s2, { name: 'U2', bypassRules: true });
      await rm.enqueueTrack(qRoom, s3, { name: 'U3', bypassRules: true });

      await waitFor(() => rm.getRoomState(qRoom).playback.currentTrack?.title === '测试歌曲');
      await waitFor(() => rm.getRoomState(qRoom).playback.externalPlaybackStarted === true);

      // Pause must NOT trigger auto-advance
      await rm.updatePlayback(qRoom, { isPlaying: false }, { fromUser: true });
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(rm.getRoomState(qRoom).playback.currentTrack?.title, '测试歌曲');
      await rm.updatePlayback(qRoom, { isPlaying: true }, { fromUser: true });

      // WS disconnect must NOT falsely trigger natural finish
      mock.disconnectAllWs(1006);
      await waitFor(() => mock.wsClients.size >= 1, 5000);
      assert.equal(rm.getRoomState(qRoom).playback.currentTrack?.title, '测试歌曲');

      // Simulate near end (238.5s / 240s) then natural finish (IDLE, current: null)
      mock.resetRequests();
      mock.positionMs = 238500;
      mock.durationMs = 240000;
      mock.sampledAtMs = Date.now();
      mock.broadcastWs({
        domain: 'player-playback',
        direction: 'inside-out',
        event: 'PLAYBACK_UPDATED',
        playbackContext: 'normal-playback',
        playerState: 'PLAYING',
        positionMs: 238500,
        durationMs: 240000,
        sampledAtMs: mock.sampledAtMs,
        updatedAt: Date.now(),
      });
      await waitFor(() => rm.getRoomState(qRoom).playback.positionSec >= 238);

      mock.playerState = 'IDLE';
      mock.current = null;
      mock.positionMs = 0;
      mock.sampledAtMs = Date.now();
      mock.broadcastWs({
        domain: 'player-playback',
        direction: 'inside-out',
        event: 'PLAYBACK_UPDATED',
        playbackContext: 'normal-playback',
        current: null,
        playerState: 'IDLE',
        positionMs: 0,
        durationMs: 240000,
        sampledAtMs: mock.sampledAtMs,
        updatedAt: Date.now(),
      });
      // Send a duplicate IDLE event right after to prove single-fire guard
      mock.broadcastWs({
        domain: 'player-playback',
        direction: 'inside-out',
        event: 'STATUS',
        playbackContext: 'normal-playback',
        current: null,
        playerState: 'IDLE',
        positionMs: 0,
        durationMs: 240000,
        sampledAtMs: mock.sampledAtMs,
        updatedAt: Date.now(),
      });

      await waitFor(() => rm.getRoomState(qRoom).playback.currentTrack?.title === '第二首歌');
      const playReqsAfterEnd = mock.requests.filter((r) => r.method === 'POST' && r.path === '/stage/player/play');
      assert.equal(playReqsAfterEnd.length, 1);
      assert.deepEqual(playReqsAfterEnd[0].body, { songId: 'netease:222222', appendToQueue: false });
      const nextCtrlReqs = mock.requests.filter(
        (r) => r.method === 'POST' && r.path === '/stage/player/control' && (r.body as { action?: string })?.action === 'next',
      );
      assert.equal(nextCtrlReqs.length, 0, 'Must never call Folia next; Vespertide owns queue order');
      assert.equal(rm.getRoomState(qRoom).queue.length, 1);
      assert.equal(rm.getRoomState(qRoom).queue[0].title, '第三首歌');
      passed.push('11. 3 首 Folia 队列按序播放；暂停/WS 断开不误切；自然播完仅切下一首一次且不调用 Folia next');

      // ------------------------------------------------------------------
      // Test 13: Rapid track switch with delayed first play -> stale async doesn't overwrite track 2
      // ------------------------------------------------------------------
      {
        mock.playDelayBySongRef.set('netease:123456', 350);
        mock.playDelayBySongRef.delete('netease:333333');
        const enqDelayed = await rm.enqueueTrack(qRoom, s1, { name: 'Fast1', bypassRules: true });
        assert.ok(enqDelayed.track);
        const targetTrack1Id = enqDelayed.track.id;
        const targetTrack3Id = rm.getRoomState(qRoom).queue.find((t) => t.title === '第三首歌')!.id;

        const p1 = rm.playTrackNow(qRoom, targetTrack1Id);
        await new Promise((r) => setTimeout(r, 40));
        const p2 = rm.playTrackNow(qRoom, targetTrack3Id);
        await Promise.all([p1, p2]);
        await new Promise((r) => setTimeout(r, 420));

        const finalState = rm.getRoomState(qRoom);
        assert.equal(finalState.playback.currentTrack?.title, '第三首歌');
        assert.equal(finalState.playback.isPlaying, true);
        mock.playDelayBySongRef.clear();
        passed.push('13. 连续快速切歌且前一次请求延迟返回时，代数序号防竞态阻止旧状态覆盖新曲目');
      }

      // ------------------------------------------------------------------
      // Test 12: Disable Folia -> releases WS & timers, non-Folia local playback unaffected
      // ------------------------------------------------------------------
      {
        const disabled = await rm.configureFoliaBridge(qRoom, { enabled: false });
        assert.equal(disabled.foliaBridge.enabled, false);
        assert.equal(disabled.foliaBridge.connected, false);
        assert.equal(disabled.foliaBridge.connectionState, 'disabled');
        await waitFor(() => mock.wsClients.size === 0);

        // Enqueue a direct external URL track to verify local playback engine still works cleanly
        rm.updateRules(qRoom, { enabledSources: ['netease', 'bilibili_video', 'folia'] });
        const localEnq = await rm.enqueueTrack(
          qRoom,
          {
            source: 'direct',
            mediaKind: 'audio',
            sourceId: 'local-audio-1',
            title: '本地直链测试曲',
            artist: '本地歌手',
            coverUrl: '',
            durationSec: 120,
            directUrl: 'https://example.com/audio.mp3',
          },
          { name: '主播', bypassRules: true },
        );
        assert.ok(localEnq.track);
        await rm.playTrackNow(qRoom, localEnq.track.id);
        const localSt = rm.getRoomState(qRoom);
        assert.equal(localSt.playback.playbackEngine, 'local');
        assert.equal(localSt.playback.resolvedStreamUrl, 'https://example.com/audio.mp3');
        passed.push('12. 关闭 Folia 联动后彻底释放 WS 连接与定时器，其他本地音源播放不受影响');
      }
    }

    // ------------------------------------------------------------------
    // Test 14: Restart persistence -> restores Folia config, decrypts vault Token, auto-reconnects, keeps foliaSongRef
    // ------------------------------------------------------------------
    {
      const pRoom = 'FOLIAP';
      rm.getOrCreateRoom(pRoom);
      rm.updateRules(pRoom, { enabledLocalSources: [], idleAutoPlay: false });
      await rm.configureFoliaBridge(pRoom, {
        enabled: true,
        baseUrl: mock.baseUrl,
        token: mock.expectedToken,
        takeoverMode: true,
      });
      const s1 = (await searchFoliaStageDetailed('测试歌曲', mock.baseUrl, mock.expectedToken, 10)).items[0];
      const s2 = (await searchFoliaStageDetailed('第二首歌', mock.baseUrl, mock.expectedToken, 10)).items[0];
      await rm.enqueueTrack(pRoom, s1, { name: 'P1', bypassRules: true });
      await rm.enqueueTrack(pRoom, s2, { name: 'P2', bypassRules: true });
      rm.addIdleTrack(pRoom, s2);
      await waitFor(() => rm.getRoomState(pRoom).playback.currentTrack?.title === '测试歌曲');

      // Flush and shut down first RoomManager
      rm.dispose();
      await waitFor(() => mock.wsClients.size === 0);

      // Start fresh RoomManager pointing at the same tempDataDir
      const rm2 = new RoomManager();
      try {
        await waitFor(
          () => {
            const st = rm2.getRoomState(pRoom);
            return st.foliaBridge.connected === true && st.foliaBridge.wsConnected === true;
          },
          5000,
        );
        const restored = rm2.getRoomState(pRoom);
        assert.equal(restored.foliaBridge.enabled, true);
        assert.equal(restored.foliaBridge.hasToken, true);
        assert.equal(restored.foliaBridge.baseUrl, mock.baseUrl);
        assert.equal(restored.queue[0]?.foliaSongRef, 'netease:222222');
        assert.equal(restored.queue[0]?.foliaProvider, 'netease');
        assert.ok(restored.idlePlaylist.some((t) => t.foliaSongRef === 'netease:222222'));
        passed.push('14. 重启后自动恢复 Folia 配置与加密存储 Token、自动重连监控并保留队列/空闲歌单中的 songRef');
      } finally {
        rm2.dispose();
      }
    }

    console.log('\n=== Folia 0.8.4 Compatibility Test Suite Results ===');
    for (const line of passed) {
      console.log(`PASS: ${line}`);
    }
    console.log(`Total Passed: ${passed.length}/14\n`);
  } finally {
    rm.dispose();
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await mock.stop();
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  process.exit(1);
});
