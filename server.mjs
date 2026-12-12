import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_ITEMS, ITEM_ID_PATTERN } from './catalog.mjs';
import { importBodyLimit, importCounts, LobbyImportError, lobbyStoreData, sharedStoreData, writeNewLobbyStore } from './import-lobby.mjs';

export { DEFAULT_ITEMS };

const directory = path.dirname(fileURLToPath(import.meta.url));
const arts = ['fries', 'candy', 'chips', 'cookie', 'drink'];
const colors = ['red', 'green', 'blue', 'purple', 'orange', 'pink'];
const statuses = ['Pending', 'Paid', 'Done', 'Cancelled'];
const operationPattern = /^[a-z0-9-]{16,64}$/i;
const receiptPattern = /^\/api\/order\/([a-f0-9-]{36})$/;
const cashtagPattern = /^\$[a-z0-9_]{1,30}$/i;
const maxBodyBytes = 16 * 1024;
const maxItems = 30;
const maxQuantity = 20;
const maxStock = 9999;

const assets = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/learn123.svg', { file: 'learn123.svg', type: 'image/svg+xml' }],
]);
const websitePolicy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'font-src data:',
  'img-src https://cash.app', "connect-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function makeInitialState() {
  return {
    items: structuredClone(DEFAULT_ITEMS),
    orders: [],
    requests: [],
    deletedOrders: [],
  };
}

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

function createRateLimit(limit, windowMs) {
  const peers = new Map();
  let pruneAt = 0;
  return {
    check(peer) {
      const now = Date.now();
      if (now >= pruneAt) {
        for (const [address, entry] of peers) {
          if (now >= entry.expires) peers.delete(address);
        }
        pruneAt = now + 60_000;
      }
      const entry = peers.get(peer);
      if (entry && now < entry.expires && entry.count >= limit) {
        return Math.ceil((entry.expires - now) / 1000);
      }
      return 0;
    },
    hit(peer) {
      const now = Date.now();
      const entry = peers.get(peer);
      if (entry && now < entry.expires) {
        entry.count++;
      } else {
        if (peers.size >= 4096) peers.delete(peers.keys().next().value);
        peers.set(peer, { count: 1, expires: now + windowMs });
      }
    },
  };
}

function ensureQuota(response, limiter, peer) {
  const retry = limiter.check(peer);
  if (retry) {
    response.setHeader('Retry-After', retry);
    throw new HttpError(429, 'Too many attempts. Please wait and try again.');
  }
}

function parseCashtags(value) {
  const values = Array.isArray(value) ? value : value.split(/[\s,]+/).filter(Boolean);
  if (values.length > 10 || values.some(tag => typeof tag !== 'string' || !cashtagPattern.test(tag))) {
    throw new Error('SNACKS_CASHTAGS must contain up to 10 valid Cash App cashtags.');
  }
  return [...new Map(values.map(tag => [tag.toLowerCase(), tag])).values()];
}

function adminCredential(key) {
  if (!key) return null;
  if (!/^[!-~]{32,256}$/.test(key)) {
    throw new Error('Use a random SNACKS_ADMIN_KEY between 32 and 256 printable characters, with no spaces.');
  }
  return digest(`Bearer ${key}`);
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function checkedText(value, maxLength, label, optional = false) {
  if (optional && value === undefined) return '';
  const valueIsText = typeof value === 'string';
  const trimmed = valueIsText ? value.trim() : '';
  if (!valueIsText || (!trimmed && !optional) || trimmed.length > maxLength) {
    throw new HttpError(400, `${label} must be ${optional ? 'up to' : 'between 1 and'} ${maxLength} characters.`);
  }
  return trimmed;
}

function documentObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJson(request, maxBytes = maxBodyBytes) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Send JSON using Content-Type: application/json.');
  }
  if (Number(request.headers['content-length']) > maxBytes) {
    throw new HttpError(413, 'This submission is too large.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new HttpError(413, 'This submission is too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (documentObject(body)) return body;
  } catch {
    // Invalid JSON receives the same response as a non-object JSON value.
  }
  throw new HttpError(400, 'Send a valid JSON object.');
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function operationId(value) {
  if (typeof value !== 'string' || !operationPattern.test(value)) {
    throw new HttpError(400, 'Refresh the page and try again.');
  }
  return value.toLowerCase();
}

function orderQuantities(items) {
  if (!documentObject(items)) throw new HttpError(400, 'Choose at least one snack.');
  const entries = Object.entries(items);
  if (entries.length > maxItems) throw new HttpError(400, 'There are too many items in this order.');
  const purchased = entries.filter(([id, quantity]) => {
    if (!ITEM_ID_PATTERN.test(id) || !Number.isInteger(quantity) || quantity < 0 || quantity > maxQuantity) {
      throw new HttpError(400, `Choose between 0 and ${maxQuantity} of each snack.`);
    }
    return quantity > 0;
  });
  if (!purchased.length) throw new HttpError(400, 'Choose at least one snack.');
  purchased.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(purchased);
}

function recordOrder(data, body, cashtags) {
  const operation = operationId(body.operation);
  if (data.deletedOrders.some(entry => entry.operation === operation)) {
    throw new HttpError(409, 'This order was deleted. Start a new order to try again.');
  }
  const name = checkedText(body.name, 60, 'Your name');
  const payer = checkedText(body.payer, 40, 'Your Cash App name');
  const tag = typeof body.payTo === 'string' ? body.payTo.toLowerCase() : '';
  const items = orderQuantities(body.items);
  const existing = data.orders.find(order => order.operation === operation);
  if (existing) {
    if (existing.name !== name || existing.payer !== payer || existing.payTo.toLowerCase() !== tag ||
        JSON.stringify(existing.items) !== JSON.stringify(items)) {
      throw new HttpError(409, 'This order identifier was already used for a different order.');
    }
    return { order: existing, saved: false };
  }
  if (!cashtags.length) throw new HttpError(503, 'Checkout is closed right now.');
  const payTo = cashtags.find(entry => entry.toLowerCase() === tag);
  if (!payTo) throw new HttpError(400, 'Choose an available Cash App recipient.');
  const lines = Object.entries(items).map(([id, quantity]) => {
    const item = data.items.find(entry => entry.id === id);
    if (!item) throw new HttpError(409, 'One of these snacks is no longer available.');
    if (quantity > item.stock) throw new HttpError(409, `Only ${item.stock} of ${item.name} left.`);
    return { id, name: item.name, price: item.price, quantity };
  });
  const totalCents = lines.reduce((cents, line) => cents + Math.round(line.price * 100) * line.quantity, 0);
  if (body.expectedTotalCents !== undefined) {
    if (!Number.isSafeInteger(body.expectedTotalCents) || body.expectedTotalCents <= 0) {
      throw new HttpError(400, 'Enter a valid order total.');
    }
    if (body.expectedTotalCents !== totalCents) {
      throw new HttpError(409, 'The order total changed. Refresh the menu and contact the snack stand if you already paid.');
    }
  }
  const total = totalCents / 100;
  const order = { id: randomUUID(), operation, name, payer, payTo, items, lines, total, status: 'Pending', createdAt: new Date().toISOString() };
  data.orders.push(order);
  return { order, saved: true };
}

function publicOrder({ id, status, lines, total, createdAt, priceEstimated }) {
  return { id, status, lines, total, createdAt, ...(priceEstimated && { priceEstimated }) };
}

function recordRequest(data, body) {
  const operation = operationId(body.operation);
  const title = checkedText(body.title, 120, 'Snack name');
  const details = checkedText(body.details, 2000, 'Details', true);
  const existing = data.requests.find(entry => entry.operation === operation);
  if (existing) {
    if (existing.title !== title || existing.details !== details) {
      throw new HttpError(409, 'This request identifier was already used for a different request.');
    }
    return false;
  }
  data.requests.push({ id: randomUUID(), operation, title, details, status: 'Open', createdAt: new Date().toISOString() });
  return true;
}

function uniqueItemId(name, seen) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'snack';
  let id = base.slice(0, 40);
  for (let number = 2; seen.has(id); number++) {
    const suffix = `-${number}`;
    id = base.slice(0, 40 - suffix.length) + suffix;
  }
  return id;
}

function checkedMenu(items) {
  if (!Array.isArray(items) || items.length > maxItems) {
    throw new HttpError(400, `The menu can have up to ${maxItems} snacks.`);
  }
  const seen = new Set();
  for (const item of items) {
    if (!documentObject(item)) throw new HttpError(400, 'Each menu item must be an object.');
    if (item.id === undefined) continue;
    if (typeof item.id !== 'string' || !ITEM_ID_PATTERN.test(item.id) || seen.has(item.id)) {
      throw new HttpError(400, 'Each snack needs a unique item ID.');
    }
    seen.add(item.id);
  }
  return items.map(item => {
    const name = checkedText(item.name, 40, 'Snack name');
    const price = typeof item.price === 'number' ? Math.round(item.price * 100) / 100 : 0;
    if (!(price >= 0.01 && price <= 100) ||
        !Number.isInteger(item.stock) || item.stock < 0 || item.stock > maxStock) {
      throw new HttpError(400, `Each snack needs a price from $0.01 to $100 and whole-number stock from 0 to ${maxStock}.`);
    }
    const id = item.id ?? uniqueItemId(name, seen);
    seen.add(id);
    return { id, name, price, stock: item.stock, art: arts.includes(item.art) ? item.art : 'chips',
      color: colors.includes(item.color) ? item.color : 'blue', blurb: checkedText(item.blurb, 80, 'Tagline', true) };
  });
}

function confirmed(status) {
  return status === 'Paid' || status === 'Done';
}

function changeStatus(data, order, status) {
  if (!statuses.includes(status)) throw new HttpError(400, 'Choose a valid order status.');
  const stockDirection = Number(confirmed(order.status)) - Number(confirmed(status));
  if (stockDirection) {
    for (const line of order.lines) {
      const item = data.items.find(entry => entry.id === line.id);
      if (!item) {
        if (stockDirection === 1) continue;
        throw new HttpError(409, `${line.name} was removed from the menu.`);
      }
      const nextStock = item.stock + stockDirection * line.quantity;
      if (nextStock < 0) throw new HttpError(409, `Only ${item.stock} of ${item.name} left.`);
      if (stockDirection === 1 && nextStock > maxStock) throw new HttpError(409, `Returning this order would put ${item.name} over the stock limit.`);
      item.stock = nextStock;
    }
  }
  order.status = status;
}

function updateAdmin(data, body) {
  if (body.action === 'items') {
    if (body.menuVersion !== undefined && body.menuVersion !== menuVersion(data.items)) {
      throw new HttpError(409, 'Menu or stock changed. Reload the menu before saving again.');
    }
    data.items = checkedMenu(body.items);
    return;
  }
  if (body.action === 'resolve-request') {
    const request = data.requests.find(entry => entry.id === body.id);
    if (!request) throw new HttpError(404, 'That request could not be found.');
    request.status = 'Resolved';
    return;
  }
  if (body.action !== 'status' && body.action !== 'delete') throw new HttpError(400, 'Unknown admin action.');
  const index = data.orders.findIndex(entry => entry.id === body.id);
  if (index < 0) {
    if (body.action === 'delete' && data.deletedOrders.some(entry => entry.id === body.id)) return;
    throw new HttpError(404, 'That order could not be found.');
  }
  const order = data.orders[index];
  if (body.action === 'status') {
    changeStatus(data, order, body.status);
  } else {
    data.deletedOrders.push({ id: order.id, operation: order.operation });
    data.orders.splice(index, 1);
  }
}

function menuVersion(items) {
  return digest(JSON.stringify(items)).toString('hex');
}

export function createSnacksServer({
  dataFile = process.env.SNACKS_DATA_FILE || path.join(directory, 'data', 'stand.json'),
  adminKey = process.env.SNACKS_ADMIN_KEY ?? '',
  cashtags = process.env.SNACKS_CASHTAGS ?? '',
  publicDir = path.join(directory, 'public'),
} = {}) {
  const recipients = parseCashtags(cashtags);
  const adminDigest = adminCredential(adminKey);
  const store = createStore(dataFile);
  const adminQuota = createRateLimit(8, 5 * 60_000);
  const submissionQuota = createRateLimit(40, 60_000);
  const menuView = ({ items }) => ({ items, cashtags: recipients, ordersEnabled: recipients.length > 0 });
  const adminView = data => ({
    ...menuView(data),
    menuVersion: menuVersion(data.items),
    orders: data.orders.map(({ operation, ...order }) => order),
    requests: data.requests.map(({ operation, ...request }) => request),
  });

  return createServer({ headersTimeout: 15_000, requestTimeout: 20_000, maxHeaderSize: 8192 }, async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const route = (request.url ?? '').split('?', 1)[0];
      const method = request.method;
      const peer = request.socket.remoteAddress ?? 'unknown';
      if (route === '/healthz' && method === 'GET') {
        store.read();
        return json(response, 200, { ok: true });
      }
      const asset = assets.get(route);
      if (asset && (method === 'GET' || method === 'HEAD')) {
        if (asset.file === 'index.html') response.setHeader('Content-Security-Policy', websitePolicy);
        let content;
        try {
          content = await fs.promises.readFile(path.join(publicDir, asset.file));
        } catch (error) {
          if (error.code === 'ENOENT') throw new HttpError(404, 'This page is unavailable.');
          throw error;
        }
        response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
        return response.end(method === 'HEAD' ? undefined : content);
      }
      if (route === '/api/menu' && method === 'GET') return json(response, 200, menuView(store.read()));
      const receipt = receiptPattern.exec(route);
      if (receipt && method === 'GET') {
        const order = store.read().orders.find(entry => entry.id === receipt[1]);
        if (!order) throw new HttpError(404, 'That order could not be found.');
        return json(response, 200, { order: publicOrder(order) });
      }
      if ((route === '/api/order' || route === '/api/request') && method === 'POST') {
        ensureQuota(response, submissionQuota, peer);
        submissionQuota.hit(peer);
        const body = await readJson(request);
        const data = store.read();
        if (route === '/api/request') {
          if (recordRequest(data, body)) store.save(data);
          return json(response, 200, { ok: true });
        }
        const result = recordOrder(data, body, recipients);
        if (result.saved) store.save(data);
        return json(response, 200, { ...menuView(data), order: publicOrder(result.order) });
      }
      if (route === '/api/admin' && (method === 'GET' || method === 'POST')) {
        if (!adminDigest) throw new HttpError(503, 'Admin access is unavailable.');
        ensureQuota(response, adminQuota, peer);
        const provided = digest(request.headers.authorization ?? '');
        if (!timingSafeEqual(adminDigest, provided)) {
          adminQuota.hit(peer);
          throw new HttpError(401, 'Enter the Snacks admin key.');
        }
        const importSource = request.headers['x-snacks-import'];
        const importUpload = importSource === 'lobby' || importSource === 'shared';
        const body = method === 'POST' ? await readJson(request, importUpload ? importBodyLimit : maxBodyBytes) : null;
        if (importUpload && body?.action !== `import-${importSource}`) {
          throw new HttpError(400, 'This upload must contain a Snacks import.');
        }
        if (body?.action === 'import-lobby' || body?.action === 'import-shared') {
          const snapshot = body.action === 'import-lobby' ? lobbyStoreData(body.snapshot) : sharedStoreData(body.snapshot);
          try {
            store.importSnapshot(snapshot);
          } catch (error) {
            if (error.code === 'EEXIST') throw new HttpError(409, 'The snack stand already has stored data.');
            throw error;
          }
          return json(response, 200, { ok: true, imported: importCounts(snapshot) });
        }
        const data = store.read();
        if (body) {
          updateAdmin(data, body);
          store.save(data);
        }
        return json(response, 200, adminView(data));
      }
      throw new HttpError(404, 'This page could not be found.');
    } catch (error) {
      if (!request.complete) response.setHeader('Connection', 'close');
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      if (error instanceof LobbyImportError) return json(response, 400, { error: error.message });
      console.error('Snacks server error:', error.message);
      return json(response, 503, { error: 'The snack stand is unavailable. Please try again.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.SNACKS_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  createSnacksServer().listen(port, host, () => console.log(`Snacks listening on ${host}:${port}`));
}
