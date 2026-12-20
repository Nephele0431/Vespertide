/**
 * Vespertide 1.2.1 Exact 33-Case Spec Parity Verification (A01–A15, B01–B12, C01–C06)
 *
 * Strictly executes every single case defined in the 1.2.1 acceptance checklist
 * 1-to-1 against the real backend modules (`RoomManager`, `FoliaPlayerMonitor`,
 * `mediaProviders`, `foliaBridge`, `isSafeImageSrc`), using local mock HTTP/WS servers.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { RoomManager } from '../server/roomManager.ts';
import {
  isCompatibleLocalFailover,
  normalizeCoverUrl,
  verifyQQMusicCookieDetailed,
} from '../server/mediaProviders.ts';
import { checkFoliaStageConnection, searchFoliaStage } from '../server/foliaBridge.ts';
import { FoliaPlayerMonitor } from '../server/foliaPlayerMonitor.ts';
import { isSafeImageSrc } from '../src/utils/format.ts';
import type { SearchResultItem } from '../src/types.ts';

interface CaseResult {
  id: string;
  name: string;
  ok: boolean;
  error?: string;
}

const results: CaseResult[] = [];
const tempDirs: string[] = [];

function makeTempDir(tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vespertide-spec33-${tag}-`));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runCase(id: string, name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    results.push({ id, name, ok: true });
    console.log(`[PASS] ${id} - ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ id, name, ok: false, error: message });
    console.error(`[FAIL] ${id} - ${name}: ${message}`);
  }
}

interface MockSpecFolia {
  baseUrl: string;
  validToken: string;
  statusMode: 'normal' | 'auth_401' | 'unavailable_503';
  playHandler?: (body: Record<string, unknown>) => { status: number; body: unknown } | null;
  pauseMode: 'ok' | 'network_drop';
  state: {
    playerState: 'IDLE' | 'PLAYING' | 'PAUSED';
    playbackContext: string;
    current: { id: string; source: string; title: string; artist: string; durationMs: number } | null;
    positionMs: number;
    durationMs: number;
    sampledAtMs: number;
  };
  metrics: {
    playPayloads: Array<Record<string, unknown>>;
    searchCalls: number;
    controlCalls: Array<Record<string, unknown>>;
    wsConnections: number;
  };
  pushWsEvent: (payload: Record<string, unknown>) => void;
  closeAllWs: () => void;
  close: () => Promise<void>;
}

async function createSpecFoliaServer(validToken = 'spec33-token'): Promise<MockSpecFolia> {
  const mock: MockSpecFolia = {
    baseUrl: '',
    validToken,
    statusMode: 'normal',
    pauseMode: 'ok',
    state: {
      playerState: 'IDLE',
      playbackContext: 'stage-session',
      current: null,
      positionMs: 0,
      durationMs: 0,
      sampledAtMs: Date.now(),
    },
    metrics: {
      playPayloads: [],
      searchCalls: 0,
      controlCalls: [],
      wsConnections: 0,
    },
    pushWsEvent: () => {},
    closeAllWs: () => {},
    close: async () => {},
  };

  const buildStatus = () => ({
    domain: 'player-playback',
    direction: 'inside-out',
    playbackContext: mock.state.playbackContext,
    current: mock.state.current,
    playerState: mock.state.playerState,
    positionMs: mock.state.positionMs,
    durationMs: mock.state.durationMs,
    sampledAtMs: mock.state.sampledAtMs,
    updatedAt: Date.now(),
    controlCapabilities: { play: true, pause: true, resume: true, seek: true, previous: true, next: true },
  });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (reqUrl.pathname === '/stage/health') {
      return sendJson(200, { enabled: true, modeEnabled: true, source: 'stage-api', port: 0, activeEntryKind: null });
    }

    if (auth !== `Bearer ${mock.validToken}`) {
      return sendJson(401, { code: 'UNAUTHORIZED', message: 'Invalid Bearer token' });
    }

    if (reqUrl.pathname === '/stage/player/status' && req.method === 'GET') {
      if (mock.statusMode === 'auth_401') return sendJson(401, { code: 'UNAUTHORIZED', message: 'Expired' });
      if (mock.statusMode === 'unavailable_503') return sendJson(503, { code: 'STAGE_UNAVAILABLE', message: 'Busy' });
      return sendJson(200, buildStatus());
    }

    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

      if (reqUrl.pathname === '/stage/player/search') {
        mock.metrics.searchCalls += 1;
        const q = String(body.query || '');
        if (q.includes('QQTargetSong')) {
          return sendJson(200, {
            provider: 'netease',
            songs: [
              {
                songId: '5',
                provider: 'netease',
                songRef: 'netease:5',
                title: 'QQTargetSong',
                artist: 'TargetSinger',
                durationMs: 215000,
              },
            ],
          });
        }
        return sendJson(200, {
          provider: 'netease',
          songs: [
            {
              songId: '101',
              provider: 'netease',
              songRef: 'netease:101',
              title: q || 'Folia Track',
              artist: 'Artist',
              durationMs: 200000,
            },
          ],
        });
      }

      if (reqUrl.pathname === '/stage/player/play') {
        mock.metrics.playPayloads.push(body);
        if (mock.playHandler) {
          const custom = mock.playHandler(body);
          if (custom) return sendJson(custom.status, custom.body);
        }
        const rawSongId = String(body.songId || '');
        const idx = rawSongId.indexOf(':');
        const source = idx > 0 ? rawSongId.slice(0, idx) : 'netease';
        const id = idx > 0 ? rawSongId.slice(idx + 1) : rawSongId;
        mock.state.current = { id, source, title: id, artist: 'Artist', durationMs: 240000 };
        mock.state.playerState = 'PLAYING';
        mock.state.positionMs = 1000;
        mock.state.durationMs = 240000;
        mock.state.sampledAtMs = Date.now();
        return sendJson(200, { ok: true, status: buildStatus() });
      }

      if (reqUrl.pathname === '/stage/player/control') {
        mock.metrics.controlCalls.push(body);
        if (body.action === 'pause') {
          if (mock.pauseMode === 'network_drop') {
            req.socket.destroy();
            return;
          }
          mock.state.playerState = 'PAUSED';
          mock.state.sampledAtMs = Date.now();
          return sendJson(200, { ok: true });
        }
        if (body.action === 'resume') {
          mock.state.playerState = 'PLAYING';
          return sendJson(200, { ok: true });
        }
        if (body.action === 'seek') {
          mock.state.positionMs = Number(body.positionMs || 0);
          return sendJson(200, { ok: true });
        }
      }
    }

    return sendJson(404, { code: 'NOT_FOUND' });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${mock.validToken}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      mock.metrics.wsConnections += 1;
      ws.send(JSON.stringify({ event: 'STATUS', ...buildStatus() }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  mock.baseUrl = `http://127.0.0.1:${port}`;
  mock.pushWsEvent = (payload) => {
    const text = JSON.stringify(payload);
    for (const c of wss.clients) {
      if (c.readyState === 1) c.send(text);
    }
  };
  mock.closeAllWs = () => {
    for (const c of wss.clients) c.close();
  };
  mock.close = async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return mock;
}

function makeTrackItem(id: string, title: string, source: SearchResultItem['source'] = 'folia', provider = 'netease'): SearchResultItem {
  return {
    sourceId: id,
    source,
    mediaKind: 'audio',
    title,
    artist: 'Tester',
    coverUrl: '',
    durationSec: 240,
    ...(source === 'folia' ? { foliaSongRef: `${provider}:${id}`, foliaProvider: provider, extraId: provider } : {}),
  };
}

async function enqueueThreeTracks(rm: RoomManager, roomCode: string, t1: SearchResultItem, t2: SearchResultItem, t3: SearchResultItem) {
  rm.replaceIdlePlaylist(roomCode, []);
  const r1 = await rm.enqueueTrack(roomCode, t1, { name: 'Host', bypassRules: true });
  const r2 = await rm.enqueueTrack(roomCode, t2, { name: 'Host', bypassRules: true });
  const r3 = await rm.enqueueTrack(roomCode, t3, { name: 'Host', bypassRules: true });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
}

async function main() {
  console.log('=== Vespertide 1.2.1 Exact 33-Case Spec Parity Suite (A01–A15, B01–B12, C01–C06) ===');
  const origFetch = globalThis.fetch;

  // ---------- GROUP A (A01–A15) ----------

  await runCase('A01', 'Legacy Kugou-only config migrates to empty enabledLocalSources', () => {
    const dir = makeTempDir('a01');
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({
      'STUDIO-01': { schemaVersion: 1, roomCode: 'STUDIO-01', roomName: 'A01', rules: { enabledSources: ['kugou'], autoVipFallback: false }, overlay: {}, idlePlaylist: [], bilibiliRoomId: '', queue: [] },
    }));
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      assert.deepEqual(rm.getRoomState('STUDIO-01').rules.enabledLocalSources, []);
    } finally {
      rm.dispose();
    }
  });

  await runCase('A02', 'Legacy Folia-only config migrates to empty enabledLocalSources while Folia exclusive search still works', async () => {
    const dir = makeTempDir('a02');
    const folia = await createSpecFoliaServer();
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({
      'STUDIO-01': { schemaVersion: 1, roomCode: 'STUDIO-01', roomName: 'A02', rules: { enabledSources: ['folia'], autoVipFallback: false }, overlay: {}, idlePlaylist: [], bilibiliRoomId: '', queue: [] },
    }));
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      assert.deepEqual(rm.getRoomState('STUDIO-01').rules.enabledLocalSources, []);
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      const ctx = rm.getFoliaSearchContext('STUDIO-01');
      assert.ok(ctx);
      const searchRes = await searchFoliaStage('FoliaSong', ctx.baseUrl, ctx.token, 10);
      assert.ok(Array.isArray(searchRes) && searchRes.length >= 1);
      assert.equal(folia.metrics.searchCalls, 1);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('A03', 'Legacy QQ + autoVipFallback migrates bilibiliSourceMode to fallback_only', () => {
    const dir = makeTempDir('a03');
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({
      'STUDIO-01': { schemaVersion: 1, roomCode: 'STUDIO-01', roomName: 'A03', rules: { enabledSources: ['qqmusic'], autoVipFallback: true }, overlay: {}, idlePlaylist: [], bilibiliRoomId: '', queue: [] },
    }));
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const r = rm.getRoomState('STUDIO-01').rules;
      assert.deepEqual(r.enabledLocalSources, ['qqmusic']);
      assert.equal(r.bilibiliSourceMode, 'fallback_only');
    } finally {
      rm.dispose();
    }
  });

  await runCase('A04 ★', 'Legacy NetEase+QQ with defaultSource=qqmusic puts qqmusic first in sourcePriority and normalizes defaultSource=auto', () => {
    const dir = makeTempDir('a04');
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({
      'STUDIO-01': { schemaVersion: 1, roomCode: 'STUDIO-01', roomName: 'A04', rules: { enabledSources: ['netease', 'qqmusic'], defaultSource: 'qqmusic', autoVipFallback: false }, overlay: {}, idlePlaylist: [], bilibiliRoomId: '', queue: [] },
    }));
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const r = rm.getRoomState('STUDIO-01').rules;
      assert.equal(r.sourcePriority[0], 'qqmusic');
      assert.equal(r.defaultSource, 'auto');
      assert.ok(r.enabledLocalSources.includes('netease') && r.enabledLocalSources.includes('qqmusic'));
    } finally {
      rm.dispose();
    }
  });

  await runCase('A05', 'Legacy autoVipFallback=false migrates to localPlaybackPolicy.enableFailover=false', () => {
    const dir = makeTempDir('a05');
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({
      'STUDIO-01': { schemaVersion: 1, roomCode: 'STUDIO-01', roomName: 'A05', rules: { enabledSources: ['netease'], autoVipFallback: false }, overlay: {}, idlePlaylist: [], bilibiliRoomId: '', queue: [] },
    }));
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      assert.equal(rm.getRoomState('STUDIO-01').rules.localPlaybackPolicy.enableFailover, false);
    } finally {
      rm.dispose();
    }
  });

  await runCase('A06', 'Legacy Kugou track marked retiredSource=true, data preserved, manual rematch succeeds', () => {
    const dir = makeTempDir('a06');
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({
      'STUDIO-01': {
        schemaVersion: 1, roomCode: 'STUDIO-01', roomName: 'A06', rules: { enabledSources: ['netease', 'kugou'] }, overlay: {}, bilibiliRoomId: '', queue: [],
        idlePlaylist: [{ id: 'kg1', sourceId: 'h1', source: 'kugou', mediaKind: 'audio', title: 'OldKG', artist: 'Singer', coverUrl: 'https://imge.kugou.com/a.jpg', durationSec: 200, requesterName: '空闲歌单', addedAt: 1, isIdleTrack: true }],
      },
    }));
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const t = rm.getRoomState('STUDIO-01').idlePlaylist[0];
      assert.equal(t.retiredSource, true);
      assert.equal(t.title, 'OldKG');
      assert.equal(t.coverUrl, '');
      rm.rematchTrack('STUDIO-01', 'idle', 'kg1', { sourceId: '555', source: 'netease', mediaKind: 'audio', title: 'OldKG', artist: 'Singer', coverUrl: '', durationSec: 200 });
      const after = rm.getRoomState('STUDIO-01').idlePlaylist[0];
      assert.equal(after.source, 'netease');
      assert.equal(after.retiredSource, false);
    } finally {
      rm.dispose();
    }
  });

  await runCase('A07 ★', 'Valid cover URL processed by backend normalizeCoverUrl passes frontend isSafeImageSrc', () => {
    const normalized = normalizeCoverUrl('https://p1.music.126.net/abc123/cover.jpg');
    assert.ok(normalized.startsWith('/api/proxy/image?url='));
    assert.equal(isSafeImageSrc(normalized), true);
    assert.equal(isSafeImageSrc('javascript:alert(1)'), false);
    assert.equal(isSafeImageSrc('data:image/svg+xml,<svg/>'), false);
    assert.equal(isSafeImageSrc('//evil.example/a.png'), false);
  });

  await runCase('A08 ★', 'Same title, Alice vs Bob, 218s vs 221s -> rejected by isCompatibleLocalFailover', () => {
    const ok = isCompatibleLocalFailover(
      { title: '夜曲', artist: 'Alice', durationSec: 218 },
      { title: '夜曲', artist: 'Bob', durationSec: 221 },
    );
    assert.equal(ok, false);
  });

  await runCase('A09', 'Same artist Original vs Live -> rejected by isCompatibleLocalFailover', () => {
    const ok = isCompatibleLocalFailover(
      { title: '晴天', artist: '周杰伦', durationSec: 269 },
      { title: '晴天 (Live)', artist: '周杰伦', durationSec: 272 },
    );
    assert.equal(ok, false);
  });

  await runCase('A10 ★', 'Unknown future schemaVersion: 33 rejected even with valid roomName', async () => {
    const dir = makeTempDir('a10');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const bad = { schemaVersion: 33, roomName: 'Valid Future Room' };
      const preview = rm.previewPortableConfigImport(bad);
      assert.equal(preview.valid, false);
      await assert.rejects(() => rm.importPortableConfig('STUDIO-01', bad as never));
      assert.notEqual(rm.getRoomState('STUDIO-01').roomName, 'Valid Future Room');
    } finally {
      rm.dispose();
    }
  });

  await runCase('A11 ★', 'Local maxQueueSize=77 preserved after importing v1 rules containing only commandPrefix', async () => {
    const dir = makeTempDir('a11');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.updateRules('STUDIO-01', { maxQueueSize: 77 });
      await rm.importPortableConfig('STUDIO-01', { schemaVersion: 1, rules: { commandPrefix: '点播' } });
      const r = rm.getRoomState('STUDIO-01').rules;
      assert.equal(r.maxQueueSize, 77);
      assert.equal(r.commandPrefix, '点播');
    } finally {
      rm.dispose();
    }
  });

  await runCase('A12 ★', 'Importing Folia takeoverMode from local switches engine/monitor consistently; failure preserves original state', async () => {
    const dir = makeTempDir('a12');
    const folia = await createSpecFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: false, autoConnectOnStartup: false });
      await rm.importPortableConfig('STUDIO-01', { schemaVersion: 2, foliaPreferences: { enabled: true, takeoverMode: true, autoConnectOnStartup: true } });
      assert.equal(rm.getRoomState('STUDIO-01').foliaBridge.takeoverMode, true);
      assert.equal(rm.getRoomState('STUDIO-01').playback.playbackEngine, 'folia');

      // Now play a song and break pause -> importing takeoverMode: false MUST fail & preserve original state
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      folia.pauseMode = 'network_drop';
      await assert.rejects(() => rm.importPortableConfig('STUDIO-01', { schemaVersion: 2, roomName: 'ShouldNotApply', foliaPreferences: { takeoverMode: false } }));
      assert.equal(rm.getRoomState('STUDIO-01').foliaBridge.takeoverMode, true);
      assert.notEqual(rm.getRoomState('STUDIO-01').roomName, 'ShouldNotApply');
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('A13 ★', '240s track manually stopped at 10s (IDLE, current=null) NEVER auto-advances', () => {
    let endedCount = 0;
    const monitor = new FoliaPlayerMonitor({
      roomCode: 'A13',
      onStateChange: () => {},
      onManagedTrackEnded: () => { endedCount += 1; },
    });
    try {
      monitor.setManagedTrack({ trackId: 't1', songRef: 'netease:1', title: 'T1', durationSec: 240 });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'PLAYING', current: { id: '1', source: 'netease', title: 'T1', artist: 'A', durationMs: 240000 }, positionMs: 10000, durationMs: 240000, sampledAtMs: Date.now() });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'IDLE', current: null, positionMs: 0, durationMs: 0, sampledAtMs: Date.now() });
      assert.equal(endedCount, 0);
    } finally {
      monitor.stop();
    }
  });

  await runCase('A14', 'Pausing mid-playback NEVER triggers auto-advance', () => {
    let endedCount = 0;
    const monitor = new FoliaPlayerMonitor({
      roomCode: 'A14',
      onStateChange: () => {},
      onManagedTrackEnded: () => { endedCount += 1; },
    });
    try {
      monitor.setManagedTrack({ trackId: 't1', songRef: 'netease:1', title: 'T1', durationSec: 240 });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'PLAYING', current: { id: '1', source: 'netease', title: 'T1', artist: 'A', durationMs: 240000 }, positionMs: 120000, durationMs: 240000, sampledAtMs: Date.now() });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'PAUSED', current: { id: '1', source: 'netease', title: 'T1', artist: 'A', durationMs: 240000 }, positionMs: 120500, durationMs: 240000, sampledAtMs: Date.now() });
      assert.equal(endedCount, 0);
    } finally {
      monitor.stop();
    }
  });

  await runCase('A15', '240s track ending near 239.9s advances ONCE even on duplicate IDLE frames', () => {
    let endedCount = 0;
    const monitor = new FoliaPlayerMonitor({
      roomCode: 'A15',
      onStateChange: () => {},
      onManagedTrackEnded: () => { endedCount += 1; },
    });
    try {
      monitor.setManagedTrack({ trackId: 't1', songRef: 'netease:1', title: 'T1', durationSec: 240 });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'PLAYING', current: { id: '1', source: 'netease', title: 'T1', artist: 'A', durationMs: 240000 }, positionMs: 239900, durationMs: 240000, sampledAtMs: Date.now() });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'IDLE', current: null, positionMs: 0, durationMs: 0, sampledAtMs: Date.now() });
      monitor.applyIncomingEvent({ event: 'STATUS', playerState: 'IDLE', current: null, positionMs: 0, durationMs: 0, sampledAtMs: Date.now() });
      assert.equal(endedCount, 1);
    } finally {
      monitor.stop();
    }
  });

  // ---------- GROUP B (B01–B12) ----------

  await runCase('B01', 'health 200 + player/status 401 -> auth_failed, connected=false', async () => {
    const folia = await createSpecFoliaServer();
    try {
      const check = await checkFoliaStageConnection(folia.baseUrl, 'wrong-token');
      assert.equal(check.connected, false);
      assert.equal(check.connectionState, 'auth_failed');
    } finally {
      await folia.close();
    }
  });

  await runCase('B02', 'Valid auth + IDLE & current=null -> connected=true, playerState=IDLE', async () => {
    const folia = await createSpecFoliaServer();
    try {
      const check = await checkFoliaStageConnection(folia.baseUrl, folia.validToken);
      assert.equal(check.connected, true);
      assert.equal(check.playerStatus?.playerState, 'IDLE');
      assert.equal(check.playerStatus?.current, null);
    } finally {
      await folia.close();
    }
  });

  await runCase('B03', 'Exclusive play sends songId="netease:1", appendToQueue=false, confirmed PLAYING, localPlayCount=0', async () => {
    const dir = makeTempDir('b03');
    const folia = await createSpecFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 3, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      assert.equal(folia.metrics.playPayloads[0].songId, 'netease:1');
      assert.equal(folia.metrics.playPayloads[0].appendToQueue, false);
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, true);
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
      assert.equal(st.queue.length, 2);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B04 ★', 'POST /play 200 but status remains IDLE -> isPlaying=false, unconfirmed, preserves T1 + [T2, T3]', async () => {
    const dir = makeTempDir('b04');
    const folia = await createSpecFoliaServer();
    folia.playHandler = () => ({ status: 200, body: { ok: true } });
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 2, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(st.playback.foliaConfirmationState, 'unconfirmed');
      assert.equal(st.playback.currentTrack?.title, 'T1');
      assert.deepEqual(st.queue.map((q) => q.title), ['T2', 'T3']);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B05 ★', 'POST /play 200 but GET /player/status returns 503 -> unconfirmed, preserves T1 + [T2, T3]', async () => {
    const dir = makeTempDir('b05');
    const folia = await createSpecFoliaServer();
    folia.playHandler = () => {
      folia.statusMode = 'unavailable_503';
      return { status: 200, body: { ok: true } };
    };
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 2, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(st.playback.foliaConfirmationState, 'unconfirmed');
      assert.equal(st.playback.currentTrack?.title, 'T1');
      assert.deepEqual(st.queue.map((q) => q.title), ['T2', 'T3']);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B06 ★', 'Folia playing another song -> not confirmed as T1, cannot pause/seek foreign song', async () => {
    const dir = makeTempDir('b06');
    const folia = await createSpecFoliaServer();
    folia.playHandler = () => {
      folia.state.current = { id: '999', source: 'qqmusic', title: 'Foreign', artist: 'Other', durationMs: 200000 };
      folia.state.playerState = 'PLAYING';
      folia.state.positionMs = 15000;
      return { status: 200, body: { ok: true } };
    };
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 2, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      assert.equal(rm.getRoomState('STUDIO-01').playback.foliaConfirmationState, 'unconfirmed');
      folia.metrics.controlCalls.length = 0;
      await rm.updatePlayback('STUDIO-01', { isPlaying: false }, { fromUser: true });
      await rm.updatePlayback('STUDIO-01', { positionSec: 40 }, { fromUser: true });
      assert.equal(folia.metrics.controlCalls.length, 0);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B07', 'POST /play returns 401 -> preserves T1 + [T2, T3] and marks auth_failed', async () => {
    const dir = makeTempDir('b07');
    const folia = await createSpecFoliaServer();
    folia.playHandler = () => ({ status: 401, body: { code: 'UNAUTHORIZED', message: 'Invalid token' } });
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 2, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.foliaBridge.connectionState, 'auth_failed');
      assert.equal(st.playback.currentTrack?.title, 'T1');
      assert.deepEqual(st.queue.map((q) => q.title), ['T2', 'T3']);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B08 ★', 'POST /play returns 503 STAGE_PLAY_UNAVAILABLE -> preserves T1 + [T2, T3], no cascade to T3', async () => {
    const dir = makeTempDir('b08');
    const folia = await createSpecFoliaServer();
    folia.playHandler = () => ({ status: 503, body: { code: 'STAGE_PLAY_UNAVAILABLE', message: 'Busy' } });
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 2, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.currentTrack?.title, 'T1');
      assert.deepEqual(st.queue.map((q) => q.title), ['T2', 'T3']);
      assert.equal(folia.metrics.playPayloads.length, 1);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B09 ★', 'POST /play returns 504 STAGE_PLAY_TIMEOUT -> preserves queue and reconciles real status first', async () => {
    const dir = makeTempDir('b09');
    const folia = await createSpecFoliaServer();
    folia.playHandler = () => {
      // Simulate Folia actually started T1 despite 504 timeout
      folia.state.current = { id: '1', source: 'netease', title: 'T1', artist: 'Tester', durationMs: 240000 };
      folia.state.playerState = 'PLAYING';
      folia.state.positionMs = 1500;
      folia.state.sampledAtMs = Date.now();
      return { status: 504, body: { code: 'STAGE_PLAY_TIMEOUT', message: 'Timeout' } };
    };
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 2, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.currentTrack?.title, 'T1');
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.deepEqual(st.queue.map((q) => q.title), ['T2', 'T3']);
      assert.equal(folia.metrics.playPayloads.length, 1);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B10', 'T1 plays ok, T2 returns single-track invalid ref -> recorded once, auto-advances to T3 and confirms PLAYING', async () => {
    const dir = makeTempDir('b10');
    const folia = await createSpecFoliaServer();
    folia.playHandler = (body) => {
      if (body.songId === 'netease:2') {
        return { status: 400, body: { code: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID', message: 'Invalid song ref' } };
      }
      return null;
    };
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 3, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      assert.equal(rm.getRoomState('STUDIO-01').playback.currentTrack?.title, 'T1');
      await rm.playNext('STUDIO-01');
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.currentTrack?.title, 'T3');
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.equal(st.failedTracks.filter((f) => f.title === 'T2').length, 1);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B11', 'Normal QQ track searched in Folia -> hits netease:5, plays netease:5 (NOT raw QQ ID), confirms PLAYING', async () => {
    const dir = makeTempDir('b11');
    const folia = await createSpecFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 3, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      rm.replaceIdlePlaylist('STUDIO-01', []);
      const qqItem: SearchResultItem = {
        sourceId: '0039MnYb0qxYhV',
        source: 'qqmusic',
        mediaKind: 'audio',
        title: 'QQTargetSong',
        artist: 'TargetSinger',
        coverUrl: '',
        durationSec: 215,
      };
      await rm.enqueueTrack('STUDIO-01', qqItem, { name: 'Host', bypassRules: true });
      assert.equal(folia.metrics.searchCalls, 1);
      assert.equal(folia.metrics.playPayloads.length, 1);
      assert.equal(folia.metrics.playPayloads[0].songId, 'netease:5');
      assert.equal(rm.getRoomState('STUDIO-01').playback.foliaConfirmationState, 'confirmed');
      assert.equal(rm.getRoomState('STUDIO-01').playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B12 ★', 'Single idle track resolves ok but fails browser decode (failover=false, skipWhenAllFailed=true) -> bounded stop without infinite replay', async () => {
    const dir = makeTempDir('b12');
    let resolveCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/song/enhance/player/url')) return new Response(JSON.stringify({ code: 200, data: [] }), { status: 200 });
      if (url.includes('outer/url?id=777.mp3')) {
        resolveCount += 1;
        return new Response(new Uint8Array(65536), { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': '65536' } });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.updateRules('STUDIO-01', {
        enabledLocalSources: ['netease'],
        bilibiliSourceMode: 'disabled',
        localPlaybackPolicy: { enableFailover: false, skipWhenAllFailed: true, resolveTimeoutSec: 5, maxFailoverAttempts: 0 },
      });
      rm.replaceIdlePlaylist('STUDIO-01', [{
        id: 'idle-only-1', sourceId: '777', source: 'netease', mediaKind: 'audio', title: 'DecodeFailIdle', artist: 'Singer', coverUrl: '', durationSec: 180, requesterName: '空闲歌单', addedAt: 1, isIdleTrack: true,
      }]);
      await rm.playNext('STUDIO-01');
      const active = rm.getRoomState('STUDIO-01').playback.currentTrack;
      assert.ok(active && active.sourceId === '777');
      assert.equal(resolveCount, 1);

      // Browser reports decode error on this single idle track
      const errRes = await rm.reportLocalPlaybackError('STUDIO-01', active.id, 'MEDIA_ERR_DECODE');
      assert.equal(errRes.ok, true);
      assert.equal(errRes.recovered, false);
      assert.equal(rm.getRoomState('STUDIO-01').playback.isPlaying, false);
      assert.equal(resolveCount, 1, 'Must stop boundedly without infinitely re-activating the same single idle track');
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
    }
  });

  // ---------- GROUP C (C01–C06) ----------

  await runCase('C01', 'Startup account re-verification on network error preserves login and marks pending', async () => {
    const dir = makeTempDir('c01');
    globalThis.fetch = (async () => { throw new Error('ENETUNREACH'); }) as typeof fetch;
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.setBilibiliSession('STUDIO-01', 'SESSDATA=valid-bili', { loggedIn: true, uid: '1', nickname: 'Anchor', verificationStatus: 'verified' });
      await rm.verifyRoomAccounts('STUDIO-01');
      const acc = rm.getRoomState('STUDIO-01').accounts.bilibili;
      assert.equal(acc.loggedIn, true);
      assert.equal(acc.verificationStatus, 'pending');
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
    }
  });

  await runCase('C02 ★', 'QQ Music public nickname only without valid session proof is judged invalid', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 0, session: { code: 1000, data: { isLogin: false } }, user: { code: 0, data: { nick: 'PublicOnly' } } }), { status: 200 })) as typeof fetch;
    try {
      const res = await verifyQQMusicCookieDetailed('uin=12345; qqmusic_key=bad');
      assert.equal(res.ok, false);
      assert.equal(res.status, 'invalid');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runCase('C03', 'Testing temporary invalid Folia Token preserves original saved valid Token', async () => {
    const dir = makeTempDir('c03');
    const folia = await createSpecFoliaServer('real-good-token');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: 'real-good-token', takeoverMode: true, autoConnectOnStartup: false });
      const badTest = await rm.testFoliaBridge('STUDIO-01', { token: 'temporary-bad-token' });
      assert.equal(badTest.result.connected, false);
      // Original saved token must still work with zero override!
      const realTest = await rm.testFoliaBridge('STUDIO-01');
      assert.equal(realTest.result.connected, true);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('C04 ★', 'autoDetectFoliaBridge with unverified candidate preserves existing valid config atomically', async () => {
    const dir = makeTempDir('c04');
    const folia = await createSpecFoliaServer('good-token');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: 'good-token', takeoverMode: true, autoConnectOnStartup: false });
      const badFile = path.join(dir, 'candidate.json');
      fs.writeFileSync(badFile, JSON.stringify({ baseUrl: folia.baseUrl, token: 'unverified-bad-token' }), 'utf8');
      const res = await rm.autoDetectFoliaBridge('STUDIO-01', badFile);
      assert.equal(res.ok, false);
      assert.equal(rm.getRoomState('STUDIO-01').foliaBridge.baseUrl, folia.baseUrl);
      assert.equal((await rm.testFoliaBridge('STUDIO-01')).result.connected, true);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('C05 ★', 'Disabling autoReconnect while WS connected takes effect immediately; disconnect does not reconnect', async () => {
    const dir = makeTempDir('c05');
    const folia = await createSpecFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: true, autoReconnect: true });
      await sleep(80);
      const countBefore = folia.metrics.wsConnections;
      assert.ok(countBefore >= 1);
      await rm.configureFoliaBridge('STUDIO-01', { autoReconnect: false });
      folia.closeAllWs();
      await sleep(1100);
      assert.equal(folia.metrics.wsConnections, countBefore);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('C06 ★', 'Switching Folia -> local when pause drops network & status unconfirmed keeps external mode, never starts local audio', async () => {
    const dir = makeTempDir('c06');
    const folia = await createSpecFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true, foliaConfirmMaxAttempts: 3, foliaConfirmIntervalMs: 20 });
    try {
      await rm.configureFoliaBridge('STUDIO-01', { enabled: true, baseUrl: folia.baseUrl, token: folia.validToken, takeoverMode: true, autoConnectOnStartup: false });
      await enqueueThreeTracks(rm, 'STUDIO-01', makeTrackItem('1', 'T1'), makeTrackItem('2', 'T2'), makeTrackItem('3', 'T3'));
      assert.equal(rm.getRoomState('STUDIO-01').playback.foliaConfirmationState, 'confirmed');

      // Drop network on pause -> cannot confirm Folia paused -> MUST refuse switch and keep external mode!
      folia.pauseMode = 'network_drop';
      await assert.rejects(() => rm.configureFoliaBridge('STUDIO-01', { takeoverMode: false }));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.foliaBridge.takeoverMode, true, 'Must stay in Folia takeover mode when pause is unconfirmed');
      assert.equal(st.playback.playbackEngine, 'folia');
      assert.equal(st.playback.resolvedStreamUrl, undefined, 'Must NEVER start local audio while Folia pause is unconfirmed');
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n=== Spec 33 Parity Summary: ${passed}/${results.length} PASSED ===`);
  if (passed !== results.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Spec 33 suite crashed:', err);
  process.exitCode = 1;
});
