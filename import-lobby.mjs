import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_ITEMS, ITEM_ID_PATTERN } from './catalog.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const orderStatuses = ['Pending', 'Paid', 'Done', 'Cancelled'];
const requestStatuses = ['Open', 'Resolved', 'Ignored'];
const arts = ['fries', 'candy', 'chips', 'cookie', 'drink'];
const colors = ['red', 'green', 'blue', 'purple', 'orange', 'pink'];
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const operationPattern = /^[a-z0-9-]{16,64}$/i;
const maxItems = 30;
const maxRecords = 5000;
export const importBodyLimit = 1024 * 1024;

export class LobbyImportError extends Error {}

function invariant(condition, message) {
  if (!condition) throw new LobbyImportError(message);
}

function object(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkedArray(value, limit, message) {
  invariant(Array.isArray(value) && value.length <= limit, message);
  return value;
}

function text(value, limit, label, allowBlank = false) {
  invariant(typeof value === 'string' && value.length <= limit && (allowBlank || value.trim()), label);
  return value;
}

function identifier(id, pattern, seen, label) {
  invariant(typeof id === 'string' && pattern.test(id) && !seen.has(id), label);
  seen.add(id);
  return id;
}

function operation(value, seen) {
  if (typeof value !== 'string' || !operationPattern.test(value)) return undefined;
  const id = value.toLowerCase();
  if (seen.has(id)) return undefined;
  seen.add(id);
  return id;
}

function timestamp(value, label) {
  invariant(typeof value === 'string' && value.length <= 35 && Number.isFinite(Date.parse(value)), label);
  return new Date(value).toISOString();
}

export function prepareLobbySnapshot(snacks, requests = []) {
  invariant(object(snacks), 'The Lobby Snacks snapshot is invalid.');
  const itemIds = new Set();
  const items = checkedArray(snacks.items, maxItems, 'Invalid Lobby menu.').map((item, index) => {
    const invalid = `Invalid Lobby menu item at row ${index + 1}.`;
    invariant(object(item) && typeof item.price === 'number' && item.price >= 0.01 && item.price <= 100 &&
      Number.isSafeInteger(item.stock) && item.stock >= 0, invalid);
    return {
      id: identifier(item.id, ITEM_ID_PATTERN, itemIds, invalid), name: text(item.name, 40, invalid),
      price: Math.round(item.price * 100) / 100, stock: item.stock,
      art: arts.includes(item.art) ? item.art : 'chips', color: colors.includes(item.color) ? item.color : 'blue',
      blurb: text(item.blurb ?? '', 80, invalid, true),
    };
  });

  const orderIds = new Set();
  const orderOperations = new Set();
  const orders = checkedArray(snacks.orders, maxRecords, 'Invalid Lobby order list.').map((order, index) => {
    const invalid = `Invalid Lobby order at row ${index + 1}.`;
    invariant(object(order) && orderStatuses.includes(order.status) && object(order.items), invalid);
    const entries = Object.entries(order.items);
    invariant(entries.length > 0 && entries.length <= maxItems && entries.every(([id, quantity]) =>
      ITEM_ID_PATTERN.test(id) && Number.isInteger(quantity) && quantity >= 1 && quantity <= 20), invalid);
    entries.sort(([a], [b]) => a.localeCompare(b));
    return {
      id: identifier(order.id, idPattern, orderIds, invalid), name: text(order.name, 60, invalid),
      payer: text(order.payer ?? '', 40, invalid, true), payTo: text(order.payTo ?? '', 40, invalid, true),
      items: Object.fromEntries(entries), status: order.status, createdAt: timestamp(order.createdAt, invalid),
      operation: operation(order.operation, orderOperations),
    };
  });

  const requestIds = new Set();
  const requestOperations = new Set();
  invariant(Array.isArray(requests), 'Invalid Lobby request list.');
  const selected = requests.filter(request => object(request) && request.type === 'request-snack' && !request.cleared);
  const snackRequests = checkedArray(selected, maxRecords, 'Too many Lobby snack requests.')
    .map((request, index) => {
      const invalid = `Invalid Lobby snack request at row ${index + 1}.`;
      invariant(requestStatuses.includes(request.status), invalid);
      return {
        id: identifier(request.id, idPattern, requestIds, invalid), type: 'request-snack',
        title: text(request.title, 120, invalid), details: text(request.details ?? '', 2000, invalid, true),
        status: request.status, createdAt: timestamp(request.createdAt, invalid),
        operation: operation(request.operation ?? request.submissionId, requestOperations),
      };
    });
  return { items, orders, requests: snackRequests };
}

export function lobbyStoreData(snapshot) {
  const { items, orders, requests } = prepareLobbySnapshot(snapshot, snapshot?.requests);
  const knownItems = new Map([...DEFAULT_ITEMS, ...items].map(item => [item.id, item]));
  return {
    items,
    orders: orders.map(order => {
      const lines = Object.entries(order.items).map(([id, quantity]) => {
        const item = knownItems.get(id);
        return { id, name: item?.name ?? 'Removed snack', price: item?.price ?? null, quantity };
      });
      const total = lines.some(line => line.price === null) ? null :
        lines.reduce((cents, line) => cents + Math.round(line.price * 100) * line.quantity, 0) / 100;
      return { ...order, lines, total, priceEstimated: total !== null, source: 'lobby' };
    }),
    requests: requests.map(({ type, ...request }) => ({ ...request, source: 'lobby' })),
    deletedOrders: [],
  };
}

function sharedOperation(saved, normalized, label) {
  invariant(saved === normalized, label);
  return normalized;
}

function sharedSource(source, label) {
  invariant(source === undefined || source === 'lobby' || source === 'web', label);
  return source;
}

export function sharedStoreData(snapshot) {
  invariant(object(snapshot) && Array.isArray(snapshot.requests), 'The shared Snacks snapshot is invalid.');
  const rawRequests = snapshot.requests.map(request => ({ ...request, type: 'request-snack' }));
  const { items, orders, requests } = prepareLobbySnapshot(snapshot, rawRequests);
  invariant(rawRequests.length === requests.length, 'The shared Snacks requests are invalid.');

  const orderIds = new Set(orders.map(order => order.id));
  const operations = new Set(orders.map(order => order.operation).filter(Boolean));
  const restoredOrders = orders.map((order, index) => {
    const raw = snapshot.orders[index];
    const invalid = `Invalid shared Snacks order at row ${index + 1}.`;
    const operation = sharedOperation(raw.operation, order.operation, invalid);
    const seen = new Set();
    const lines = checkedArray(raw.lines, maxItems, invalid).map(line => {
      invariant(object(line) && (line.price === null || (typeof line.price === 'number' &&
        line.price >= 0.01 && line.price <= 100 && Math.round(line.price * 100) / 100 === line.price)), invalid);
      const id = identifier(line.id, ITEM_ID_PATTERN, seen, invalid);
      invariant(Object.hasOwn(order.items, id) && line.quantity === order.items[id], invalid);
      return { id, name: text(line.name, 40, invalid), price: line.price, quantity: line.quantity };
    });
    invariant(lines.length === Object.keys(order.items).length, invalid);
    const total = lines.some(line => line.price === null) ? null :
      lines.reduce((cents, line) => cents + Math.round(line.price * 100) * line.quantity, 0) / 100;
    invariant(total === raw.total && (raw.priceEstimated === undefined || typeof raw.priceEstimated === 'boolean'), invalid);
    return { ...order, operation, lines, total, priceEstimated: raw.priceEstimated, source: sharedSource(raw.source, invalid) };
  });

  const restoredRequests = requests.map(({ type, ...request }, index) => {
    const raw = snapshot.requests[index];
    const invalid = `Invalid shared Snacks request at row ${index + 1}.`;
    return { ...request, operation: sharedOperation(raw.operation, request.operation, invalid), source: sharedSource(raw.source, invalid) };
  });

  const deletedOrders = checkedArray(snapshot.deletedOrders, maxRecords, 'Invalid shared Snacks deletion history.')
    .map(entry => {
      const invalid = 'Invalid shared Snacks deletion entry.';
      invariant(object(entry), invalid);
      const id = identifier(entry.id, idPattern, orderIds, invalid);
      return { id, operation: sharedOperation(entry.operation, operation(entry.operation, operations), invalid) };
    });
  return { items, orders: restoredOrders, requests: restoredRequests, deletedOrders };
}

export function writeNewLobbyStore(dataFile, data) {
  const file = path.resolve(dataFile);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    fs.linkSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function importCounts({ items, orders, requests }) {
  return { items: items.length, orders: orders.length, requests: requests.length };
}

function readFile(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new LobbyImportError(`Could not read the ${label} file as JSON.`);
  }
}

async function upload(url, source, snapshot) {
  const key = process.env.SNACKS_ADMIN_KEY;
  invariant(typeof key === 'string' && /^[!-~]{32,256}$/.test(key), 'Set the hosted SNACKS_ADMIN_KEY in the environment.');
  const target = new URL('/api/admin', url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  invariant(!target.username && !target.password && (target.protocol === 'https:' ||
    (target.protocol === 'http:' && loopback)), 'Use an HTTPS Snacks site URL.');
  const body = JSON.stringify({ action: `import-${source}`, snapshot });
  invariant(Buffer.byteLength(body) <= importBodyLimit, 'The Snacks snapshot is larger than the hosted import limit.');
  const response = await fetch(target, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Snacks-Import': source }, body,
  });
  if (response.status === 409) throw new LobbyImportError('The hosted stand already has stored data.');
  invariant(response.ok, `Hosted import failed with HTTP ${response.status}.`);
  const result = await response.json();
  invariant(result?.ok === true && ['items', 'orders', 'requests'].every(key =>
    result.imported?.[key] === snapshot[key].length), 'The hosted stand did not confirm the import.');
  return importCounts(snapshot);
}

async function main() {
  const { values } = parseArgs({ options: {
    snacks: { type: 'string' }, requests: { type: 'string' }, output: { type: 'string' },
    target: { type: 'string' }, shared: { type: 'string' },
  } });
  invariant(!(values.output && values.target), 'Choose either --output or --target.');
  let counts;
  if (values.shared) {
    invariant(values.target && !values.snacks && !values.requests, 'Use --shared with --target to transfer the current Snacks store.');
    const snapshot = sharedStoreData(readFile(values.shared, 'current shared Snacks data'));
    counts = await upload(values.target, 'shared', snapshot);
  } else {
    const rawSnacks = readFile(values.snacks ?? 'server/snacks-data.json', 'Lobby Snacks data');
    const rawRequests = values.requests ? readFile(values.requests, 'Lobby request data') : [];
    const snapshot = prepareLobbySnapshot(rawSnacks, rawRequests);
    if (values.target) {
      counts = await upload(values.target, 'lobby', snapshot);
    } else {
      const dataFile = values.output ?? process.env.SNACKS_DATA_FILE ?? path.join(directory, 'data', 'stand.json');
      const data = lobbyStoreData(snapshot);
      writeNewLobbyStore(dataFile, data);
      counts = importCounts(data);
    }
  }
  const requests = `${counts.requests} snack ${counts.requests === 1 ? 'request' : 'requests'}`;
  console.log(`Imported ${counts.items} menu items, ${counts.orders} orders, and ${requests}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    const message = error instanceof LobbyImportError ? error.message : error.code === 'EEXIST' ?
      'The destination already has stored data.' : 'The Snacks import failed.';
    console.error(message);
    process.exitCode = 1;
  });
}
