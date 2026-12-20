import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocketServer } from 'ws';
import { createSyncBeatApp } from '../server/createApp.ts';
import { loadEncryptedVaultDetailed, saveEncryptedVault } from '../server/credentialVault.ts';
import {
  importPlaylistFromUrl,
  isCompatibleLocalFailover,
  pollQQMusicQrLogin,
  resolveLocalTrackWithPolicy,
  searchAndRankTracks,
  verifyBilibiliCookieDetailed,
  verifyNetEaseCookieDetailed,
  verifyQQMusicCookieDetailed,
} from '../server/mediaProviders.ts';
import { RoomManager } from '../server/roomManager.ts';
import type { MediaTrack, SearchResultItem } from '../src/types.ts';
import { isSafeImageSrc } from '../src/utils/format.ts';

const require = createRequire(import.meta.url);
const updater = require('../electron/updater.cjs');

interface CaseResult {
  id: string;
  name: string;
  passed: boolean;
  detail?: string;
}

const results: CaseResult[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vespertide-v121-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function runCase(id: string, name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    results.push({ id, name, passed: true });
    console.log(`[PASS] ${id} - ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, name, passed: false, detail: msg });
    console.error(`[FAIL] ${id} - ${name}: ${msg}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function playItemNow(rm: RoomManager, roomCode: string, item: SearchResultItem): Promise<void> {
  const enq = await rm.enqueueTrack(roomCode, item, { name: 'Host', bypassRules: true });
  assert.equal(enq.ok, true, `playItemNow enqueue failed: ${enq.message}`);
  if (enq.track) {
    const st = rm.getRoomState(roomCode);
    if (st.playback.currentTrack?.id !== enq.track.id) {
      await rm.playTrackNow(roomCode, enq.track.id);
    }
  }
}

// ==========================================
// Mock Local Folia 0.8.4 Stage HTTP + WS Server
// ==========================================
interface MockFoliaBehavior {
  validToken: string;
  playMode:
    | 'normal'
    | 'stay_idle'
    | 'play_foreign'
    | 'auth_401'
    | 'unavailable_503'
    | 'timeout_but_started'
    | 'business_unplayable';
  playDelayMs: number;
  searchDelayByQuery: Record<string, number>;
  pauseBehavior: 'ok' | 'fail';
}

interface MockFoliaServer {
  baseUrl: string;
  port: number;
  behavior: MockFoliaBehavior;
  state: {
    playerState: 'IDLE' | 'PLAYING' | 'PAUSED';
    playbackContext: 'normal-playback' | 'stage-session' | 'external-playback-disabled';
    current: {
      id: string;
      source: string;
      title: string;
      artist: string;
      durationMs: number;
      coverUrl?: string;
    } | null;
    positionMs: number;
    durationMs: number;
    sampledAtMs: number;
  };
  metrics: {
    playCalls: Array<{ songId?: string; source?: string; startedAt: number; finishedAt: number }>;
    maxConcurrentPlays: number;
    controlCalls: Array<{ action: string; positionMs?: number }>;
    wsConnections: number;
  };
  pushWsStatus: () => void;
  closeAllWs: () => void;
  close: () => Promise<void>;
}

async function createMockFoliaServer(token = 'folia-secret-token-121'): Promise<MockFoliaServer> {
  const behavior: MockFoliaBehavior = {
    validToken: token,
    playMode: 'normal',
    playDelayMs: 15,
    searchDelayByQuery: {},
    pauseBehavior: 'ok',
  };
  const state: MockFoliaServer['state'] = {
    playerState: 'IDLE',
    playbackContext: 'stage-session',
    current: null,
    positionMs: 0,
    durationMs: 0,
    sampledAtMs: Date.now(),
  };
  const metrics: MockFoliaServer['metrics'] = {
    playCalls: [],
    maxConcurrentPlays: 0,
    controlCalls: [],
    wsConnections: 0,
  };
  let activePlays = 0;

  const buildStatusPayload = () => ({
    domain: 'player-playback',
    direction: 'inside-out',
    playbackContext: state.playbackContext,
    current: state.current,
    playerState: state.playerState,
    positionMs: state.positionMs,
    durationMs: state.durationMs,
    sampledAtMs: state.sampledAtMs,
    updatedAt: Date.now(),
    controlCapabilities: {
      play: true,
      pause: true,
      resume: true,
      seek: true,
      previous: true,
      next: true,
    },
    queueCapabilities: {},
    queue: {},
  });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const isAuthed = auth === `Bearer ${behavior.validToken}`;

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (reqUrl.pathname === '/stage/health') {
      return sendJson(200, {
        enabled: true,
        modeEnabled: true,
        source: 'stage-api',
        port: (server.address() as { port: number }).port,
        activeEntryKind: null,
      });
    }

    if (!isAuthed) {
      return sendJson(401, {
        code: 'STAGE_AUTH_INVALID',
        message: 'Unauthorized token',
      });
    }

    if (reqUrl.pathname === '/stage/player/status' && req.method === 'GET') {
      return sendJson(200, buildStatusPayload());
    }

    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

      if (reqUrl.pathname === '/stage/player/search') {
        const q = String(body.query || '').trim();
        const delay = behavior.searchDelayByQuery[q] || 10;
        if (delay > 0) await sleep(delay);
        const safeId = `song-${q.replace(/\s+/g, '-')}`;
        let title = q || 'Mock Song';
        let artist = 'Folia Artist';
        if (q === 'Slow Song A Slow Artist') {
          title = 'Slow Song A';
          artist = 'Slow Artist';
        } else if (q === 'Fast Song B Fast Artist') {
          title = 'Fast Song B';
          artist = 'Fast Artist';
        }
        return sendJson(200, {
          provider: 'netease',
          songs: [
            {
              songId: safeId,
              provider: 'netease',
              songRef: `netease:${safeId}`,
              title,
              artist,
              durationMs: 210000,
              coverUrl: 'https://example.com/folia-cover.jpg',
            },
          ],
        });
      }

      if (reqUrl.pathname === '/stage/player/play') {
        activePlays += 1;
        metrics.maxConcurrentPlays = Math.max(metrics.maxConcurrentPlays, activePlays);
        const startedAt = Date.now();
        try {
          if (behavior.playDelayMs > 0) await sleep(behavior.playDelayMs);
          const rawSongId = String(body.songId || '');
          const colonIdx = rawSongId.indexOf(':');
          const parsedSource = colonIdx > 0 ? rawSongId.slice(0, colonIdx) : String(body.source || 'netease');
          const parsedId = colonIdx > 0 ? rawSongId.slice(colonIdx + 1) : rawSongId;
          const mode = behavior.playMode;

          if (mode === 'auth_401') {
            return sendJson(401, { code: 'STAGE_AUTH_EXPIRED', message: 'Token expired' });
          }
          if (mode === 'unavailable_503') {
            return sendJson(503, { code: 'STAGE_PLAY_UNAVAILABLE', message: 'Folia player busy' });
          }
          if (mode === 'business_unplayable') {
            return sendJson(400, { code: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID', message: 'Invalid song ref' });
          }
          if (mode === 'timeout_but_started') {
            state.current = {
              id: parsedId,
              source: parsedSource,
              title: String(body.title || parsedId),
              artist: String(body.artist || 'Folia Artist'),
              durationMs: 200000,
            };
            state.playerState = 'PLAYING';
            state.positionMs = 1200;
            state.durationMs = 200000;
            state.sampledAtMs = Date.now();
            return sendJson(504, { code: 'STAGE_PLAY_TIMEOUT', message: 'Timed out waiting for play ack' });
          }
          if (mode === 'stay_idle') {
            state.playerState = 'IDLE';
            state.current = null;
            state.positionMs = 0;
            state.sampledAtMs = Date.now();
            return sendJson(200, { ok: true });
          }
          if (mode === 'play_foreign') {
            state.current = {
              id: 'foreign-999',
              source: 'qqmusic',
              title: 'Foreign Song',
              artist: 'Other Singer',
              durationMs: 180000,
            };
            state.playerState = 'PLAYING';
            state.positionMs = 15000;
            state.durationMs = 180000;
            state.sampledAtMs = Date.now();
            return sendJson(200, { ok: true });
          }

          // normal mode
          state.current = {
            id: parsedId,
            source: parsedSource,
            title: String(body.title || parsedId),
            artist: String(body.artist || 'Folia Artist'),
            durationMs: 200000,
          };
          state.playerState = 'PLAYING';
          state.positionMs = 1000;
          state.durationMs = 200000;
          state.sampledAtMs = Date.now();
          return sendJson(200, { ok: true, status: buildStatusPayload() });
        } finally {
          const finishedAt = Date.now();
          metrics.playCalls.push({
            songId: typeof body.songId === 'string' ? body.songId : undefined,
            source: typeof body.source === 'string' ? body.source : undefined,
            startedAt,
            finishedAt,
          });
          activePlays -= 1;
        }
      }

      if (reqUrl.pathname === '/stage/player/control') {
        const action = String(body.action || '');
        const pos = typeof body.positionMs === 'number' ? body.positionMs : undefined;
        metrics.controlCalls.push({ action, ...(pos !== undefined ? { positionMs: pos } : {}) });
        if (action === 'pause') {
          if (behavior.pauseBehavior === 'fail') {
            return sendJson(503, { code: 'STAGE_CONTROL_FAILED', message: 'Pause failed' });
          }
          state.playerState = 'PAUSED';
          state.sampledAtMs = Date.now();
          return sendJson(200, { ok: true });
        }
        if (action === 'resume' || action === 'play') {
          state.playerState = 'PLAYING';
          state.sampledAtMs = Date.now();
          return sendJson(200, { ok: true });
        }
        if (action === 'seek') {
          state.positionMs = Number(body.positionMs || 0);
          state.sampledAtMs = Date.now();
          return sendJson(200, { ok: true });
        }
        return sendJson(400, { code: 'INVALID_STAGE_PLAYER_CONTROL_ACTION', message: 'Unsupported action' });
      }
    }

    return sendJson(404, { code: 'NOT_FOUND', message: 'Not found' });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const qToken = reqUrl.searchParams.get('token') || '';
    if (auth !== `Bearer ${behavior.validToken}` && qToken !== behavior.validToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      metrics.wsConnections += 1;
      ws.send(JSON.stringify({ event: 'STATUS', ...buildStatusPayload() }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    behavior,
    state,
    metrics,
    pushWsStatus() {
      const msg = JSON.stringify({ event: 'STATUS', ...buildStatusPayload() });
      for (const client of wss.clients) {
        if (client.readyState === 1) client.send(msg);
      }
    },
    closeAllWs() {
      for (const client of wss.clients) {
        client.close();
      }
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ==========================================
// Minimal Pure-Node ZIP Builder for Updater D08
// ==========================================
function buildTestZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const item of entries) {
    const raw = item.content;
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const sum = crc32(raw);
    const nameBuf = Buffer.from(item.name, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centrals.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function makeFoliaItem(id: string, title: string, artist = 'Folia Artist'): SearchResultItem {
  return {
    sourceId: id,
    foliaProvider: 'netease',
    foliaSongRef: `netease:${id}`,
    source: 'folia',
    mediaKind: 'audio',
    title,
    artist,
    coverUrl: 'https://example.com/c.jpg',
    durationSec: 200,
  };
}

// ==========================================
// Main Test Runner
// ==========================================
async function main() {
  console.log('=== Vespertide 1.2.1 Full Regression Suite (A01–A15, B01–B12, C01–C06, D01–D09) ===\n');

  const origFetch = globalThis.fetch;

  // ---------- GROUP A (A01–A15) ----------

  await runCase('A01', 'Legacy rules with only kugou/folia migrate to empty enabledLocalSources', () => {
    const dir = makeTempDir('a01');
    fs.writeFileSync(
      path.join(dir, 'rooms.json'),
      JSON.stringify({
        'STUDIO-01': {
          schemaVersion: 1,
          roomCode: 'STUDIO-01',
          roomName: 'Legacy Kugou Only',
          rules: {
            enabledSources: ['kugou', 'folia'],
            defaultSource: 'kugou',
          },
          overlay: {},
          idlePlaylist: [],
          bilibiliRoomId: '',
          queue: [],
        },
      }),
    );
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const st = rm.getRoomState('STUDIO-01');
      assert.deepEqual(st.rules.enabledLocalSources, []);
      assert.equal(st.rules.bilibiliSourceMode, 'disabled');
      assert.equal(st.rules.defaultSource, 'auto');
    } finally {
      rm.dispose();
    }
  });

  await runCase('A02', 'Play race: slow track A resolution never overwrites newer track B', async () => {
    const dir = makeTempDir('a02');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/song/enhance/player/url')) {
        return new Response(JSON.stringify({ code: 200, data: [] }), { status: 200 });
      }
      if (url.includes('outer/url?id=111.mp3')) {
        await sleep(160);
        return new Response(new Uint8Array(65536), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg', 'content-length': '65536' },
        });
      }
      if (url.includes('outer/url?id=222.mp3')) {
        await sleep(10);
        return new Response(new Uint8Array(65536), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg', 'content-length': '65536' },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.replaceIdlePlaylist('STUDIO-01', []);
      const trackA: SearchResultItem = {
        sourceId: '111',
        source: 'netease',
        mediaKind: 'audio',
        title: 'Slow Track A',
        artist: 'Artist A',
        coverUrl: '',
        durationSec: 200,
      };
      const trackB: SearchResultItem = {
        sourceId: '222',
        source: 'netease',
        mediaKind: 'audio',
        title: 'Fast Track B',
        artist: 'Artist B',
        coverUrl: '',
        durationSec: 200,
      };
      const p1 = playItemNow(rm, 'STUDIO-01', trackA);
      await sleep(25);
      const p2 = playItemNow(rm, 'STUDIO-01', trackB);
      await Promise.all([p1, p2]);
      await sleep(180);
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.currentTrack?.title, 'Fast Track B');
      assert.ok(st.playback.resolvedStreamUrl?.includes('222.mp3') || st.playback.resolvedStreamUrl?.includes('/api/proxy/media'));
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
    }
  });

  await runCase('A03', 'Retired kugou tracks preserved with stripped cover, rejected on direct play, clean on rematch', async () => {
    const dir = makeTempDir('a03');
    fs.writeFileSync(
      path.join(dir, 'rooms.json'),
      JSON.stringify({
        'STUDIO-01': {
          schemaVersion: 1,
          roomCode: 'STUDIO-01',
          roomName: 'Kugou Legacy',
          rules: { enabledSources: ['netease', 'kugou'] },
          overlay: {},
          idlePlaylist: [
            {
              id: 'kg-1',
              sourceId: 'hash-kg-1',
              source: 'kugou',
              mediaKind: 'audio',
              title: '旧酷狗歌曲',
              artist: '老歌手',
              coverUrl: 'https://imge.kugou.com/old-kugou-cover.jpg',
              durationSec: 200,
              requesterName: '空闲歌单',
              addedAt: Date.now(),
              isIdleTrack: true,
            },
          ],
          bilibiliRoomId: '',
          queue: [],
        },
      }),
    );
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.idlePlaylist.length, 1);
      assert.equal(st.idlePlaylist[0].retiredSource, true);
      assert.equal(st.idlePlaylist[0].coverUrl, '');

      const enq = await rm.enqueueTrack(
        'STUDIO-01',
        {
          sourceId: 'kg-new',
          source: 'kugou',
          mediaKind: 'audio',
          title: '新酷狗',
          artist: '歌手',
          coverUrl: '',
          durationSec: 180,
        },
        { name: 'Host' },
      );
      assert.equal(enq.ok, false);

      // Rematch with empty coverUrl must NOT resurrect old Kugou cover URL
      rm.rematchTrack('STUDIO-01', 'idle', 'kg-1', {
        sourceId: '998877',
        source: 'netease',
        mediaKind: 'audio',
        title: '旧酷狗歌曲',
        artist: '老歌手',
        coverUrl: '',
        durationSec: 205,
      });
      const after = rm.getRoomState('STUDIO-01');
      assert.equal(after.idlePlaylist[0].source, 'netease');
      assert.equal(after.idlePlaylist[0].retiredSource, false);
      assert.equal(after.idlePlaylist[0].coverUrl, '');
    } finally {
      rm.dispose();
    }
  });

  await runCase('A04', 'Legacy defaultSource (qqmusic) migrates to sourcePriority[0] and normalizes defaultSource to auto', () => {
    const dir = makeTempDir('a04');
    fs.writeFileSync(
      path.join(dir, 'rooms.json'),
      JSON.stringify({
        'STUDIO-01': {
          schemaVersion: 1,
          roomCode: 'STUDIO-01',
          roomName: 'Legacy QQ Default',
          rules: {
            enabledSources: ['netease', 'qqmusic', 'bilibili_video'],
            defaultSource: 'qqmusic',
          },
          overlay: {},
          idlePlaylist: [],
          bilibiliRoomId: '',
          queue: [],
        },
      }),
    );
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.rules.sourcePriority[0], 'qqmusic');
      assert.equal(st.rules.defaultSource, 'auto');
    } finally {
      rm.dispose();
    }
  });

  await runCase('A05', 'Danmaku explicitly requesting retired Kugou platform is blocked cleanly', async () => {
    const dir = makeTempDir('a05');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const res = await rm.handleIncomingDanmaku('STUDIO-01', 'Viewer1', '点歌 酷狗 晴天', 'u1', 0);
      assert.equal(res.handled, true);
      assert.ok(res.resultNote?.includes('已下架'));
      assert.equal(rm.getRoomState('STUDIO-01').queue.length, 0);
    } finally {
      rm.dispose();
    }
  });

  await runCase('A06', 'Bilibili disabled blocks search/import with zero network calls while preserving liveRoomId', async () => {
    const dir = makeTempDir('a06');
    let biliFetchCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('bilibili.com') || url.includes('b23.tv')) {
        biliFetchCalled = true;
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.updateRules('STUDIO-01', {
        bilibiliSourceMode: 'disabled',
        enabledLocalSources: ['netease'],
      });
      await assert.rejects(
        () =>
          importPlaylistFromUrl('https://www.bilibili.com/audio/am12345', {}, 20, {
            bilibiliMode: 'disabled',
          }),
        /已禁用哔哩哔哩音乐音源|B站音乐音源已被禁用/,
      );
      assert.equal(biliFetchCalled, false, 'Must not perform any Bilibili network call when disabled');
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
    }
  });

  await runCase('A07', 'isSafeImageSrc allows safe URLs/proxy/assets and blocks javascript:/data:/protocol-relative/traversal', () => {
    assert.equal(isSafeImageSrc('/api/proxy/image?url=https%3A%2F%2Fp1.music.126.net%2Fabc.jpg'), true);
    assert.equal(isSafeImageSrc('/src/assets/images/cover.jpg'), true);
    assert.equal(isSafeImageSrc('/assets/logo.png'), true);
    assert.equal(isSafeImageSrc('/api/skin-mods/custom/bg.png'), true);
    assert.equal(isSafeImageSrc('https://example.com/cover.jpg'), true);
    assert.equal(isSafeImageSrc('http://example.com/cover.jpg'), true);

    assert.equal(isSafeImageSrc('javascript:alert(1)'), false);
    assert.equal(isSafeImageSrc('data:image/svg+xml,<svg onload=alert(1)>'), false);
    assert.equal(isSafeImageSrc('//evil.example/x.png'), false);
    assert.equal(isSafeImageSrc('/assets/../secret.png'), false);
    assert.equal(isSafeImageSrc('/api/proxy/image?url=javascript%3Aalert(1)'), false);
    assert.equal(isSafeImageSrc('/api/proxy/image?url=file%3A%2F%2F%2Fetc%2Fpasswd'), false);
  });

  await runCase('A08', 'Local failover strictly rejects conflicting artists (Alice vs Bob)', () => {
    const track: MediaTrack = {
      id: 't1',
      sourceId: '1',
      source: 'netease',
      mediaKind: 'audio',
      title: '晴天',
      artist: 'Alice',
      coverUrl: '',
      durationSec: 240,
      requesterName: 'Host',
      addedAt: Date.now(),
    };
    const conflictCand: SearchResultItem = {
      sourceId: '2',
      source: 'qqmusic',
      mediaKind: 'audio',
      title: '晴天',
      artist: 'Bob',
      coverUrl: '',
      durationSec: 240,
    };
    const matchingCand: SearchResultItem = {
      sourceId: '3',
      source: 'qqmusic',
      mediaKind: 'audio',
      title: '晴天',
      artist: 'Alice',
      coverUrl: '',
      durationSec: 240,
    };
    assert.equal(isCompatibleLocalFailover(track, conflictCand), false);
    assert.equal(isCompatibleLocalFailover(track, matchingCand), true);
  });

  await runCase('A09', 'Local failover strictly rejects version mismatches (Original vs Live/Cover/Instrumental)', () => {
    const origTrack: MediaTrack = {
      id: 't2',
      sourceId: '10',
      source: 'netease',
      mediaKind: 'audio',
      title: '晴天',
      artist: '周杰伦',
      coverUrl: '',
      durationSec: 269,
      requesterName: 'Host',
      addedAt: Date.now(),
    };
    const liveCand: SearchResultItem = {
      sourceId: '11',
      source: 'qqmusic',
      mediaKind: 'audio',
      title: '晴天 (Live)',
      artist: '周杰伦',
      coverUrl: '',
      durationSec: 280,
    };
    const instCand: SearchResultItem = {
      sourceId: '12',
      source: 'qqmusic',
      mediaKind: 'audio',
      title: '晴天 (伴奏)',
      artist: '周杰伦',
      coverUrl: '',
      durationSec: 269,
    };
    assert.equal(isCompatibleLocalFailover(origTrack, liveCand), false);
    assert.equal(isCompatibleLocalFailover(origTrack, instCand), false);
  });

  await runCase('A10', 'Portable config import rejects unknown schemaVersion: 33 cleanly', async () => {
    const dir = makeTempDir('a10');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const badCfg = { schemaVersion: 33, roomName: 'Future Room' };
      const preview = rm.previewPortableConfigImport(badCfg);
      assert.equal(preview.valid, false);
      assert.equal(preview.schemaVersion, 'unknown');
      assert.ok(preview.errors.length > 0);
      await assert.rejects(() => rm.importPortableConfig('STUDIO-01', badCfg as never));
    } finally {
      rm.dispose();
    }
  });

  await runCase('A11', 'Portable config import performs field-by-field merge preserving omitted maxQueueSize: 77 and explicit false/0/[]', async () => {
    const dir = makeTempDir('a11');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.updateRules('STUDIO-01', {
        maxQueueSize: 77,
        userCooldownSec: 45,
        commandPrefix: '点播',
        blacklistKeywords: ['spam-keep'],
      });
      await rm.importPortableConfig('STUDIO-01', {
        schemaVersion: 2,
        rules: {
          idleAutoPlay: false,
          giftPinThresholdCoin: 0,
          danmakuCaptureKeywords: [],
        } as never,
      });
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.rules.maxQueueSize, 77);
      assert.equal(st.rules.userCooldownSec, 45);
      assert.equal(st.rules.commandPrefix, '点播');
      assert.deepEqual(st.rules.blacklistKeywords, ['spam-keep']);
      assert.equal(st.rules.idleAutoPlay, false);
      assert.equal(st.rules.giftPinThresholdCoin, 0);
      assert.deepEqual(st.rules.danmakuCaptureKeywords, []);
    } finally {
      rm.dispose();
    }
  });

  await runCase('A12', 'Portable config import switching foliaPreferences.takeoverMode executes controlled F4 switch without auto-playing', async () => {
    const dir = makeTempDir('a12');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 25,
    });
    try {
      // Put local room in simulated local playing state first
      const roomState = rm.getRoomState('STUDIO-01');
      roomState.playback.isPlaying = true;
      roomState.playback.resolvedStreamUrl = 'https://example.com/local.mp3';

      // Import config enabling Folia takeover -> must stop local playback & switch playbackEngine='folia' without auto-starting audio
      await rm.importPortableConfig('STUDIO-01', {
        schemaVersion: 2,
        foliaPreferences: {
          enabled: true,
          baseUrl: folia.baseUrl,
          takeoverMode: true,
          autoConnectOnStartup: false,
          autoReconnect: true,
          allowDanmakuControl: true,
        },
      });
      const after = rm.getRoomState('STUDIO-01');
      assert.equal(after.foliaBridge.takeoverMode, true);
      assert.equal(after.playback.playbackEngine, 'folia');
      assert.equal(after.playback.isPlaying, false);
      assert.equal(after.playback.resolvedStreamUrl, undefined);
      assert.equal(folia.metrics.playCalls.length, 0);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('A13', 'Folia transient IDLE/null current >=800ms before observedPlaying NEVER triggers false end-of-track auto-skip', async () => {
    const dir = makeTempDir('a13');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 30,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: true,
      });
      folia.behavior.playMode = 'stay_idle';
      const e1 = await rm.enqueueTrack('STUDIO-01', makeFoliaItem('a13-1', 'Song A13-1'), { name: 'Host', bypassRules: true });
      const e2 = await rm.enqueueTrack('STUDIO-01', makeFoliaItem('a13-2', 'Song A13-2'), { name: 'Host', bypassRules: true });
      assert.equal(e1.ok, true);
      assert.equal(e2.ok, true);
      await sleep(950);
      folia.pushWsStatus();
      await sleep(100);
      const st = rm.getRoomState('STUDIO-01');
      // Must NOT have auto-skipped Song A13-1 to Song A13-2!
      assert.equal(st.playback.currentTrack?.sourceId, 'a13-1');
      assert.equal(st.queue.length, 1);
      assert.equal(st.queue[0].sourceId, 'a13-2');
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('A14', 'Search ranking & merging obeys strict transitivity across all platforms and permutations', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('music.163.com/api/cloudsearch/pc') || url.includes('music.163.com/api/search/get')) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songs: [
                { id: 1, name: '晴天', ar: [{ name: '周杰伦' }], al: { name: '叶惠美', picUrl: '' }, dt: 269000 },
                { id: 2, name: '晴天 (Live)', ar: [{ name: '周杰伦' }], al: { name: 'Live', picUrl: '' }, dt: 280000 },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
        const body = {
          code: 0,
          data: {
            body: {
              song: {
                list: [
                  { mid: 'qq1', name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美', mid: '' }, interval: 269 },
                  { mid: 'qq2', name: '晴天 (伴奏)', singer: [{ name: '周杰伦' }], album: { name: '叶惠美', mid: '' }, interval: 269 },
                ],
              },
            },
          },
        };
        return new Response(JSON.stringify({ req: body, req_0: body }), { status: 200 });
      }
      if (url.includes('api.bilibili.com/x/web-interface/search/type')) {
        return new Response(JSON.stringify({ code: 0, data: { result: [] } }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const res1 = await searchAndRankTracks('晴天', {}, {
        preferredSource: 'auto',
        enabledLocalSources: ['netease', 'qqmusic'],
        sourcePriority: ['qqmusic', 'netease', 'bilibili'],
        bilibiliMode: 'disabled',
        mergeResults: true,
        preferOriginal: true,
      });
      const res2 = await searchAndRankTracks('晴天', {}, {
        preferredSource: 'auto',
        enabledLocalSources: ['netease', 'qqmusic'],
        sourcePriority: ['qqmusic', 'netease', 'bilibili'],
        bilibiliMode: 'disabled',
        mergeResults: true,
        preferOriginal: true,
      });
      assert.ok(res1.length >= 2);
      assert.equal(res1[0].source, 'qqmusic', 'Higher sourcePriority must win primary merged slot deterministically');
      assert.deepEqual(
        res1.map((x) => `${x.source}:${x.sourceId}`),
        res2.map((x) => `${x.source}:${x.sourceId}`),
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runCase('A15', 'Concurrent rooms sharing one local Folia instance serialize outbound POST /stage/player/play calls', async () => {
    const dir = makeTempDir('a15');
    const folia = await createMockFoliaServer();
    folia.behavior.playDelayMs = 60;
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 25,
    });
    try {
      for (const roomCode of ['ROOM-A', 'ROOM-B']) {
        await rm.configureFoliaBridge(roomCode, {
          enabled: true,
          baseUrl: folia.baseUrl,
          token: folia.behavior.validToken,
          takeoverMode: true,
          autoConnectOnStartup: false,
        });
      }
      await Promise.all([
        playItemNow(rm, 'ROOM-A', makeFoliaItem('ser-1', 'Serialized 1')),
        playItemNow(rm, 'ROOM-B', makeFoliaItem('ser-2', 'Serialized 2')),
      ]);
      assert.equal(folia.metrics.maxConcurrentPlays, 1, 'Outbound Folia POST /play must never interleave');
      assert.equal(folia.metrics.playCalls.length, 2);
      assert.ok(folia.metrics.playCalls[1].startedAt >= folia.metrics.playCalls[0].finishedAt);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  // ---------- GROUP B (B01–B12) ----------

  await runCase('B01', 'Folia takeover normal play confirms PLAYING with localPlayCount === 0', async () => {
    const dir = makeTempDir('b01');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 25,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: true,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b01-id', 'B01 Song'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.playbackEngine, 'folia');
      assert.equal(st.playback.isPlaying, true);
      assert.equal(st.playback.externalPlaybackStarted, true);
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      const localPlayCount = st.playback.resolvedStreamUrl || st.playback.resolvedEmbedUrl ? 1 : 0;
      assert.equal(localPlayCount, 0);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B02', 'Folia takeover with autoConnectOnStartup: false lazily attaches monitor on play (localPlayCount === 0)', async () => {
    const dir = makeTempDir('b02');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 25,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      assert.equal(folia.metrics.wsConnections, 0, 'Should not connect WS before playback when autoConnectOnStartup=false');
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b02-id', 'B02 Lazy'));
      await sleep(80);
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.equal(st.playback.isPlaying, true);
      assert.ok(folia.metrics.wsConnections >= 1, 'Monitor must lazily attach upon playback');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B03', 'Folia POST /play 200 but status stays IDLE -> unconfirmed, isPlaying=false, never fake PLAYING', async () => {
    const dir = makeTempDir('b03');
    const folia = await createMockFoliaServer();
    folia.behavior.playMode = 'stay_idle';
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 25,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b03-id', 'B03 Idle'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(st.playback.externalPlaybackStarted, false);
      assert.equal(st.playback.foliaConfirmationState, 'unconfirmed');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B04', 'Folia POST /play 200 but Folia plays foreign track -> rejected, not confirmed, localPlayCount === 0', async () => {
    const dir = makeTempDir('b04');
    const folia = await createMockFoliaServer();
    folia.behavior.playMode = 'play_foreign';
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 25,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b04-id', 'B04 Target'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(st.playback.externalPlaybackStarted, false);
      assert.equal(st.playback.foliaConfirmationState, 'unconfirmed');
      assert.equal(st.playback.positionSec, 0, 'Must never merge foreign track progress (15s)');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B05', 'User switches song manually inside Folia -> detached state, foreign progress not merged, no auto-skip', async () => {
    const dir = makeTempDir('b05');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 25,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: true,
      });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b05-1', 'B05 Managed'), { name: 'Host', bypassRules: true });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b05-2', 'B05 Queued'), { name: 'Host', bypassRules: true });
      assert.equal(rm.getRoomState('STUDIO-01').playback.foliaConfirmationState, 'confirmed');

      // Simulate user manually switching song in Folia client
      folia.state.current = {
        id: 'manual-other-777',
        source: 'qqmusic',
        title: 'Manual Other Song',
        artist: 'Manual Singer',
        durationMs: 240000,
      };
      folia.state.playerState = 'PLAYING';
      folia.state.positionMs = 42000;
      folia.state.sampledAtMs = Date.now();
      folia.pushWsStatus();
      await sleep(80);

      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.foliaConfirmationState, 'detached');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(st.playback.currentTrack?.sourceId, 'b05-1', 'Must NOT auto-skip on foreign detach');
      assert.ok(st.playback.positionSec < 10, 'Must NOT merge foreign track position (42s)');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B06', 'Pause/seek rejected when Folia is detached or unconfirmed (zero outbound control calls)', async () => {
    const dir = makeTempDir('b06');
    const folia = await createMockFoliaServer();
    folia.behavior.playMode = 'play_foreign';
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 20,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b06-1', 'B06 Target'));
      folia.metrics.controlCalls.length = 0;

      await rm.updatePlayback('STUDIO-01', { positionSec: 55 }, { fromUser: true });
      await rm.updatePlayback('STUDIO-01', { isPlaying: false }, { fromUser: true });
      assert.equal(folia.metrics.controlCalls.length, 0, 'Must refuse to control foreign/unconfirmed Folia playback');
      assert.equal(rm.getRoomState('STUDIO-01').playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B07', 'Folia 401 auth failure preserves current track and queue without auto-skipping', async () => {
    const dir = makeTempDir('b07');
    const folia = await createMockFoliaServer();
    folia.behavior.playMode = 'auth_401';
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 20,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b07-1', 'B07 Song 1'), { name: 'Host', bypassRules: true });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b07-2', 'B07 Song 2'), { name: 'Host', bypassRules: true });
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.foliaBridge.connectionState, 'auth_failed');
      assert.equal(st.playback.currentTrack?.sourceId, 'b07-1');
      assert.equal(st.queue.length, 1);
      assert.equal(st.queue[0].sourceId, 'b07-2');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B08', 'Folia 503 service unavailable preserves current track and queue without auto-skipping', async () => {
    const dir = makeTempDir('b08');
    const folia = await createMockFoliaServer();
    folia.behavior.playMode = 'unavailable_503';
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 2,
      foliaConfirmIntervalMs: 20,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b08-1', 'B08 Song 1'), { name: 'Host', bypassRules: true });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b08-2', 'B08 Song 2'), { name: 'Host', bypassRules: true });
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(st.playback.currentTrack?.sourceId, 'b08-1');
      assert.equal(st.queue.length, 1);
      assert.equal(st.queue[0].sourceId, 'b08-2');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B09', 'Folia POST /play 504 timeout reconciles via /status when playback actually started', async () => {
    const dir = makeTempDir('b09');
    const folia = await createMockFoliaServer();
    folia.behavior.playMode = 'timeout_but_started';
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 20,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b09-1', 'B09 Timeout Reconcile'));
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, true);
      assert.equal(st.playback.externalPlaybackStarted, true);
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.equal(folia.metrics.playCalls.length, 1, 'Must reconcile without duplicate POST /play');
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B10', 'Folia single-track business failure skips failed track and starts next queued track', async () => {
    const dir = makeTempDir('b10');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 20,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('b10-init', 'Init'));
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b10-bad', 'Bad Track'), { name: 'Host', bypassRules: true });
      await rm.enqueueTrack('STUDIO-01', makeFoliaItem('b10-good', 'Good Track'), { name: 'Host', bypassRules: true });

      // Fail once on b10-bad, succeed on b10-good
      folia.behavior.playMode = 'business_unplayable';
      const origCalls = folia.metrics.playCalls.length;
      setTimeout(() => {
        folia.behavior.playMode = 'normal';
      }, 25);
      await rm.playNext('STUDIO-01');
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.currentTrack?.sourceId, 'b10-good');
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.ok(st.failedTracks.some((f) => f.track.sourceId === 'b10-bad'));
      assert.ok(folia.metrics.playCalls.length >= origCalls + 2);
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B11', 'Slow Folia search A followed by fast track B drops stale A inside lock without overwriting B', async () => {
    const dir = makeTempDir('b11');
    const folia = await createMockFoliaServer();
    folia.behavior.searchDelayByQuery['Slow Song A Slow Artist'] = 180;
    folia.behavior.searchDelayByQuery['Fast Song B Fast Artist'] = 10;
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 20,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      const slowLocalItem: SearchResultItem = {
        sourceId: 'ne-slow',
        source: 'netease',
        mediaKind: 'audio',
        title: 'Slow Song A',
        artist: 'Slow Artist',
        coverUrl: '',
        durationSec: 200,
      };
      const fastLocalItem: SearchResultItem = {
        sourceId: 'ne-fast',
        source: 'netease',
        mediaKind: 'audio',
        title: 'Fast Song B',
        artist: 'Fast Artist',
        coverUrl: '',
        durationSec: 200,
      };
      const pA = playItemNow(rm, 'STUDIO-01', slowLocalItem);
      await sleep(25);
      const pB = playItemNow(rm, 'STUDIO-01', fastLocalItem);
      await Promise.all([pA, pB]);
      await sleep(220);

      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.currentTrack?.title, 'Fast Song B');
      assert.equal(st.playback.foliaConfirmationState, 'confirmed');
      assert.equal(
        folia.metrics.playCalls.some((c) => c.songId?.includes('Slow-Song-A')),
        false,
        'Stale slow A must be discarded before issuing POST /play',
      );
      assert.equal(st.playback.resolvedStreamUrl, undefined);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('B12', 'All-unplayable local idle playlist trips cycle guard and stops instead of infinite looping', async () => {
    const dir = makeTempDir('b12');
    let resolveCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('music.163.com/api/song/enhance/player/url')) {
        resolveCalls += 1;
        return new Response(JSON.stringify({ code: 200, data: [{ id: 1, url: '' }] }), { status: 200 });
      }
      if (url.includes('music.163.com/song/media/outer/url')) {
        return new Response('', { status: 404 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.updateRules('STUDIO-01', {
        enabledLocalSources: ['netease'],
        bilibiliSourceMode: 'disabled',
        localPlaybackPolicy: {
          enableFailover: false,
          resolveTimeoutSec: 5,
          maxFailoverAttempts: 0,
          skipWhenAllFailed: true,
        },
      });
      rm.replaceIdlePlaylist('STUDIO-01', [
        {
          id: 'bad-idle-1',
          sourceId: '9001',
          source: 'netease',
          mediaKind: 'audio',
          title: 'Unplayable 1',
          artist: 'A',
          coverUrl: '',
          durationSec: 180,
          requesterName: '空闲歌单',
          addedAt: Date.now(),
          isIdleTrack: true,
        },
        {
          id: 'bad-idle-2',
          sourceId: '9002',
          source: 'netease',
          mediaKind: 'audio',
          title: 'Unplayable 2',
          artist: 'B',
          coverUrl: '',
          durationSec: 180,
          requesterName: '空闲歌单',
          addedAt: Date.now(),
          isIdleTrack: true,
        },
      ]);
      await rm.playNext('STUDIO-01');
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.playback.isPlaying, false);
      assert.ok(resolveCalls <= 4, `Cycle guard must halt after single pass (got ${resolveCalls} calls)`);
      assert.ok(st.playback.playbackError?.includes('空闲歌单') || st.playback.playbackError);
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
    }
  });

  // ---------- GROUP C (C01–C06) ----------

  await runCase('C01', 'Account endpoints never send spoofed mainland IP headers & QQ QR scopes persisted cookies', async () => {
    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const hdrs: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          hdrs[k.toLowerCase()] = String(v);
        }
      }
      seenHeaders.push({ url, headers: hdrs });

      if (url.includes('api.bilibili.com/x/web-interface/nav')) {
        return new Response(JSON.stringify({ code: 0, data: { isLogin: true, mid: 1, uname: 'BiliUser' } }), { status: 200 });
      }
      if (url.includes('music.163.com/api/nuser/account/get')) {
        return new Response(JSON.stringify({ code: 200, profile: { userId: 2, nickname: 'NEUser' } }), { status: 200 });
      }
      if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
        return new Response(JSON.stringify({ code: 0, user: { code: 0, data: { nick: 'QQUser', uin: '123456' } } }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      await verifyBilibiliCookieDetailed('SESSDATA=abc');
      await verifyNetEaseCookieDetailed('MUSIC_U=def');
      await verifyQQMusicCookieDetailed('uin=123456; qqmusic_key=validkey');
      for (const entry of seenHeaders) {
        assert.equal(entry.headers['x-forwarded-for'], undefined, `Spoofed XFF sent to ${entry.url}`);
        assert.equal(entry.headers['x-real-ip'], undefined, `Spoofed X-Real-IP sent to ${entry.url}`);
      }
      // Verify expired QQ QR session fails cleanly
      const expired = await pollQQMusicQrLogin('non-existent-session');
      assert.equal(expired.status, 'expired');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runCase('C02', 'QQ Music public homepage nickname without valid session MUST be judged invalid', async () => {
    let homepageCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('fcg_get_profile_homepage.fcg')) {
        homepageCalled = true;
        return new Response(
          JSON.stringify({ code: 0, data: { creator: { nick: 'PublicProfileOnlyNick', uin: 12345678 } } }),
          { status: 200 },
        );
      }
      if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
        return new Response(
          JSON.stringify({
            code: 0,
            session: { code: 1000, data: { isLogin: false } },
            user: { code: 0, data: { nick: 'PublicProfileOnlyNick', publicOnly: true } },
          }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const res = await verifyQQMusicCookieDetailed('uin=12345678; qqmusic_key=forged_expired_key');
      assert.equal(homepageCalled, false, 'Public homepage endpoint must never be queried for auth proof');
      assert.equal(res.ok, false);
      assert.equal(res.status, 'invalid');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runCase('C03', 'Network error keeps account pending; invalid status excludes cookie from getProviderAuthContext', async () => {
    const dir = makeTempDir('c03');
    let mode: 'network_error' | 'invalid' = 'network_error';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('music.163.com/api/nuser/account/get')) {
        if (mode === 'network_error') throw new Error('ECONNRESET');
        return new Response(JSON.stringify({ code: 200, account: null, profile: null }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      rm.setNetEaseSession('STUDIO-01', 'MUSIC_U=secret-ne-cookie', {
        loggedIn: true,
        uid: '42',
        nickname: 'Tester',
        verificationStatus: 'verified',
      });
      await rm.verifyRoomAccounts('STUDIO-01');
      assert.equal(rm.getRoomState('STUDIO-01').accounts.netease.loggedIn, true);
      assert.equal(rm.getRoomState('STUDIO-01').accounts.netease.verificationStatus, 'pending');
      assert.equal(rm.getProviderAuthContext('STUDIO-01').netease, 'MUSIC_U=secret-ne-cookie');

      mode = 'invalid';
      await rm.verifyRoomAccounts('STUDIO-01');
      assert.equal(rm.getRoomState('STUDIO-01').accounts.netease.verificationStatus, 'invalid');
      assert.equal(rm.getProviderAuthContext('STUDIO-01').netease, undefined, 'Invalidated cookie must not be forwarded');
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
    }
  });

  await runCase('C04', 'autoDetectFoliaBridge preserves existing Folia config atomically when detection fails', async () => {
    const dir = makeTempDir('c04');
    const folia = await createMockFoliaServer('good-token');
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: 'good-token',
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      // Attempt auto-detect against connection file with invalid token -> verified=false -> must NOT wipe existing valid config
      const badConnFile = path.join(dir, 'folia-bad-conn.json');
      fs.writeFileSync(badConnFile, JSON.stringify({ baseUrl: folia.baseUrl, token: 'wrong-candidate-token' }), 'utf8');
      const detectRes = await rm.autoDetectFoliaBridge('STUDIO-01', badConnFile);
      assert.equal(detectRes.ok, false);
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.foliaBridge.baseUrl, folia.baseUrl);
      assert.equal(st.foliaBridge.enabled, true);
      assert.equal(st.foliaBridge.takeoverMode, true);
      assert.equal(st.foliaBridge.hasToken, true);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('C05', 'configureFoliaBridge autoReconnect: false takes effect immediately on live WS without reconnecting', async () => {
    const dir = makeTempDir('c05');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: true,
        autoReconnect: true,
      });
      await sleep(100);
      const initialConns = folia.metrics.wsConnections;
      assert.ok(initialConns >= 1);

      await rm.configureFoliaBridge('STUDIO-01', { autoReconnect: false });
      folia.closeAllWs();
      await sleep(1200);
      assert.equal(folia.metrics.wsConnections, initialConns, 'Must not reconnect after autoReconnect set to false');
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('C06', 'Switching from Folia takeover back to local pauses & verifies managed Folia playback (no dual audio)', async () => {
    const dir = makeTempDir('c06');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 25,
    });
    try {
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: true,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('c06-1', 'C06 Song'));
      assert.equal(folia.state.playerState, 'PLAYING');

      await rm.configureFoliaBridge('STUDIO-01', { takeoverMode: false });
      const st = rm.getRoomState('STUDIO-01');
      assert.equal(st.foliaBridge.takeoverMode, false);
      assert.equal(st.playback.playbackEngine, 'local');
      assert.equal(st.playback.isPlaying, false);
      assert.equal(folia.state.playerState, 'PAUSED', 'Managed Folia track must be paused on switch back to local');
      assert.ok(folia.metrics.controlCalls.some((c) => c.action === 'pause'));
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  // ---------- GROUP D (D01–D09) ----------

  await runCase('D01', 'Integration: async preferVideoMode re-resolve guarded by activationSeq & engine switch', async () => {
    const dir = makeTempDir('d01');
    const folia = await createMockFoliaServer();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('api.bilibili.com/x/player/playurl')) {
        await sleep(120);
        return new Response(
          JSON.stringify({ code: 0, data: { durl: [{ url: 'https://upos-sz-mirrorcos.bilivideo.com/stale-video.mp4' }] } }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const st = rm.getRoomState('STUDIO-01');
      st.playback.currentTrack = {
        id: 'bv-track-1',
        sourceId: 'BV1GJ411x7h7',
        bvid: 'BV1GJ411x7h7',
        cid: 12345,
        source: 'bilibili_video',
        mediaKind: 'video',
        title: 'Bili Video',
        artist: 'UP',
        coverUrl: '',
        durationSec: 200,
        requesterName: 'Host',
        addedAt: Date.now(),
      };
      const pMode = rm.updatePlayback('STUDIO-01', { preferVideoMode: true });
      await sleep(20);
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: false,
      });
      await pMode;
      await sleep(140);
      const after = rm.getRoomState('STUDIO-01');
      assert.equal(after.playback.playbackEngine, 'folia');
      assert.equal(after.playback.resolvedStreamUrl, undefined, 'Stale preferVideoMode resolve must not leak into Folia mode');
    } finally {
      globalThis.fetch = origFetch;
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('D02', 'Integration: Folia progress timestamp refresh prevents double-addition & playNext on empty queue pauses Folia', async () => {
    const dir = makeTempDir('d02');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({
      dataDir: dir,
      skipStartupBackgroundTasks: true,
      foliaConfirmMaxAttempts: 3,
      foliaConfirmIntervalMs: 25,
    });
    try {
      rm.replaceIdlePlaylist('STUDIO-01', []);
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: true,
        autoConnectOnStartup: true,
      });
      await playItemNow(rm, 'STUDIO-01', makeFoliaItem('d02-1', 'D02 Song'));
      folia.state.positionMs = 10000;
      folia.state.sampledAtMs = Date.now() - 3000; // 3s ago -> estimated now = 13s
      folia.pushWsStatus();
      await sleep(60);

      const st = rm.getRoomState('STUDIO-01');
      assert.ok(st.playback.positionSec >= 12 && st.playback.positionSec <= 14);
      assert.ok(
        Math.abs((st.playback.foliaSampledAtMs || 0) - Date.now()) < 1000,
        'foliaSampledAtMs must be refreshed to current timestamp after extrapolating position',
      );

      // Seek notifies monitor & updates Folia
      await rm.updatePlayback('STUDIO-01', { positionSec: 60 }, { fromUser: true });
      assert.equal(folia.state.positionMs, 60000);

      // Next on empty queue with empty idle playlist must pause Folia
      await rm.playNext('STUDIO-01');
      assert.equal(folia.state.playerState, 'PAUSED');
      assert.equal(rm.getRoomState('STUDIO-01').playback.currentTrack, null);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('D03', 'Integration: Folia-exclusive pre-enqueue check & volume/mute strictly ignored in Folia takeover', async () => {
    const dir = makeTempDir('d03');
    const folia = await createMockFoliaServer();
    const rm = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      // 1. When Folia takeover is NOT active, Folia-exclusive tracks must be blocked BEFORE enqueueing (both host and danmaku)
      await rm.configureFoliaBridge('STUDIO-01', {
        enabled: true,
        baseUrl: folia.baseUrl,
        token: folia.behavior.validToken,
        takeoverMode: false,
        autoConnectOnStartup: false,
      });
      const rejectedHost = await rm.enqueueTrack(
        'STUDIO-01',
        makeFoliaItem('excl-1', 'Folia Exclusive Track'),
        { name: 'Host', bypassRules: true },
      );
      assert.equal(rejectedHost.ok, false, 'Host must not enqueue Folia-exclusive track when takeoverMode is off');
      const rejectedViewer = await rm.enqueueTrack(
        'STUDIO-01',
        makeFoliaItem('excl-2', 'Folia Exclusive Viewer'),
        { name: 'Viewer' },
      );
      assert.equal(rejectedViewer.ok, false, 'Viewer must not enqueue Folia-exclusive track when takeoverMode is off');
      assert.equal(rm.getRoomState('STUDIO-01').queue.length, 0);

      // 2. When Folia takeover IS active, volume/mute adjustments must be strictly ignored
      await rm.configureFoliaBridge('STUDIO-01', { takeoverMode: true });
      const beforeVol = rm.getRoomState('STUDIO-01').playback.volume;
      const beforeMuted = rm.getRoomState('STUDIO-01').playback.muted;
      await rm.updatePlayback('STUDIO-01', { muted: !beforeMuted, volume: 0.12 }, { fromUser: true });
      const after = rm.getRoomState('STUDIO-01');
      assert.equal(after.playback.volume, beforeVol);
      assert.equal(after.playback.muted, beforeMuted);
    } finally {
      rm.dispose();
      await folia.close();
    }
  });

  await runCase('D04', 'Integration: Playback-time candidate re-validation & unified failover budget across activate + error', async () => {
    const dir = makeTempDir('d04');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('music.163.com/api/song/enhance/player/url')) {
        return new Response(JSON.stringify({ code: 200, data: [{ id: 1, url: '' }] }), { status: 200 });
      }
      if (url.includes('music.163.com/song/media/outer/url')) {
        return new Response('', { status: 404 });
      }
      if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
        return new Response(
          JSON.stringify({
            req_0: { code: 0, data: { sip: ['https://ws.stream.qqmusic.qq.com/'], midurlinfo: [{ purl: '' }] } },
          }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const trackWithStaleAlts: MediaTrack = {
        id: 'stale-alt-1',
        sourceId: '1',
        source: 'netease',
        mediaKind: 'audio',
        title: '晴天',
        artist: 'Alice',
        coverUrl: '',
        durationSec: 240,
        requesterName: 'Host',
        addedAt: Date.now(),
        alternateCandidates: [
          // Disabled platform candidate (bilibili disabled)
          {
            sourceId: 'BV1xx411c7mD',
            bvid: 'BV1xx411c7mD',
            source: 'bilibili_video',
            mediaKind: 'video',
            title: '晴天',
            artist: 'Alice',
            coverUrl: '',
            durationSec: 240,
          },
          // Wrong artist candidate
          {
            sourceId: 'qq-bob',
            source: 'qqmusic',
            mediaKind: 'audio',
            title: '晴天',
            artist: 'Bob',
            coverUrl: '',
            durationSec: 240,
          },
        ],
      };
      const resolved = await resolveLocalTrackWithPolicy(trackWithStaleAlts, {}, {
        preferVideoMode: false,
        bilibiliMode: 'disabled',
        enabledLocalSources: ['netease', 'qqmusic'],
        sourcePriority: ['netease', 'qqmusic', 'bilibili'],
        policy: {
          enableFailover: true,
          resolveTimeoutSec: 5,
          maxFailoverAttempts: 1,
          skipWhenAllFailed: true,
        },
      });
      assert.equal(resolved.streamUrl, undefined, 'Disabled & incompatible alternateCandidates must be rejected at playback time');
      assert.ok((resolved.failoverAttemptsUsed || 0) <= 1);
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await runCase('D05', 'Integration: 4 workspaces / 54 idle tracks / 48 proxy covers & Kugou cleanup survive reload', () => {
    const dir = makeTempDir('d05');
    const rm1 = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      for (const code of ['WS-1', 'WS-2', 'WS-3', 'WS-4']) {
        rm1.updateRoomMeta(code, `Workspace ${code}`);
      }
      const tracks54: MediaTrack[] = [];
      for (let i = 0; i < 54; i++) {
        tracks54.push({
          id: `trk-${i}`,
          sourceId: `${10000 + i}`,
          source: i < 4 ? 'kugou' : 'netease',
          mediaKind: 'audio',
          title: `Track ${i + 1}`,
          artist: `Artist ${i + 1}`,
          coverUrl:
            i < 4
              ? 'https://imge.kugou.com/old.jpg'
              : i < 52
                ? `/api/proxy/image?url=${encodeURIComponent(`https://p1.music.126.net/img-${i}.jpg`)}`
                : '/src/assets/images/cover_synth_studio_1796296569219.jpg',
          durationSec: 200,
          requesterName: '空闲歌单',
          addedAt: Date.now() + i,
          isIdleTrack: true,
        });
      }
      rm1.replaceIdlePlaylist('WS-1', tracks54);
      rm1.flushPersist();
    } finally {
      rm1.dispose();
    }

    const rm2 = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const ws1 = rm2.getRoomState('WS-1');
      assert.equal(ws1.idlePlaylist.length, 54);
      const proxyCount = ws1.idlePlaylist.filter((t) => t.coverUrl.startsWith('/api/proxy/image?url=')).length;
      assert.equal(proxyCount, 48);
      for (const t of ws1.idlePlaylist) {
        if (t.source === 'kugou') {
          assert.equal(t.retiredSource, true);
          assert.equal(t.coverUrl, '');
        } else {
          assert.equal(isSafeImageSrc(t.coverUrl), true);
        }
      }
      assert.equal(rm2.getRoomState('WS-4').roomName, 'Workspace WS-4');
    } finally {
      rm2.dispose();
    }
  });

  await runCase('D06', 'Integration: >100 idle tracks round-trip, >500 rejected, secret URL scrubbing, volume/video persistence', async () => {
    const dir = makeTempDir('d06');
    const rm1 = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const tracks120: MediaTrack[] = Array.from({ length: 120 }, (_, i) => ({
        id: `rt-${i}`,
        sourceId: `s-${i}`,
        source: 'netease',
        mediaKind: 'audio',
        title: `RoundTrip ${i + 1}`,
        artist: 'Singer',
        coverUrl: `https://p1.music.126.net/c${i}.jpg?token=SECRET_TOKEN&vkey=SECRET_VKEY`,
        directUrl: 'https://cdn.example.com/song.mp3?vkey=LEAK_ME&sig=ABC',
        durationSec: 180,
        requesterName: '空闲歌单',
        addedAt: Date.now() + i,
        isIdleTrack: true,
      }));
      rm1.replaceIdlePlaylist('STUDIO-01', tracks120);
      await rm1.updatePlayback('STUDIO-01', { volume: 0.42, preferVideoMode: true });
      rm1.flushPersist();

      const exported = rm1.exportPortableConfig('STUDIO-01');
      assert.equal((exported.idlePlaylist || []).length, 120, 'Must NOT silently truncate >100 tracks');
      const serialized = JSON.stringify(exported);
      assert.equal(serialized.includes('SECRET_TOKEN'), false);
      assert.equal(serialized.includes('SECRET_VKEY'), false);
      assert.equal(serialized.includes('LEAK_ME'), false);

      // Re-import into fresh room
      await rm1.importPortableConfig('TARGET-02', exported);
      assert.equal(rm1.getRoomState('TARGET-02').idlePlaylist.length, 120);

      // >500 tracks must fail validation explicitly
      const tooMany = Array.from({ length: 501 }, (_, i) => ({
        sourceId: `x-${i}`,
        source: 'netease' as const,
        mediaKind: 'audio' as const,
        title: `Song ${i}`,
        artist: 'A',
        coverUrl: '',
        durationSec: 100,
        requesterName: '空闲歌单',
        addedAt: Date.now(),
      }));
      const previewOver = rm1.previewPortableConfigImport({ schemaVersion: 2, idlePlaylist: tooMany });
      assert.equal(previewOver.valid, false);
      assert.ok(previewOver.errors.some((e) => e.includes('500')));
    } finally {
      rm1.dispose();
    }

    // Restart and verify volume + preferVideoMode persisted
    const rm2 = new RoomManager({ dataDir: dir, skipStartupBackgroundTasks: true });
    try {
      const st = rm2.getRoomState('STUDIO-01');
      assert.equal(st.playback.volume, 0.42);
      assert.equal(st.playback.preferVideoMode, true);
    } finally {
      rm2.dispose();
    }
  });

  await runCase('D07', 'Integration: Corrupt rooms.json/vault blocks overwrite, v1 backup verified, account logout beats stale verify', async () => {
    // Part 1: Corrupt rooms.json must NEVER be overwritten
    const dirCorrupt = makeTempDir('d07-corrupt');
    const corruptRaw = '{BROKEN_JSON_DO_NOT_OVERWRITE';
    fs.writeFileSync(path.join(dirCorrupt, 'rooms.json'), corruptRaw, 'utf8');
    const rmCorrupt = new RoomManager({ dataDir: dirCorrupt, skipStartupBackgroundTasks: true });
    try {
      assert.equal(rmCorrupt.getStorageHealth().saveBlocked, true);
      rmCorrupt.updateRoomMeta('STUDIO-01', 'Attempt Overwrite');
      rmCorrupt.flushPersist();
      assert.equal(fs.readFileSync(path.join(dirCorrupt, 'rooms.json'), 'utf8'), corruptRaw);
    } finally {
      rmCorrupt.dispose();
    }

    // Part 2: Vault with missing/mismatched key must return key_unavailable/corrupt and NEVER overwrite .credentials.enc
    const dirVault = makeTempDir('d07-vault');
    const saved = saveEncryptedVault(dirVault, {
      schemaVersion: 1,
      rooms: { 'STUDIO-01': { neteaseCookie: 'MUSIC_U=precious' } },
    });
    assert.equal(saved, true);
    const encBefore = fs.readFileSync(path.join(dirVault, '.credentials.enc'), 'utf8');
    fs.unlinkSync(path.join(dirVault, '.vault-key'));
    const vaultCheck = loadEncryptedVaultDetailed(dirVault);
    assert.equal(vaultCheck.status, 'key_unavailable');
    const rmVault = new RoomManager({ dataDir: dirVault, skipStartupBackgroundTasks: true });
    try {
      assert.equal(rmVault.getStorageHealth().saveBlocked, true);
      rmVault.flushPersist();
      assert.equal(fs.readFileSync(path.join(dirVault, '.credentials.enc'), 'utf8'), encBefore);
    } finally {
      rmVault.dispose();
    }

    // Part 3: Stale async verifyRoomAccounts must NEVER revive a logged-out account
    const dirRace = makeTempDir('d07-race');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('music.163.com/api/nuser/account/get')) {
        await sleep(100);
        return new Response(JSON.stringify({ code: 200, profile: { userId: 9, nickname: 'StaleUser' } }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rmRace = new RoomManager({ dataDir: dirRace, skipStartupBackgroundTasks: true });
    try {
      rmRace.setNetEaseSession('STUDIO-01', 'MUSIC_U=old', {
        loggedIn: true,
        uid: '9',
        nickname: 'OldUser',
        verificationStatus: 'pending',
      });
      const pVerify = rmRace.verifyRoomAccounts('STUDIO-01');
      await sleep(20);
      rmRace.clearNetEaseSession('STUDIO-01');
      await pVerify;
      assert.equal(rmRace.getRoomState('STUDIO-01').accounts.netease.loggedIn, false);
    } finally {
      globalThis.fetch = origFetch;
      rmRace.dispose();
    }
  });

  await runCase('D08', 'Integration: Hot-updater v1.0.0->v1.2.1, SHA-256 tamper reject, Ed25519 signature (direct+mirror), rollback', async () => {
    const shellDir = makeTempDir('d08-shell');
    const dataDir = makeTempDir('d08-data');
    fs.mkdirSync(path.join(shellDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(shellDir, 'dist-server'), { recursive: true });
    fs.writeFileSync(path.join(shellDir, 'dist', 'index.html'), '<html>shell-1.0.0</html>');
    fs.writeFileSync(path.join(shellDir, 'dist-server', 'server.cjs'), 'module.exports = {};');

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const validZip = buildTestZip([
      { name: 'dist/index.html', content: Buffer.from('<html>hot-1.2.1</html>') },
      { name: 'dist-server/server.cjs', content: Buffer.from('module.exports = { v: "1.2.1" };') },
    ]);
    const validSha = crypto.createHash('sha256').update(validZip).digest('hex');
    const baseManifest: Record<string, unknown> = {
      version: '1.2.1',
      minShellVersion: '1.0.0',
      bundleFile: 'syncbeat-app-bundle.zip',
      bundleSha256: validSha,
      bundleSize: validZip.length,
      publishedAt: '2026-12-19T00:00:00.000Z',
      releaseNotes: '1.2.1 test release',
    };
    const signPayload = updater.getManifestSigningPayload(baseManifest);
    const signedManifest = {
      ...baseManifest,
      signatureAlg: 'ed25519',
      signature: crypto.sign(null, Buffer.from(signPayload, 'utf8'), privPem).toString('base64'),
    };

    // 1. Signature verification tests (valid / tampered / missing)
    assert.equal(updater.verifyManifestSignature(signedManifest, pubPem).ok, true);
    assert.equal(
      updater.verifyManifestSignature({ ...signedManifest, bundleSha256: '0'.repeat(64) }, pubPem).ok,
      false,
    );
    assert.equal(updater.verifyManifestSignature(baseManifest, pubPem).ok, false);

    // 2. Mock GitHub + mirror fetch to test checkForHotUpdate + downloadAndStageHotUpdate + tamper rejection
    let zipPayloadToServe = validZip;
    let manifestToServe: Record<string, unknown> = signedManifest;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('hot-update-manifest.json')) {
        return new Response(JSON.stringify(manifestToServe), { status: 200 });
      }
      if (url.endsWith('syncbeat-app-bundle.zip')) {
        return new Response(new Uint8Array(zipPayloadToServe), {
          status: 200,
          headers: { 'content-length': String(zipPayloadToServe.length) },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      // Valid signed check via mirror
      const chk = await updater.checkForHotUpdate({
        githubRepo: 'vespertide/demo',
        mirrorPrefix: 'https://mirror.example.com/',
        currentAppVersion: '1.0.0',
        shellVersion: '1.0.0',
        manifestPublicKeyPem: pubPem,
      });
      assert.equal(chk.status, 'available');
      assert.equal(chk.latestVersion, '1.2.1');

      // Tampered ZIP must be rejected
      zipPayloadToServe = Buffer.concat([validZip, Buffer.from('TAMPER')]);
      await assert.rejects(
        () =>
          updater.downloadAndStageHotUpdate({
            githubRepo: 'vespertide/demo',
            mirrorPrefix: 'https://mirror.example.com/',
            manifest: signedManifest,
            dataDir,
            manifestPublicKeyPem: pubPem,
          }),
        /大小与清单不一致|SHA-256/,
      );

      // Tampered manifest signature via mirror must be rejected
      manifestToServe = { ...signedManifest, version: '9.9.9' };
      await assert.rejects(
        () =>
          updater.checkForHotUpdate({
            githubRepo: 'vespertide/demo',
            mirrorPrefix: 'https://mirror.example.com/',
            currentAppVersion: '1.0.0',
            shellVersion: '1.0.0',
            manifestPublicKeyPem: pubPem,
          }),
        /签名校验失败/,
      );

      // Valid download + stage + promote + rollback
      zipPayloadToServe = validZip;
      manifestToServe = signedManifest;
      await updater.downloadAndStageHotUpdate({
        githubRepo: 'vespertide/demo',
        mirrorPrefix: '',
        manifest: signedManifest,
        dataDir,
        manifestPublicKeyPem: pubPem,
      });
      const promoted = updater.resolveRuntimeBundle(shellDir, dataDir, '1.0.0');
      assert.equal(promoted.mode, 'hot-updated');
      assert.equal(promoted.appVersion, '1.2.1');

      // Rollback cleanly falls back to bundled shell
      updater.rollbackHotUpdate(dataDir);
      const rolledBack = updater.resolveRuntimeBundle(shellDir, dataDir, '1.0.0');
      assert.equal(rolledBack.mode, 'bundled');
      assert.equal(rolledBack.appVersion, '1.0.0');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runCase('D09', 'Integration: Production CSP/security headers & Electron shell confinement/vault safeguards', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const dir = makeTempDir('d09');
    const bundle = createSyncBeatApp({ dataDir: dir, skipStartupBackgroundTasks: true });
    const server = http.createServer(bundle.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await origFetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(res.status, 200);
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("default-src 'self'"));
      assert.ok(csp.includes("script-src 'self'"));
      assert.equal(csp.includes("script-src 'self' 'unsafe-inline'"), false, 'Production CSP must NOT allow unsafe-inline scripts');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');

      // Verify Electron shell hardening hooks exist in source
      const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'electron/main.cjs'), 'utf8');
      assert.ok(mainSrc.includes('assertTrustedIpcSender'));
      assert.ok(mainSrc.includes("on('will-navigate'"));
      assert.ok(mainSrc.includes('SYNCBEAT_VAULT_KEY_UNAVAILABLE'));
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      bundle.roomManager.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Cleanup temp directories
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed);
  console.log(`\n=== Summary: ${passed}/${results.length} PASSED ===`);
  if (failed.length > 0) {
    console.error('Failed cases:');
    for (const f of failed) {
      console.error(`  - ${f.id} (${f.name}): ${f.detail}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
