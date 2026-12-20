import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createSyncBeatApp, printServerUrls } from './createApp.ts';

function resolveDistDir(): string {
  if (process.env.SYNCBEAT_DIST_DIR) {
    return path.resolve(process.env.SYNCBEAT_DIST_DIR);
  }
  // When bundled as dist-server/server.cjs, __dirname points to <pkg>/dist-server
  const fromBundle =
    typeof __dirname !== 'undefined' ? path.resolve(__dirname, '..', 'dist') : '';
  if (fromBundle) {
    return fromBundle;
  }
  return path.resolve(process.cwd(), 'dist');
}

export async function startStandaloneServer(preferredPort?: number): Promise<{
  server: http.Server;
  port: number;
  roomManager: ReturnType<typeof createSyncBeatApp>['roomManager'];
}> {
  const startPort = preferredPort || Number(process.env.PORT || 3000);
  const { app, roomManager, attachWebSocket } = createSyncBeatApp();

  const distDir = resolveDistDir();
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });

  const server = http.createServer(app);
  attachWebSocket(server);

  const bindHost = (process.env.SYNCBEAT_HOST || '127.0.0.1').trim() || '127.0.0.1';

  const tryListen = (port: number, attemptsLeft: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
          resolve(tryListen(port + 1, attemptsLeft - 1));
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, bindHost);
    });

  const boundPort = await tryListen(startPort, 20);
  printServerUrls(boundPort, bindHost);
  return { server, port: boundPort, roomManager };
}

// Run directly when invoked via `node dist-server/server.cjs`
if (typeof require !== 'undefined' && require.main === module) {
  startStandaloneServer()
    .then(({ roomManager, server }) => {
      const shutdown = () => {
        roomManager.dispose();
        server.close(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('启动音律直播台失败:', err);
      process.exit(1);
    });
}
