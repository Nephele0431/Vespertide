import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { WebSocketServer, WebSocket as WsClient } from 'ws';

import { createSyncBeatApp } from '../server/createApp';
import { RoomManager } from '../server/roomManager';
import { saveEncryptedVault, loadEncryptedVault } from '../server/credentialVault';
import {
  generateQQMusicQrLogin,
  pollQQMusicQrLogin,
  cancelQQMusicQrLogin,
  verifyQQMusicCookieDetailed,
  searchAndRankTracks,
  resolveLocalTrackWithPolicy,
} from '../server/mediaProviders';
import { detectLocalFoliaConnection } from '../server/foliaBridge';
import { buildModeUrl } from '../src/utils/format';
import type { PortableRoomConfig, SearchResultItem } from '../src/types';

const require = createRequire(import.meta.url);
const updater = require('../electron/updater.cjs') as {
  resolveRuntimeBundle: (shellRootDir: string, dataDir: string, shellVersion: string) => {
    mode: 'hot-updated' | 'bundled';
    appVersion: string;
    shellVersion: string;
    serverEntry: string;
    distDir: string;
  };
  rollbackHotUpdate: (dataDir: string) => boolean;
  checkForHotUpdate: (opts: {
    githubRepo: string;
    mirrorPrefix?: string;
    currentAppVersion: string;
    shellVersion: string;
  }) => Promise<{ status: string; latestVersion: string; manifest: Record<string, unknown> }>;
  downloadAndStageHotUpdate: (opts: {
    githubRepo: string;
    mirrorPrefix?: string;
    manifest: Record<string, unknown>;
    dataDir: string;
  }) => Promise<{ version: string; bundleSize: number }>;
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vespertide-desktop-regression-'));

function makeSubDir(name: string): string {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

/**
 * Minimal standard ZIP builder (method 8 deflate) for testing electron/updater.cjs
 */
function buildTestZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8); // deflate
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(0, 14); // crc32 ignored by updater
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    centralParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function encryptLegacyVault(dataDir: string, rooms: Record<string, any>): void {
  saveEncryptedVault(dataDir, {
    schemaVersion: 1,
    lastActiveRoomCode: Object.keys(rooms)[0],
    rooms,
  });
}

function decryptVault(dataDir: string): Record<string, any> {
  return loadEncryptedVault(dataDir).rooms;
}

/**
 * Lightweight Mock Folia 0.8.4 Stage Server for Group 4 tests
 */
class MiniMockFoliaServer {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  readonly wsClients = new Set<WsClient>();
  baseUrl = '';
  expectedToken = 'folia-regression-secret-084';
  force401 = false;
  playerState: 'IDLE' | 'PLAYING' | 'PAUSED' = 'IDLE';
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
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  catalog: Array<{
    songId: number;
    title: string;
    artists: string[];
    album: string;
    durationMs: number;
    coverUrl: string;
    provider: string;
    songRef: string;
  }> = [
    {
      songId: 1001,
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      durationMs: 269000,
      coverUrl: 'https://example.com/qingtian.jpg',
      provider: 'netease',
      songRef: 'netease:1001',
    },
    {
      songId: 1003,
      title: '稻香',
      artists: ['周杰伦'],
      album: '魔杰座',
      durationMs: 223000,
      coverUrl: 'https://example.com/daoxiang.jpg',
      provider: 'netease',
      songRef: 'netease:1003',
    },
  ];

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
      if (this.force401 || req.headers.authorization !== `Bearer ${this.expectedToken}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wsClients.add(ws);
        ws.on('close', () => this.wsClients.delete(ws));
        ws.send(JSON.stringify({ ...this.statusPayload(), event: 'STATUS' }));
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const ws of this.wsClients) ws.close();
    this.wsClients.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => this.server.close(() => resolve()));
    });
  }

  private statusPayload() {
    return {
      domain: 'player-playback',
      direction: 'inside-out',
      playbackContext: 'normal-playback',
      current: this.current,
      playerState: this.playerState,
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      sampledAtMs: Date.now(),
      updatedAt: Date.now(),
      controlCapabilities: { play: false, pause: true, resume: true, seek: true, previous: true, next: true },
    };
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private async readBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const body = req.method === 'POST' ? await this.readBody(req) : undefined;
    this.requests.push({ method: req.method || 'GET', path: url.pathname, body });

    if (req.method === 'GET' && url.pathname === '/stage/health') {
      const port = (this.server.address() as AddressInfo).port;
      this.sendJson(res, 200, { enabled: true, modeEnabled: true, source: 'stage-api', port, activeEntryKind: null });
      return;
    }

    if (this.force401 || req.headers.authorization !== `Bearer ${this.expectedToken}`) {
      this.sendJson(res, 401, { error: 'Unauthorized.' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/stage/player/status') {
      this.sendJson(res, 200, this.statusPayload());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/stage/player/time') {
      this.sendJson(res, 200, {
        domain: 'player-playback',
        direction: 'inside-out',
        playbackContext: 'normal-playback',
        playerState: this.playerState,
        positionMs: this.positionMs,
        durationMs: this.durationMs,
        sampledAtMs: Date.now(),
        updatedAt: Date.now(),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/stage/player/search') {
      const p = (body || {}) as { query?: string; limit?: number };
      const q = String(p.query || '').toLowerCase();
      const songs = this.catalog.filter(
        (s) => s.title.toLowerCase().includes(q) || s.artists.some((a) => a.toLowerCase().includes(q)) || q.includes(s.title.toLowerCase()),
      );
      this.sendJson(res, 200, {
        domain: 'player-playback',
        direction: 'outside-in',
        query: p.query || '',
        provider: 'netease',
        songs: songs.slice(0, p.limit || 10),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/stage/player/play') {
      const p = (body || {}) as { songId?: string | number };
      const ref = typeof p.songId === 'number' ? `netease:${p.songId}` : String(p.songId || '');
      const matched = this.catalog.find((s) => s.songRef === ref);
      if (!matched) {
        this.sendJson(res, 400, { error: 'Song not found', code: 'INVALID_STAGE_PLAYER_PLAY_SONG_ID' });
        return;
      }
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
      this.sendJson(res, 200, {
        domain: 'player-playback',
        direction: 'outside-in',
        ok: true,
        songId: matched.songId,
        provider: matched.provider,
        songRef: matched.songRef,
      });
      for (const ws of this.wsClients) {
        if (ws.readyState === WsClient.OPEN) {
          ws.send(JSON.stringify({ ...this.statusPayload(), event: 'TRACK_CHANGED' }));
        }
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/stage/player/control') {
      const p = (body || {}) as { action?: string; positionMs?: number };
      if (p.action === 'pause') this.playerState = 'PAUSED';
      else if (p.action === 'resume') this.playerState = 'PLAYING';
      else if (p.action === 'seek' && typeof p.positionMs === 'number') this.positionMs = p.positionMs;
      this.sendJson(res, 200, { domain: 'player-playback', direction: 'outside-in', ok: true, action: p.action });
      return;
    }

    this.sendJson(res, 404, { error: 'Not Found' });
  }
}

async function runRegressionTests() {
  const passed: string[] = [];

  // =========================================================================
  // GROUP 1: OBS Overlay Preservation, Public Redaction & Real obsOverlayCount
  // =========================================================================
  {
    // Verify URL params builder strictly preserves mode=overlay & room/skin/layout/w/h
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:3000' },
    };
    let overlayUrl = '';
    try {
      overlayUrl = buildModeUrl('overlay', 'LIVE01', 'vinyl', 'horizontal', {
        width: 680,
        height: 320,
      });
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window?: unknown }).window = prevWindow;
    }
    assert.ok(overlayUrl.includes('mode=overlay'));
    assert.ok(overlayUrl.includes('room=LIVE01'));
    assert.ok(overlayUrl.includes('skin=vinyl'));
    assert.ok(overlayUrl.includes('layout=horizontal'));
    assert.ok(overlayUrl.includes('w=680'));
    assert.ok(overlayUrl.includes('h=320'));

    const g1Dir = makeSubDir('group1-obs');
    const bundle = createSyncBeatApp({ dataDir: g1Dir, skipStartupBackgroundTasks: true });
    const server = http.createServer(bundle.app);
    bundle.attachWebSocket(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
      const rm = bundle.roomManager;
      rm.getOrCreateRoom('LIVE01');
      // Attach sensitive secrets internally to confirm overlay redacts them
      await rm.configureFoliaBridge('LIVE01', {
        enabled: false,
        baseUrl: 'http://127.0.0.1:32107',
        token: 'TOP-SECRET-FOLIA-TOKEN-XYZ',
      });

      // 1a. Public overlay HTTP GET returns redacted room state
      const overlayRes = await fetch(`${baseUrl}/api/rooms/LIVE01?role=overlay`);
      assert.equal(overlayRes.status, 200);
      const overlayText = await overlayRes.text();
      assert.ok(!overlayText.includes('TOP-SECRET-FOLIA-TOKEN-XYZ'), 'OBS GET must not leak Folia token');
      assert.ok(!overlayText.includes('127.0.0.1:32107'), 'OBS GET must not leak Folia baseUrl');

      // 1b. Console WS alone -> obsOverlayCount === 0
      const consoleWs = new WsClient(`${wsBase}/ws?room=LIVE01&role=console&label=Desktop`);
      await new Promise<void>((r) => consoleWs.once('open', () => r()));
      await waitFor(() => rm.getRoomState('LIVE01').devices.length === 1);
      assert.equal(rm.getRoomState('LIVE01').obsOverlayCount, 0);

      // 1c. Connect OBS overlay WS -> obsOverlayCount === 1 and receives real-time updates
      const obsMessages: Array<{ type: string; payload: any }> = [];
      const obsWs = new WsClient(`${wsBase}/ws?room=LIVE01&role=overlay&label=OBS`);
      obsWs.on('message', (data) => {
        obsMessages.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise<void>((r) => obsWs.once('open', () => r()));
      await waitFor(() => rm.getRoomState('LIVE01').obsOverlayCount === 1);

      // Enqueue two direct tracks so local playback triggers and OBS receives track, requester, queue, pause, progress, skip
      const trackA: SearchResultItem = {
        source: 'direct',
        mediaKind: 'audio',
        sourceId: 'obs-track-a',
        title: '星海之歌',
        artist: '云汐',
        coverUrl: '',
        durationSec: 210,
        directUrl: 'https://example.com/a.mp3',
      };
      const trackB: SearchResultItem = {
        source: 'direct',
        mediaKind: 'audio',
        sourceId: 'obs-track-b',
        title: '暮潮回响',
        artist: '云汐',
        coverUrl: '',
        durationSec: 185,
        directUrl: 'https://example.com/b.mp3',
      };
      await rm.enqueueTrack('LIVE01', trackA, { name: '观众小红', bypassRules: true });
      await rm.enqueueTrack('LIVE01', trackB, { name: '舰长阿蓝', bypassRules: true });
      await rm.updatePlayback('LIVE01', { positionSec: 45 }, { fromUser: true });
      await rm.updatePlayback('LIVE01', { isPlaying: false }, { fromUser: true });
      await rm.playNext('LIVE01');

      await waitFor(() =>
        obsMessages.some(
          (m) =>
            (m.type === 'room:state' && m.payload?.playback?.currentTrack?.title === '暮潮回响') ||
            (m.type === 'playback:update' && m.payload?.currentTrack?.title === '暮潮回响'),
        ),
      );
      const serializedObs = JSON.stringify(obsMessages);
      assert.ok(serializedObs.includes('观众小红'), 'OBS should receive requesterName');
      assert.ok(serializedObs.includes('星海之歌'), 'OBS should receive initial track');
      assert.ok(serializedObs.includes('暮潮回响'), 'OBS should receive skipped next track');
      assert.ok(!serializedObs.includes('TOP-SECRET-FOLIA-TOKEN-XYZ'), 'OBS WS must never leak token');

      // 1d. Close OBS WS -> obsOverlayCount drops back to 0
      obsWs.close();
      await waitFor(() => rm.getRoomState('LIVE01').obsOverlayCount === 0);
      consoleWs.close();
      await new Promise((r) => setTimeout(r, 80));

      passed.push('[Group 1] OBS 透明组件链接参数、脱敏广播、曲目/点歌人/队列/暂停/切歌同步及真实 obsOverlayCount 全部通过');
    } finally {
      bundle.roomManager.dispose();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  // =========================================================================
  // GROUP 2: Fresh Install, v1.1.0 Upgrade Migration, Restart, Config Import,
  //          Locked Room Local Migration, Retired Routes & Hot Updater
  // =========================================================================
  {
    // 2a. Fresh install defaults
    const freshDir = makeSubDir('group2-fresh');
    const rmFresh = new RoomManager({ dataDir: freshDir, skipStartupBackgroundTasks: true });
    try {
      const st = rmFresh.getRoomState('LIVE01');
      assert.deepEqual(st.rules.enabledLocalSources, ['netease', 'qqmusic', 'bilibili']);
      assert.equal(st.rules.bilibiliSourceMode, 'aggregate_and_fallback');
      assert.equal(st.foliaBridge.takeoverMode, false);
      assert.ok(!st.rules.enabledSources.includes('kugou'));
    } finally {
      rmFresh.dispose();
    }

    // 2b. v1.1.0 upgrade migration + rooms.backup-v1.json + idempotent restart + vault preservation
    const upgradeDir = makeSubDir('group2-upgrade');
    const salt = crypto.randomBytes(16).toString('hex');
    const passcodeHash = `${salt}:${crypto.scryptSync('host-pass-999', salt, 32).toString('hex')}`;
    const legacyRoomsJson = {
      LIVE01: {
        roomCode: 'LIVE01',
        roomName: '旧版测试直播间',
        hostPasscodeHash: passcodeHash,
        identityCodeHash: 'legacy-identity-hash',
        bilibiliRoomId: '22334455',
        rules: {
          commandPrefix: '点歌',
          enabledSources: ['netease', 'kugou', 'bilibili_video'],
          autoVipFallback: true,
          idleAutoPlay: true,
          allowAudienceWebRequest: true,
          maxQueueSize: 30,
        },
        overlay: {
          skin: 'vinyl',
          layoutMode: 'horizontal',
          customSizeEnabled: true,
          customWidth: 700,
          customHeight: 340,
          showCover: true,
          showRequester: true,
          showUpcoming: true,
          upcomingCount: 4,
          accentColor: '#38bdf8',
          fontScale: 1,
          showVideoInOverlay: false,
        },
        queue: [
          {
            id: 'q-kugou-1',
            sourceId: 'KUGOUHASH123',
            source: 'kugou',
            mediaKind: 'audio',
            title: '旧酷狗收藏曲',
            artist: '老歌手',
            coverUrl: '',
            durationSec: 200,
            requesterName: '老观众',
            addedAt: Date.now() - 50000,
          },
          {
            id: 'q-folia-1',
            sourceId: '123456',
            foliaSongRef: 'netease:123456',
            foliaProvider: 'netease',
            source: 'folia',
            mediaKind: 'audio',
            title: '旧Folia曲',
            artist: 'Folia歌手',
            coverUrl: '',
            durationSec: 210,
            requesterName: '老观众2',
            addedAt: Date.now() - 40000,
          },
        ],
        idlePlaylist: [
          {
            id: 'idle-kugou-1',
            sourceId: 'KUGOUHASH999',
            source: 'kugou',
            mediaKind: 'audio',
            title: '旧空闲酷狗曲',
            artist: '空闲歌手',
            coverUrl: '',
            durationSec: 190,
            requesterName: '空闲歌单',
            addedAt: Date.now() - 30000,
          },
        ],
        idleCustomized: true,
        foliaEnabled: true,
        foliaBaseUrl: 'http://127.0.0.1:32107',
        foliaSyncPlayback: true,
      },
    };
    fs.writeFileSync(path.join(upgradeDir, 'rooms.json'), JSON.stringify(legacyRoomsJson, null, 2), 'utf8');
    encryptLegacyVault(upgradeDir, {
      LIVE01: {
        bilibiliCookie: 'SESSDATA=legacy-bili; DedeUserID=987654',
        neteaseCookie: 'MUSIC_U=legacy-ne-token',
        qqmusicCookie: 'uin=112233; qm_keyst=legacy-qq-key',
        kugouCookie: 'token=legacy-kugou-preserved',
        foliaToken: 'legacy-folia-bearer-token',
        accounts: {
          bilibili: { loggedIn: true, uid: '987654', nickname: '原B站主播' },
          netease: { loggedIn: true, uid: '10001', nickname: '原网易云VIP', vipLabel: '黑胶VIP' },
          qqmusic: { loggedIn: true, uid: '112233', nickname: '原QQ绿钻', vipLabel: '绿钻VIP' },
        },
      },
    });

    const bundle2 = createSyncBeatApp({ dataDir: upgradeDir, skipStartupBackgroundTasks: true });
    const server2 = http.createServer(bundle2.app);
    bundle2.attachWebSocket(server2);
    await new Promise<void>((r) => server2.listen(0, '127.0.0.1', () => r()));
    const port2 = (server2.address() as AddressInfo).port;
    const base2 = `http://127.0.0.1:${port2}`;
    const wsBase2 = `ws://127.0.0.1:${port2}`;

    try {
      // Backup file created
      const backupPath = path.join(upgradeDir, 'rooms.backup-v1.json');
      assert.ok(fs.existsSync(backupPath), 'Upgrade must create rooms.backup-v1.json');
      const backupContent = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      assert.equal(backupContent.LIVE01?.roomName, '旧版测试直播间');
      assert.equal(backupContent.LIVE01?.schemaVersion, undefined);

      const st = bundle2.roomManager.getRoomState('LIVE01');
      assert.equal(st.roomName, '旧版测试直播间');
      assert.equal(st.liveBridge.bilibiliRoomId, '22334455');
      assert.equal(st.overlay.skin, 'vinyl');
      assert.equal(st.overlay.customWidth, 700);
      assert.equal(st.accounts.bilibili.loggedIn, true);
      assert.equal(st.accounts.netease.loggedIn, true);
      assert.equal(st.accounts.qqmusic.loggedIn, true);
      assert.equal(st.foliaBridge.hasToken, true);
      assert.equal(st.foliaBridge.takeoverMode, false, 'Legacy foliaSyncPlayback must NOT auto-enable dual output');
      assert.ok(st.foliaBridge.upgradeNotice, 'Upgrade notice should explain single-output takeover migration');
      assert.deepEqual(st.rules.enabledLocalSources, ['netease', 'bilibili']);
      assert.equal(st.rules.allowAudienceWebRequest, false);
      assert.equal(st.queue[0]?.retiredSource, true);
      assert.equal(st.queue[0]?.title, '旧酷狗收藏曲');
      assert.equal(st.queue[1]?.foliaSongRef, 'netease:123456');
      assert.equal(st.idlePlaylist[0]?.retiredSource, true);

      // Verify encrypted vault still preserves legacy kugouCookie for rollback
      const vaultAfter = decryptVault(upgradeDir) as Record<string, { kugouCookie?: string; foliaToken?: string }>;
      assert.equal(vaultAfter.LIVE01?.kugouCookie, 'token=legacy-kugou-preserved');
      assert.equal(vaultAfter.LIVE01?.foliaToken, 'legacy-folia-bearer-token');

      // 2c. Retired multi-device routes return 404 / WS close 4410
      const qrResp = await fetch(`${base2}/api/qrcode?text=test`);
      assert.equal(qrResp.status, 404);
      const bindResp = await fetch(`${base2}/api/rooms/LIVE01/identity/bind`, { method: 'POST' });
      assert.equal(bindResp.status, 404);

      const remoteCloseCode = await new Promise<number>((resolve) => {
        const ws = new WsClient(`${wsBase2}/ws?room=LIVE01&role=remote`);
        ws.once('close', (code) => resolve(code));
      });
      assert.equal(remoteCloseCode, 4410);

      const requestCloseCode = await new Promise<number>((resolve) => {
        const ws = new WsClient(`${wsBase2}/ws?room=LIVE01&role=request`);
        ws.once('close', (code) => resolve(code));
      });
      assert.equal(requestCloseCode, 4410);

      // 2d. Legacy passcode locked room: rejects wrong passcode & migrates to local workspace on right passcode
      const unauthPatch = await fetch(`${base2}/api/rooms/LIVE01/rules`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxQueueSize: 50 }),
      });
      assert.equal(unauthPatch.status, 401);

      const badMigrate = await fetch(`${base2}/api/rooms/LIVE01/auth/migrate-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'wrong-pass' }),
      });
      assert.equal(badMigrate.status, 401);

      const okMigrate = await fetch(`${base2}/api/rooms/LIVE01/auth/migrate-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'host-pass-999' }),
      });
      assert.equal(okMigrate.status, 200);
      const migratedJson = (await okMigrate.json()) as { state: { hasHostPasscode: boolean; identityBound: boolean; accounts: { netease: { loggedIn: boolean } } } };
      assert.equal(migratedJson.state.hasHostPasscode, false);
      assert.equal(migratedJson.state.identityBound, false);
      assert.equal(migratedJson.state.accounts.netease.loggedIn, true);

      // 2e. Export strictly scrubs all secrets; v1 import edge cases never silently auto-enable all sources
      const exported = bundle2.roomManager.exportPortableConfig('LIVE01');
      assert.equal(exported.schemaVersion, 2);
      const exportedText = JSON.stringify(exported);
      assert.ok(!exportedText.includes('legacy-bili'));
      assert.ok(!exportedText.includes('legacy-ne-token'));
      assert.ok(!exportedText.includes('legacy-qq-key'));
      assert.ok(!exportedText.includes('legacy-folia-bearer-token'));
      assert.ok(!exportedText.includes(passcodeHash));

      // Set custom v2 preferences, then import v1 config omitting those fields
      bundle2.roomManager.updateRules('LIVE01', {
        sourcePriority: ['qqmusic', 'netease', 'bilibili'],
        mergeSearchResults: false,
        preferOriginalVersion: false,
      });

      // Edge case A: v1 config with omitted v2 fields + Kugou-only -> enabledLocalSources = [], v2 prefs kept
      const v1KugouOnly: Partial<PortableRoomConfig> = {
        schemaVersion: 1,
        rules: {
          commandPrefix: '点歌',
          enabledSources: ['kugou'],
          autoVipFallback: false,
        },
      };
      const prevA = bundle2.roomManager.previewPortableConfigImport(v1KugouOnly);
      assert.equal(prevA.valid, true);
      assert.ok(prevA.warnings.some((w) => w.includes('酷狗')));
      const afterA = await bundle2.roomManager.importPortableConfig('LIVE01', v1KugouOnly);
      assert.deepEqual(afterA.rules.enabledLocalSources, []);
      assert.deepEqual(afterA.rules.sourcePriority, ['qqmusic', 'netease', 'bilibili']);
      assert.equal(afterA.rules.mergeSearchResults, false);
      assert.equal(afterA.rules.preferOriginalVersion, false);

      // Edge case B: v1 config with Folia-only -> enabledLocalSources = []
      const afterB = await bundle2.roomManager.importPortableConfig('LIVE01', {
        schemaVersion: 1,
        rules: { enabledSources: ['folia'], autoVipFallback: false },
      });
      assert.deepEqual(afterB.rules.enabledLocalSources, []);

      // Edge case C: v1 config with NetEase + autoVipFallback (Bilibili fallback-only)
      const afterC = await bundle2.roomManager.importPortableConfig('LIVE01', {
        schemaVersion: 1,
        rules: { enabledSources: ['netease'], autoVipFallback: true },
      });
      assert.deepEqual(afterC.rules.enabledLocalSources, ['netease']);
      assert.equal(afterC.rules.bilibiliSourceMode, 'fallback_only');

      // 2f. Second startup (restart persistence) + backup file untouched
      const backupMtimeBefore = fs.statSync(backupPath).mtimeMs;
      bundle2.roomManager.dispose();
      await new Promise<void>((r) => server2.close(() => r()));

      const rmRestart = new RoomManager({ dataDir: upgradeDir, skipStartupBackgroundTasks: true });
      try {
        const restarted = rmRestart.getRoomState('LIVE01');
        assert.equal(restarted.roomName, '旧版测试直播间');
        assert.equal(restarted.hasHostPasscode, false);
        assert.equal(restarted.accounts.netease.loggedIn, true);
        assert.equal(restarted.foliaBridge.hasToken, true);
        assert.equal(restarted.rules.bilibiliSourceMode, 'fallback_only');
        assert.equal(fs.statSync(backupPath).mtimeMs, backupMtimeBefore, 'rooms.backup-v1.json must not be overwritten');
      } finally {
        rmRestart.dispose();
      }
    } finally {
      bundle2.roomManager.dispose();
      try {
        await new Promise<void>((r) => server2.close(() => r()));
      } catch {
        // already closed
      }
    }

    // 2g. Hot Updater unit test: check -> bad SHA-256 reject -> valid download/stage -> promote -> rollback
    {
      const shellDir = makeSubDir('group2-shell');
      const updDataDir = makeSubDir('group2-updater-data');
      fs.mkdirSync(path.join(shellDir, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(shellDir, 'dist-server'), { recursive: true });
      fs.writeFileSync(path.join(shellDir, 'dist', 'index.html'), '<html>shell-1.0.0</html>');
      fs.writeFileSync(path.join(shellDir, 'dist-server', 'server.cjs'), '// shell');

      const zipV11 = buildTestZip([
        { name: 'dist/index.html', content: '<html>hot-1.1.0</html>' },
        { name: 'dist-server/server.cjs', content: '// hot-1.1.0' },
      ]);
      const shaV11 = crypto.createHash('sha256').update(zipV11).digest('hex');

      const zipV12 = buildTestZip([
        { name: 'dist/index.html', content: '<html>hot-1.2.0</html>' },
        { name: 'dist-server/server.cjs', content: '// hot-1.2.0' },
      ]);
      const shaV12 = crypto.createHash('sha256').update(zipV12).digest('hex');

      const origFetch = globalThis.fetch;
      try {
        let activeManifest: Record<string, unknown> = {
          version: '1.1.0',
          minShellVersion: '1.0.0',
          bundleFile: 'vespertide-hot-1.1.0.zip',
          bundleSha256: shaV11,
          bundleSize: zipV11.length,
          releaseNotes: 'Test v1.1.0',
        };
        let activeZip = zipV11;

        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/hot-update-manifest.json')) {
            return new Response(JSON.stringify(activeManifest), { status: 200 });
          }
          if (url.endsWith('.zip')) {
            return new Response(new Uint8Array(activeZip), {
              status: 200,
              headers: { 'content-length': String(activeZip.length) },
            });
          }
          return new Response('Not Found', { status: 404 });
        }) as typeof fetch;

        // Check & reject tampered SHA-256
        const chk1 = await updater.checkForHotUpdate({
          githubRepo: 'demo/vespertide',
          currentAppVersion: '1.0.0',
          shellVersion: '1.0.0',
        });
        assert.equal(chk1.status, 'available');
        await assert.rejects(
          updater.downloadAndStageHotUpdate({
            githubRepo: 'demo/vespertide',
            manifest: { ...activeManifest, bundleSha256: '0'.repeat(64) },
            dataDir: updDataDir,
          }),
          /SHA-256/,
        );

        // Stage valid v1.1.0 & promote on boot
        await updater.downloadAndStageHotUpdate({
          githubRepo: 'demo/vespertide',
          manifest: activeManifest,
          dataDir: updDataDir,
        });
        const boot11 = updater.resolveRuntimeBundle(shellDir, updDataDir, '1.0.0');
        assert.equal(boot11.mode, 'hot-updated');
        assert.equal(boot11.appVersion, '1.1.0');

        // Stage valid v1.2.0 -> promote (moves v1.1.0 to app-backup) -> rollback restores v1.1.0!
        activeManifest = {
          version: '1.2.0',
          minShellVersion: '1.0.0',
          bundleFile: 'vespertide-hot-1.2.0.zip',
          bundleSha256: shaV12,
          bundleSize: zipV12.length,
          releaseNotes: 'Test v1.2.0',
        };
        activeZip = zipV12;
        await updater.downloadAndStageHotUpdate({
          githubRepo: 'demo/vespertide',
          manifest: activeManifest,
          dataDir: updDataDir,
        });
        const boot12 = updater.resolveRuntimeBundle(shellDir, updDataDir, '1.0.0');
        assert.equal(boot12.mode, 'hot-updated');
        assert.equal(boot12.appVersion, '1.2.0');

        const rolledBack = updater.rollbackHotUpdate(updDataDir);
        assert.equal(rolledBack, true);
        const bootAfterRollback = updater.resolveRuntimeBundle(shellDir, updDataDir, '1.0.0');
        assert.equal(bootAfterRollback.mode, 'hot-updated');
        assert.equal(bootAfterRollback.appVersion, '1.1.0');
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    passed.push('[Group 2] 新安装、v1.1.0 自动备份迁移、二次启动、旧口令迁移本机、边界配置导入、废弃路由拦截与热更新校验回滚全部通过');
  }

  // =========================================================================
  // GROUP 3: QQ QR Login States, Account Verification, Multi-Source Ranking,
  //          Local Failover/Skip/Retry, Zero Kugou Requests & Danmaku Rules
  // =========================================================================
  {
    const origFetch = globalThis.fetch;
    let kugouRequests = 0;
    let qqPollMode: 'waiting' | 'scanned' | 'expired' | 'cancelled' | 'invalid' | 'network_error' | 'confirmed' = 'waiting';
    let qqVerifyMode: 'valid' | 'invalid' | 'network_error' = 'valid';
    let nePlayable = true;
    let qqPlayable = true;

    const fakePng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );

    const makeHeadersWithCookies = (cookies: string[]) => {
      const h = new Headers({ 'content-type': 'application/json' });
      for (const c of cookies) {
        h.append('set-cookie', c);
      }
      return h;
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (/kugou/i.test(url)) {
        kugouRequests += 1;
        throw new Error(`FORBIDDEN KUGOU NETWORK CALL: ${url}`);
      }

      // QQ xlogin bootstrap (no external network call)
      if (url.includes('ptlogin2.qq.com/cgi-bin/xlogin')) {
        return new Response('', {
          status: 200,
          headers: makeHeadersWithCookies(['pt_login_sig=mockloginsig; Path=/; Domain=qq.com']),
        });
      }

      // QQ QR generate
      if (url.includes('ptqrshow')) {
        const h = makeHeadersWithCookies(['qrsig=mockqrsig123456; Path=/; Domain=qq.com']);
        h.set('content-type', 'image/png');
        return new Response(new Uint8Array(fakePng), {
          status: 200,
          headers: h,
        });
      }

      // QQ QR poll
      if (url.includes('ptqrlogin')) {
        if (qqPollMode === 'network_error') {
          throw new Error('simulated timeout');
        }
        if (qqPollMode === 'waiting') {
          return new Response("ptuiCB('66','0','','0','二维码未失效。','')", { status: 200 });
        }
        if (qqPollMode === 'scanned') {
          return new Response("ptuiCB('67','0','','0','二维码认证中。','')", { status: 200 });
        }
        if (qqPollMode === 'expired') {
          return new Response("ptuiCB('65','0','','0','二维码已失效。','')", { status: 200 });
        }
        if (qqPollMode === 'cancelled') {
          return new Response("ptuiCB('68','0','','0','本次登录已被拒绝。','')", { status: 200 });
        }
        if (qqPollMode === 'invalid') {
          return new Response("ptuiCB('99','0','','0','异常错误。','')", { status: 200 });
        }
        return new Response(
          "ptuiCB('0','0','https://ptlogin2.y.qq.com/check_sig?pttype=1','0','登录成功！','测试QQ昵称')",
          {
            status: 200,
            headers: makeHeadersWithCookies(['uin=o12345678; Path=/', 'skey=@mockskey; Path=/', 'qm_keyst=Q_H_L_MOCK_KEY; Path=/']),
          },
        );
      }

      // QQ check_sig redirect & authorize & musics.fcg
      if (url.includes('check_sig')) {
        return new Response('', {
          status: 302,
          headers: makeHeadersWithCookies(['p_skey=mockpskey; Path=/', 'p_uin=o12345678; Path=/']),
        });
      }
      if (url.includes('oauth2.0/authorize')) {
        const h = makeHeadersWithCookies(['qqmusic_key=mockqmkey; Path=/']);
        h.set('location', 'https://y.qq.com/portal/wx_redirect.html?code=MOCKCODE123');
        return new Response('', { status: 302, headers: h });
      }
      if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
        const bodyText = typeof init?.body === 'string' ? init.body : '';
        if (bodyText.includes('QQConnectLogin.LoginServer')) {
          return new Response(
            JSON.stringify({
              req: {
                code: 0,
                data: {
                  musicid: 12345678,
                  musickey: 'Q_H_L_MOCK_KEY',
                  nick: '测试QQ绿钻号',
                  headimgurl: 'https://example.com/qq-avatar.jpg',
                },
              },
            }),
            { status: 200 },
          );
        }
        if (bodyText.includes('music.search.SearchCgiServer') || bodyText.includes('DoSearchForQQMusicDesktop')) {
          const payload = {
            code: 0,
            data: {
              body: {
                song: {
                  list: [
                    {
                      mid: 'qq-qingtian-orig',
                      id: 9001,
                      name: '晴天',
                      title: '晴天',
                      singer: [{ name: '周杰伦' }],
                      album: { mid: 'alb1', name: '叶惠美' },
                      interval: 269,
                      pay: { pay_play: 0 },
                    },
                    {
                      mid: 'qq-qingtian-cover',
                      id: 9002,
                      name: '晴天 (翻唱版)',
                      title: '晴天 (翻唱版)',
                      singer: [{ name: '路人翻唱' }],
                      album: { mid: 'alb2', name: '翻唱集' },
                      interval: 265,
                      pay: { pay_play: 0 },
                    },
                  ],
                },
              },
            },
          };
          return new Response(JSON.stringify({ req: payload, req_0: payload }), { status: 200 });
        }
        if (bodyText.includes('CgiGetVkey')) {
          if (!qqPlayable) {
            return new Response(JSON.stringify({ req_0: { code: 0, data: { midurlinfo: [{ purl: '' }] } } }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              req_0: {
                code: 0,
                data: {
                  sip: ['https://ws.stream.qqmusic.qq.com/'],
                  midurlinfo: [{ purl: 'M500qq-qingtian-orig.mp3?vkey=mock' }],
                },
              },
            }),
            { status: 200 },
          );
        }
        if (bodyText.includes('music.user.UserInfoServer')) {
          if (qqVerifyMode === 'network_error') {
            throw new Error('simulated qq musicu network error');
          }
          if (qqVerifyMode === 'invalid') {
            return new Response(JSON.stringify({ code: 0, user: { code: 1000, data: {} } }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              user: { code: 0, data: { nick: '验证通过QQ号', headurl: 'https://example.com/qq-v.jpg', vip: 1 } },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }

      // QQ profile verification endpoint
      if (url.includes('c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg')) {
        if (qqVerifyMode === 'network_error') {
          throw new Error('simulated qq network error');
        }
        if (qqVerifyMode === 'invalid') {
          return new Response(JSON.stringify({ code: 1000, data: {} }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              creator: {
                nick: '验证通过QQ号',
                headpic: 'https://example.com/qq-v.jpg',
                uin: 12345678,
                encrypt_uin: 'o12345678',
                is_vip: 1,
              },
            },
          }),
          { status: 200 },
        );
      }

      // NetEase search & url
      if (url.includes('music.163.com/api/cloudsearch/pc') || url.includes('music.163.com/api/search/get')) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songs: [
                {
                  id: 186016,
                  name: '晴天',
                  ar: [{ name: '周杰伦' }],
                  al: { name: '叶惠美', picUrl: 'https://example.com/ne-qingtian.jpg' },
                  dt: 269000,
                  fee: 0,
                },
                {
                  id: 186017,
                  name: '晴天 (Live)',
                  ar: [{ name: '周杰伦' }],
                  al: { name: '演唱会Live', picUrl: 'https://example.com/ne-live.jpg' },
                  dt: 290000,
                  fee: 0,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('music.163.com/api/song/enhance/player/url')) {
        if (!nePlayable) {
          // Simulate 30s VIP trial clip -> must be rejected as trial!
          return new Response(
            JSON.stringify({
              code: 200,
              data: [
                {
                  id: 186016,
                  url: 'https://m7.music.126.net/trial.mp3',
                  time: 30000,
                  freeTrialInfo: { start: 0, end: 30 },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            data: [{ id: 186016, url: 'https://m7.music.126.net/full-186016.mp3', time: 269000 }],
          }),
          { status: 200 },
        );
      }

      if (url.includes('music.163.com/song/media/outer/url')) {
        if (!nePlayable) {
          return new Response('', { status: 404 });
        }
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }
      if (url.includes('ws.stream.qqmusic.qq.com') || url.includes('m7.music.126.net')) {
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }

      // Bilibili video / audio info & search
      if (url.includes('api.bilibili.com/x/web-interface/view')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV1xx411c7mD',
              cid: 778899,
              title: '晴天 官方MV',
              owner: { name: 'B站音乐UP' },
              pic: 'https://example.com/bv.jpg',
              duration: 270,
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('www.bilibili.com/audio/music-service-c/web/song/info')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              id: 12345,
              title: 'B站AU音频曲',
              author: 'AU作者',
              cover: 'https://example.com/au.jpg',
              duration: 195,
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('api.bilibili.com/x/web-interface/search/type')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              result: [
                {
                  bvid: 'BV1biliSearch1',
                  title: '晴天 纯音乐伴奏',
                  author: '伴奏UP',
                  pic: '//example.com/bili-inst.jpg',
                  duration: '4:25',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('api.bilibili.com/x/player/playurl')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              durl: [{ url: 'https://upos-sz.bilivideo.com/mock.mp4' }],
            },
          }),
          { status: 200 },
        );
      }

      return origFetch(input as any, init);
    }) as typeof fetch;

    try {
      // 3a. QQ Music QR login states
      const qr1 = await generateQQMusicQrLogin();
      assert.ok(qr1.qrSessionId);
      assert.ok(qr1.qrDataUrl.startsWith('data:image/png;base64,'));

      qqPollMode = 'waiting';
      assert.equal((await pollQQMusicQrLogin(qr1.qrSessionId)).status, 'waiting');
      qqPollMode = 'scanned';
      assert.equal((await pollQQMusicQrLogin(qr1.qrSessionId)).status, 'scanned');
      qqPollMode = 'network_error';
      assert.equal((await pollQQMusicQrLogin(qr1.qrSessionId)).status, 'network_error');
      qqPollMode = 'expired';
      assert.equal((await pollQQMusicQrLogin(qr1.qrSessionId)).status, 'expired');

      const qr2 = await generateQQMusicQrLogin();
      qqPollMode = 'cancelled';
      assert.equal((await pollQQMusicQrLogin(qr2.qrSessionId)).status, 'cancelled');

      const qr2b = await generateQQMusicQrLogin();
      qqPollMode = 'invalid';
      assert.equal((await pollQQMusicQrLogin(qr2b.qrSessionId)).status, 'invalid');

      const qr3 = await generateQQMusicQrLogin();
      cancelQQMusicQrLogin(qr3.qrSessionId);
      assert.equal((await pollQQMusicQrLogin(qr3.qrSessionId)).status, 'expired');

      const qr4 = await generateQQMusicQrLogin();
      qqPollMode = 'confirmed';
      qqVerifyMode = 'valid';
      const confirmed = await pollQQMusicQrLogin(qr4.qrSessionId);
      assert.equal(confirmed.status, 'confirmed');
      assert.ok(confirmed.cookieString && confirmed.cookieString.length > 0);
      assert.equal(confirmed.profile?.loggedIn, true);

      // 3b. Account verification: network_error preserves pending login; invalid fails honestly
      qqVerifyMode = 'network_error';
      const netErrVer = await verifyQQMusicCookieDetailed('uin=12345678; qm_keyst=abc');
      assert.equal(netErrVer.status, 'network_error');

      qqVerifyMode = 'invalid';
      const invVer = await verifyQQMusicCookieDetailed('uin=12345678; qm_keyst=expired');
      assert.equal(invVer.status, 'invalid');

      const g3Dir = makeSubDir('group3-sources');
      const rm3 = new RoomManager({ dataDir: g3Dir, skipStartupBackgroundTasks: true });
      try {
        // Login QQ, simulate transient network error -> must stay loggedIn with verificationStatus === 'pending'
        qqVerifyMode = 'valid';
        const validVer = await verifyQQMusicCookieDetailed('uin=12345678; qm_keyst=validkey');
        assert.equal(validVer.status, 'verified');
        assert.ok(validVer.profile);
        rm3.setQQMusicSession('LIVE01', 'uin=12345678; qm_keyst=validkey', validVer.profile);
        assert.equal(rm3.getRoomState('LIVE01').accounts.qqmusic.loggedIn, true);
        assert.equal(rm3.getRoomState('LIVE01').accounts.qqmusic.verificationStatus, 'verified');

        qqVerifyMode = 'network_error';
        const afterNetErr = await rm3.verifyRoomAccounts('LIVE01');
        assert.equal(afterNetErr.accounts.qqmusic.loggedIn, true, 'Transient network error must not log out valid account');
        assert.equal(afterNetErr.accounts.qqmusic.verificationStatus, 'pending');

        qqVerifyMode = 'invalid';
        const afterInvalid = await rm3.verifyRoomAccounts('LIVE01');
        assert.equal(afterInvalid.accounts.qqmusic.verificationStatus, 'invalid', 'Real invalid cookie must mark verificationStatus invalid');
        assert.match(afterInvalid.accounts.qqmusic.verificationMessage || '', /过期|无效|失效/);

        // Switching account replaces profile cleanly
        rm3.setQQMusicSession('LIVE01', 'uin=99887766; qm_keyst=newkey', {
          loggedIn: true,
          uid: '99887766',
          nickname: '切换后的新QQ号',
          verificationStatus: 'verified',
        });
        assert.equal(rm3.getRoomState('LIVE01').accounts.qqmusic.nickname, '切换后的新QQ号');
        assert.equal(rm3.getRoomState('LIVE01').accounts.qqmusic.verificationStatus, 'verified');

        // 3c. Multi-source parallel ranking, priority reorder, merge + version separation
        const rankedQQFirst = await searchAndRankTracks('晴天 周杰伦', {}, {
          preferredSource: 'auto',
          enabledLocalSources: ['netease', 'qqmusic', 'bilibili'],
          sourcePriority: ['qqmusic', 'netease', 'bilibili'],
          bilibiliMode: 'aggregate_and_fallback',
          mergeResults: true,
          preferOriginal: true,
        });
        assert.ok(rankedQQFirst.length >= 3);
        // Top merged original track picks QQ first & carries NetEase alternate
        assert.equal(rankedQQFirst[0].source, 'qqmusic');
        assert.equal(rankedQQFirst[0].versionTag, 'original');
        assert.ok(rankedQQFirst[0].mergedSources?.includes('netease'));
        // Cover, Live, Instrumental are kept separate (NOT merged into original!)
        assert.ok(rankedQQFirst.some((r) => r.versionTag === 'cover'));
        assert.ok(rankedQQFirst.some((r) => r.versionTag === 'live'));
        assert.ok(rankedQQFirst.some((r) => r.versionTag === 'instrumental'));

        // Reorder priority to NetEase first
        const rankedNEFirst = await searchAndRankTracks('晴天 周杰伦', {}, {
          preferredSource: 'auto',
          enabledLocalSources: ['netease', 'qqmusic', 'bilibili'],
          sourcePriority: ['netease', 'qqmusic', 'bilibili'],
          bilibiliMode: 'aggregate_and_fallback',
          mergeResults: true,
          preferOriginal: true,
        });
        assert.equal(rankedNEFirst[0].source, 'netease');

        // Explicit source filter
        const onlyQQ = await searchAndRankTracks('晴天', {}, {
          preferredSource: 'qqmusic',
          enabledLocalSources: ['netease', 'qqmusic', 'bilibili'],
          sourcePriority: ['netease', 'qqmusic', 'bilibili'],
          bilibiliMode: 'aggregate_and_fallback',
        });
        assert.ok(onlyQQ.length > 0 && onlyQQ.every((i) => i.source === 'qqmusic'));

        // Direct BV, AV, AU lookup when Bilibili enabled
        const defaultBiliOpts = {
          preferredSource: 'auto' as const,
          enabledLocalSources: ['netease', 'qqmusic', 'bilibili'] as ('netease' | 'qqmusic' | 'bilibili')[],
          sourcePriority: ['netease', 'qqmusic', 'bilibili'] as ('netease' | 'qqmusic' | 'bilibili')[],
          bilibiliMode: 'aggregate_and_fallback' as const,
        };
        const disabledBiliOpts = {
          preferredSource: 'auto' as const,
          enabledLocalSources: ['netease', 'qqmusic'] as ('netease' | 'qqmusic' | 'bilibili')[],
          sourcePriority: ['netease', 'qqmusic', 'bilibili'] as ('netease' | 'qqmusic' | 'bilibili')[],
          bilibiliMode: 'disabled' as const,
        };
        const bvItems = await searchAndRankTracks('BV1xx411c7mD', {}, defaultBiliOpts);
        assert.equal(bvItems[0]?.bvid, 'BV1xx411c7mD');
        const avItems = await searchAndRankTracks('av170001', {}, defaultBiliOpts);
        assert.equal(avItems[0]?.bvid, 'BV1xx411c7mD');
        const auItems = await searchAndRankTracks('au12345', {}, defaultBiliOpts);
        assert.equal(auItems[0]?.source, 'bilibili_audio');

        // Disabled Bilibili blocks BV/AV/AU & Bilibili search
        await assert.rejects(
          searchAndRankTracks('BV1xx411c7mD', {}, disabledBiliOpts),
          /禁用哔哩哔哩/,
        );
        await assert.rejects(
          searchAndRankTracks('au12345', {}, disabledBiliOpts),
          /禁用哔哩哔哩/,
        );
        const disabledBiliSearch = await searchAndRankTracks('晴天', {}, {
          ...disabledBiliOpts,
          preferredSource: 'bilibili',
        });
        assert.equal(disabledBiliSearch.length, 0);

        // Zero Kugou requests: explicit Kugou URL & danmaku rejected with 0 network calls
        await assert.rejects(
          searchAndRankTracks('https://www.kugou.com/song/#hash=ABCDEF', {}, defaultBiliOpts),
          /酷狗.*下架/,
        );
        const kugouDm = await rm3.handleIncomingDanmaku('LIVE01', '观众K', '点歌 酷狗 晴天', 'uid-k', 0);
        assert.equal(kugouDm.handled, true);
        assert.match(kugouDm.resultNote || '', /酷狗.*下架/);

        // 3d. Local failover (NetEase returns 30s VIP trial -> fails over to QQ full track!)
        nePlayable = false;
        qqPlayable = true;
        const primaryNeItem = rankedNEFirst[0];
        const resolvedFailover = await resolveLocalTrackWithPolicy(
          {
            ...primaryNeItem,
            id: 't-failover-1',
            requesterName: '测试员',
            addedAt: Date.now(),
          },
          {},
          {
            preferVideoMode: false,
            enabledLocalSources: ['netease', 'qqmusic', 'bilibili'],
            sourcePriority: ['netease', 'qqmusic', 'bilibili'],
            bilibiliMode: 'disabled',
            policy: {
              enableFailover: true,
              skipWhenAllFailed: true,
              resolveTimeoutSec: 5,
              maxFailoverAttempts: 3,
            },
          },
        );
        assert.ok(resolvedFailover.streamUrl, 'Failover should resolve a playable stream URL');
        assert.equal(resolvedFailover.failoverSource, 'qqmusic');

        // 3e. All local sources fail -> recordFailedTrack + auto-skip ONCE + manual retry
        nePlayable = false;
        qqPlayable = false;
        rm3.updateRules('LIVE01', {
          enabledLocalSources: ['netease', 'qqmusic'],
          bilibiliSourceMode: 'disabled',
          idleAutoPlay: false,
          localPlaybackPolicy: {
            enableFailover: true,
            skipWhenAllFailed: true,
            resolveTimeoutSec: 5,
            maxFailoverAttempts: 2,
          },
        });
        await rm3.enqueueTrack('LIVE01', primaryNeItem, { name: 'U1', bypassRules: true });
        await rm3.enqueueTrack(
          'LIVE01',
          {
            source: 'direct',
            mediaKind: 'audio',
            sourceId: 'local-good-after-skip',
            title: '顺延成功曲',
            artist: '主播',
            coverUrl: '',
            durationSec: 120,
            directUrl: 'https://example.com/good.mp3',
          },
          { name: 'U2', bypassRules: true },
        );
        // Retry failed track from failedTracks list after restoring QQ playability
        assert.ok(rm3.getRoomState('LIVE01').failedTracks.length >= 1);
        const failId = rm3.getRoomState('LIVE01').failedTracks[0].id;
        qqPlayable = true;
        const afterManualRetry = await rm3.retryFailedTrack('LIVE01', failId);
        assert.equal(afterManualRetry.playback.isPlaying, true);
        assert.ok(afterManualRetry.playback.resolvedStreamUrl?.includes('qqmusic'));

        // 3f. Danmaku rules: request, cooldown, guard priority, gift pin, allowVideoRequests=false, idleAutoPlay
        nePlayable = true;
        rm3.updateRules('LIVE01', {
          enabledLocalSources: ['netease', 'qqmusic', 'bilibili'],
          bilibiliSourceMode: 'aggregate_and_fallback',
          userCooldownSec: 60,
          guardPriority: true,
          giftPinThresholdCoin: 10,
          allowVideoRequests: false,
          idleAutoPlay: true,
        });
        const dmReq1 = await rm3.handleIncomingDanmaku('LIVE01', '普通观众', '点歌 晴天', 'u-norm', 0);
        assert.equal(dmReq1.handled, true);
        assert.match(dmReq1.resultNote || '', /已加入/);

        // Cooldown triggers for same normal user
        const dmReqCool = await rm3.handleIncomingDanmaku('LIVE01', '普通观众', '点歌 晴天 (Live)', 'u-norm', 0);
        assert.match(dmReqCool.resultNote || '', /冷却/);

        // allowVideoRequests: false rejects audience BV video request
        const dmBvReject = await rm3.handleIncomingDanmaku('LIVE01', '视频观众', '点歌 BV1xx411c7mD', 'u-vid', 0);
        assert.match(dmBvReject.resultNote || '', /关闭.*B站视频/);

        // Guard bypasses cooldown and gets pinned
        const dmGuard = await rm3.handleIncomingDanmaku('LIVE01', '舰长大人', '点歌 晴天 (Live)', 'u-guard', 3);
        assert.match(dmGuard.resultNote || '', /置顶/);

        // Gift >= threshold pins normal user's queued song
        rm3.handleIncomingGift('LIVE01', '普通观众', 'u-norm', '小花花', 1, 15);
        const normTrack = rm3.getRoomState('LIVE01').queue.find((t) => t.requesterUid === 'u-norm');
        assert.equal(normTrack?.pinned, true);

        // Idle playlist auto-plays when queue empties
        rm3.addIdleTrack('LIVE01', {
          source: 'direct',
          mediaKind: 'audio',
          sourceId: 'idle-bgm-1',
          title: '空闲电台曲',
          artist: 'BGM',
          coverUrl: '',
          durationSec: 180,
          directUrl: 'https://example.com/idle.mp3',
        });
        // Clear queue and advance to trigger idle playlist
        rm3.mutateQueue('LIVE01', 'clear');
        await rm3.playNext('LIVE01');
        assert.equal(rm3.getRoomState('LIVE01').playback.currentTrack?.isIdleTrack, true);

        assert.equal(kugouRequests, 0, 'Kugou must trigger ZERO network requests');
      } finally {
        rm3.dispose();
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    passed.push('[Group 3] QQ 扫码状态机、账号复核、多源优先级与版本去重、禁 B 站、本地换源跳过重试、零酷狗请求及弹幕规则全部通过');
  }

  // =========================================================================
  // GROUP 4: Folia Strategy A+B, Strict Single-Output, Auto-Detect & OBS Sync
  // =========================================================================
  {
    const mockFolia = new MiniMockFoliaServer();
    await mockFolia.start();
    const g4Dir = makeSubDir('group4-folia');
    const bundle4 = createSyncBeatApp({ dataDir: g4Dir, skipStartupBackgroundTasks: true });
    const server4 = http.createServer(bundle4.app);
    bundle4.attachWebSocket(server4);
    await new Promise<void>((r) => server4.listen(0, '127.0.0.1', () => r()));
    const port4 = (server4.address() as AddressInfo).port;
    const base4 = `http://127.0.0.1:${port4}`;
    const wsBase4 = `ws://127.0.0.1:${port4}`;

    const connFilePath = path.join(g4Dir, 'mock-folia-connection.json');
    const badConnFilePath = path.join(g4Dir, 'bad-folia-connection.json');
    const prevEnvPath = process.env.VESPERTIDE_FOLIA_CONNECTION_FILE;

    try {
      const rm4 = bundle4.roomManager;
      rm4.getOrCreateRoom('STAGE1');
      rm4.updateRules('STAGE1', { idleAutoPlay: false });

      // 4a. Auto-detect connection.json (non-loopback rejected; valid loopback connects & never leaks token)
      fs.writeFileSync(badConnFilePath, JSON.stringify({ baseUrl: 'http://192.168.1.99:32107', token: 'abc' }));
      const badDetect = await detectLocalFoliaConnection(badConnFilePath);
      assert.equal(badDetect.ok, false);

      const mockPort = (mockFolia.server.address() as AddressInfo).port;
      fs.writeFileSync(connFilePath, JSON.stringify({ host: '127.0.0.1', port: mockPort, token: mockFolia.expectedToken }));
      process.env.VESPERTIDE_FOLIA_CONNECTION_FILE = connFilePath;

      const autoDetectRes = await fetch(`${base4}/api/rooms/STAGE1/folia/autodetect`, { method: 'POST' });
      assert.equal(autoDetectRes.status, 200);
      const autoDetectText = await autoDetectRes.text();
      assert.ok(!autoDetectText.includes(mockFolia.expectedToken), 'Auto-detect API must never expose plaintext Folia token');
      const autoDetectData = JSON.parse(autoDetectText) as { ok: boolean; connected: boolean; hasToken: boolean };
      assert.equal(autoDetectData.ok, true);
      assert.equal(autoDetectData.connected, true);
      assert.equal(autoDetectData.hasToken, true);

      // Connect OBS WS to confirm OBS receives updates during Folia takeover
      const obsWs4 = new WsClient(`${wsBase4}/ws?room=STAGE1&role=overlay&label=OBS4`);
      const obsMsgs4: Array<{ type: string; payload: any }> = [];
      obsWs4.on('message', (d) => obsMsgs4.push(JSON.parse(d.toString('utf8'))));
      await new Promise<void>((r) => obsWs4.once('open', () => r()));
      await waitFor(() => rm4.getRoomState('STAGE1').obsOverlayCount === 1);

      // Start local direct track first, then switch to Folia takeover -> verify local stream is cleared!
      await rm4.enqueueTrack(
        'STAGE1',
        {
          source: 'direct',
          mediaKind: 'audio',
          sourceId: 'local-before-takeover',
          title: '本地直链曲',
          artist: '测试',
          coverUrl: '',
          durationSec: 120,
          directUrl: 'https://example.com/local.mp3',
        },
        { name: '主播', bypassRules: true },
      );
      assert.equal(rm4.getRoomState('STAGE1').playback.playbackEngine, 'local');
      assert.equal(rm4.getRoomState('STAGE1').playback.resolvedStreamUrl, 'https://example.com/local.mp3');

      // Enable strict single-output Folia takeover
      await rm4.configureFoliaBridge('STAGE1', { enabled: true, takeoverMode: true });
      const afterTakeover = rm4.getRoomState('STAGE1');
      assert.equal(afterTakeover.playback.playbackEngine, 'folia');
      assert.equal(afterTakeover.playback.resolvedStreamUrl, undefined, 'Local audio stream MUST be cleared on takeover');

      // 4b. 3-track queue: #1 NetEase matchable -> #2 unmatchable -> #3 NetEase matchable
      // Verify #1 plays via Folia with resolvedStreamUrl === undefined; skipping to #2 records failure & auto-skips ONCE to #3
      const t1: SearchResultItem = {
        source: 'netease',
        mediaKind: 'audio',
        sourceId: '1001',
        title: '晴天',
        artist: '周杰伦',
        coverUrl: '',
        durationSec: 269,
      };
      const t2Unmatchable: SearchResultItem = {
        source: 'netease',
        mediaKind: 'audio',
        sourceId: '999999',
        title: '完全不存在的神秘曲目XYZ',
        artist: '不存在歌手',
        coverUrl: '',
        durationSec: 200,
      };
      const t3: SearchResultItem = {
        source: 'netease',
        mediaKind: 'audio',
        sourceId: '1003',
        title: '稻香',
        artist: '周杰伦',
        coverUrl: '',
        durationSec: 223,
      };

      await rm4.enqueueTrack('STAGE1', t1, { name: 'A1', bypassRules: true });
      await rm4.enqueueTrack('STAGE1', t2Unmatchable, { name: 'A2', bypassRules: true });
      await rm4.enqueueTrack('STAGE1', t3, { name: 'A3', bypassRules: true });

      await rm4.playNext('STAGE1'); // plays t1
      const s1 = rm4.getRoomState('STAGE1');
      assert.equal(s1.playback.currentTrack?.title, '晴天');
      assert.equal(s1.playback.playbackEngine, 'folia');
      assert.equal(s1.playback.externalPlaybackStarted, true);
      assert.equal(s1.playback.resolvedStreamUrl, undefined);

      // Verify OBS received Folia-playing track cleanly without leaking token
      await waitFor(() =>
        obsMsgs4.some((m) => m.type === 'room:state' && m.payload?.playback?.currentTrack?.title === '晴天'),
      );
      assert.ok(!JSON.stringify(obsMsgs4).includes(mockFolia.expectedToken));

      // Advance past t1 -> t2 fails to match -> records failure -> skips ONCE -> plays t3!
      await rm4.playNext('STAGE1');
      const s3 = rm4.getRoomState('STAGE1');
      assert.equal(s3.playback.currentTrack?.title, '稻香');
      assert.equal(s3.playback.playbackEngine, 'folia');
      assert.equal(s3.playback.resolvedStreamUrl, undefined, 'Must NEVER fall back to local on Folia track failure');
      assert.ok(s3.failedTracks.some((f) => f.title === '完全不存在的神秘曲目XYZ' && f.engine === 'folia'));

      // Manual retry after adding #2 to mock Folia catalog succeeds
      mockFolia.catalog.push({
        songId: 999999,
        title: '完全不存在的神秘曲目XYZ',
        artists: ['不存在歌手'],
        album: '新专辑',
        durationMs: 200000,
        coverUrl: '',
        provider: 'netease',
        songRef: 'netease:999999',
      });
      const foliaFailRec = rm4.getRoomState('STAGE1').failedTracks.find((f) => f.title === '完全不存在的神秘曲目XYZ')!;
      const afterFoliaRetry = await rm4.retryFailedTrack('STAGE1', foliaFailRec.id);
      assert.equal(afterFoliaRetry.playback.currentTrack?.title, '完全不存在的神秘曲目XYZ');
      assert.equal(afterFoliaRetry.playback.externalPlaybackStarted, true);

      // 4c. All-unmatchable queue stops cleanly (no infinite loop, no local fallback)
      await rm4.enqueueTrack(
        'STAGE1',
        { source: 'netease', mediaKind: 'audio', sourceId: '888881', title: '未知曲A', artist: '无', coverUrl: '', durationSec: 180 },
        { name: 'X1', bypassRules: true },
      );
      await rm4.enqueueTrack(
        'STAGE1',
        { source: 'netease', mediaKind: 'audio', sourceId: '888882', title: '未知曲B', artist: '无', coverUrl: '', durationSec: 180 },
        { name: 'X2', bypassRules: true },
      );
      await rm4.playNext('STAGE1');
      const allFailState = rm4.getRoomState('STAGE1');
      assert.equal(allFailState.playback.isPlaying, false);
      assert.equal(allFailState.playback.resolvedStreamUrl, undefined);
      assert.equal(allFailState.queue.length, 0);

      // 4d. Global outage (401) preserves currentTrack AND entire queue
      await rm4.enqueueTrack('STAGE1', t1, { name: 'G1', bypassRules: true });
      await rm4.enqueueTrack('STAGE1', t3, { name: 'G2', bypassRules: true });
      mockFolia.force401 = true;
      await rm4.playNext('STAGE1');
      const outageState = rm4.getRoomState('STAGE1');
      assert.equal(outageState.foliaBridge.connectionState, 'auth_failed');
      assert.equal(outageState.playback.currentTrack?.title, '晴天');
      assert.equal(outageState.queue.length, 1);
      assert.equal(outageState.queue[0].title, '稻香');
      assert.equal(outageState.playback.resolvedStreamUrl, undefined);

      // 4e. Switch Folia takeover OFF -> sends pause to Folia and returns cleanly to local engine
      mockFolia.force401 = false;
      mockFolia.requests = [];
      await rm4.configureFoliaBridge('STAGE1', { enabled: true, takeoverMode: false });
      assert.equal(rm4.getRoomState('STAGE1').playback.playbackEngine, 'local');

      obsWs4.close();
      await new Promise((r) => setTimeout(r, 60));

      passed.push('[Group 4] Folia 方案 A+B 严格单路出声、自动检测脱敏、单曲跳过与重试、全队失败止损、全局故障保队列及 OBS 状态联动全部通过');
    } finally {
      if (prevEnvPath === undefined) delete process.env.VESPERTIDE_FOLIA_CONNECTION_FILE;
      else process.env.VESPERTIDE_FOLIA_CONNECTION_FILE = prevEnvPath;
      bundle4.roomManager.dispose();
      await new Promise<void>((r) => server4.close(() => r()));
      await mockFolia.stop();
    }
  }

  console.log('\n=== Vespertide Desktop Regression Suite Results ===');
  for (const line of passed) {
    console.log(`PASS: ${line}`);
  }
  console.log(`Total Groups Passed: ${passed.length}/4\n`);
}

runRegressionTests()
  .catch((err) => {
    console.error('DESKTOP REGRESSION TEST FAILED:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
