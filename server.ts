import http from 'node:http';
import path from 'node:path';
import 'dotenv/config';
import express from 'express';
import { createSyncBeatApp, printServerUrls } from './server/createApp.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');

async function bootstrap() {
  const { app, roomManager, attachWebSocket } = createSyncBeatApp();
  const server = http.createServer(app);
  attachWebSocket(server);

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    printServerUrls(PORT);
  });

  const shutdown = () => {
    roomManager.dispose();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start SyncBeat Live server:', err);
  process.exit(1);
});
