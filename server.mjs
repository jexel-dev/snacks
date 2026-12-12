import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSnacksApi, makeInitialState, websitePolicy } from './api.mjs';
import { writeNewLobbyStore } from './import-lobby.mjs';

export { DEFAULT_ITEMS } from './catalog.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/learn123.svg', { file: 'learn123.svg', type: 'image/svg+xml' }],
]);

function createStore(dataFile) {
  const file = path.resolve(dataFile);
  return {
    read() {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!['items', 'orders', 'requests', 'deletedOrders'].every(key => Array.isArray(data[key]))) {
          throw new Error('Invalid Snacks data');
        }
        return data;
      } catch (error) {
        if (error.code === 'ENOENT') return makeInitialState();
        throw error;
      }
    },
    save(data) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, file);
      } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
    },
    importSnapshot(data) {
      writeNewLobbyStore(file, data);
    },
  };
}

function requestBody(request) {
  const iterator = request.iterator({ destroyOnReturn: false });
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await iterator.return();
    },
  });
}

function writeJson(response, status, error) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify({ error }));
}

export function createSnacksServer({
  dataFile = process.env.SNACKS_DATA_FILE || path.join(directory, 'data', 'stand.json'),
  adminKey = process.env.SNACKS_ADMIN_KEY ?? '',
  cashtags = process.env.SNACKS_CASHTAGS ?? '',
  paused = process.env.SNACKS_PAUSE_WRITES === '1',
  publicDir = path.join(directory, 'public'),
} = {}) {
  const api = createSnacksApi({ store: createStore(dataFile), adminKey, cashtags, paused });
  return createServer({ headersTimeout: 15_000, requestTimeout: 20_000, maxHeaderSize: 8192 }, async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const route = (request.url ?? '').split('?', 1)[0];
    const method = request.method;
    try {
      const asset = assets.get(route);
      if (asset && (method === 'GET' || method === 'HEAD')) {
        if (asset.file === 'index.html') response.setHeader('Content-Security-Policy', websitePolicy);
        let content;
        try {
          content = await fs.promises.readFile(path.join(publicDir, asset.file));
        } catch (error) {
          if (error.code === 'ENOENT') return writeJson(response, 404, 'This page is unavailable.');
          throw error;
        }
        response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
        return response.end(method === 'HEAD' ? undefined : content);
      }
      if (!route.startsWith('/') || (method !== 'GET' && method !== 'POST')) {
        return writeJson(response, 404, 'This page could not be found.');
      }
      const body = method === 'POST' ? requestBody(request) : undefined;
      const incoming = new Request(`http://snacks.local${request.url}`, {
        method, headers: request.headers, body, duplex: 'half',
      });
      const result = await api(incoming, { peer: request.socket.remoteAddress });
      const content = Buffer.from(await result.arrayBuffer());
      if (!request.complete) {
        response.setHeader('Connection', 'close');
        if (body && !body.locked) void body.cancel().catch(() => {});
      }
      response.writeHead(result.status, Object.fromEntries(result.headers));
      return response.end(content);
    } catch (error) {
      if (!request.complete) response.setHeader('Connection', 'close');
      console.error('Snacks server error:', error.message);
      return writeJson(response, 503, 'The snack stand is unavailable. Please try again.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.SNACKS_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  createSnacksServer().listen(port, host, () => console.log(`Snacks listening on ${host}:${port}`));
}
