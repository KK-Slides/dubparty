import express from 'express';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { Server } from 'socket.io';
import { config } from './config.js';
import { createStorage } from './storage/index.js';
import { createRoomManager } from './rooms.js';
import { createApi } from './api.js';
import { attachSockets } from './sockets.js';

const storage = await createStorage(config);

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

const useHttps = config.https.key && config.https.cert;
const server = useHttps
  ? https.createServer({ key: fs.readFileSync(config.https.key), cert: fs.readFileSync(config.https.cert) }, app)
  : http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6, pingInterval: 10000, pingTimeout: 15000 });

const rooms = createRoomManager({ storage, config, onExpire: (code) => io.in(code).in(`${code}:host`).disconnectSockets(true) });
await rooms.init();
const { emitState } = attachSockets(io, { rooms });

app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'microphone=(self), camera=()',
  });
  next();
});

app.get('/healthz', (_req, res) => res.json({ ok: true, storage: storage.kind }));

app.use('/api', createApi({ rooms, storage, config, emitState }));

// ffmpeg.wasm is served from node_modules so the mix works without any CDN (single-threaded core: no COOP/COEP headers needed).
const nm = path.join(config.root, 'node_modules');
app.use('/vendor/ffmpeg', express.static(path.join(nm, '@ffmpeg/ffmpeg/dist/umd'), { maxAge: '7d' }));
app.use('/vendor/ffmpeg-core', express.static(path.join(nm, '@ffmpeg/core/dist/umd'), { maxAge: '7d' }));

app.use('/shared', express.static(path.join(config.root, 'shared')));
app.use(express.static(path.join(config.root, 'public'), { extensions: ['html'] }));
for (const page of ['host', 'play', 'watch']) {
  app.get(`/${page}`, (_req, res) => res.sendFile(path.join(config.root, 'public', `${page}.html`)));
}

setInterval(() => rooms.sweep().catch((e) => console.error('sweep failed', e)), 30 * 60 * 1000).unref();

server.listen(config.port, () => {
  const base = config.publicUrl || `${useHttps ? 'https' : 'http'}://localhost:${config.port}`;
  console.log(`\n  DubParty is running (storage: ${storage.kind}, rooms kept ${config.roomTtlHours}h after last activity)`);
  console.log(`  Host a room:  ${base}/host`);
  if (!useHttps && !config.publicUrl) console.log('  Note: phones need HTTPS to use the microphone. Set PUBLIC_URL to an https tunnel/host, or HTTPS_KEY/HTTPS_CERT.\n');
});

async function shutdown() {
  console.log('Saving rooms...');
  await rooms.flush().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
