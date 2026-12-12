import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareLobbySnapshot } from './import-lobby.mjs';
import { DEFAULT_ITEMS, createSnacksServer } from './server.mjs';

const snack = 'chesters-hot-fries';
const recipient = '$LocalTest';
const key = randomBytes(32).toString('hex');

async function directoryFor(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stand-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function start(t, options) {
  const app = createSnacksServer({ adminKey: key, cashtags: [recipient], ...options });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const stop = () => new Promise(resolve => app.close(resolve));
  t.after(() => app.listening && stop());
  const base = `http://127.0.0.1:${app.address().port}`;
  async function get(route, { body, admin = false, authorization } = {}) {
    const headers = {};
    if (admin) headers.Authorization = `Bearer ${key}`;
    if (authorization) headers.Authorization = authorization;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + route, {
      method: body !== undefined ? 'POST' : 'GET', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  const admin = body => get('/api/admin', { admin: true, body });
  return { base, get, admin, stop };
}

const makeOrder = overrides => ({
  name: 'Test Customer', payer: '$test-customer', payTo: recipient,
  items: { [snack]: 2 }, operation: randomUUID(), ...overrides,
});
const stock = menu => menu.items.find(item => item.id === snack).stock;

function legacyData() {
  const operation = randomUUID();
  const receiptId = randomUUID();
  const createdAt = '2026-12-11T00:00:00.000Z';
  const order = { ...makeOrder({ operation }), id: receiptId, createdAt, status: 'Paid', owner: 'private-owner' };
  return {
    order,
    snacks: {
      items: DEFAULT_ITEMS.map(item => ({ ...item, stock: 3 })),
      orders: [order, { ...order, id: randomUUID(), status: 'Pending', operation: undefined, items: { 'past-snack': 1 } }],
    },
    tickets: [
      { id: randomUUID(), type: 'request-snack', title: 'Pretzels', details: 'Salted', status: 'Open', createdAt,
        submissionId: randomUUID(), owner: 'owner', author: 'Test Customer', replies: [{ text: 'Private legacy reply' }] },
      { id: randomUUID(), type: 'request-game', title: 'Unrelated dashboard data', status: 'Open', createdAt },
      { id: randomUUID(), type: 'request-snack', title: 'Removed request', status: 'Resolved', createdAt, cleared: true },
    ],
  };
}

test('serves the website and leaves checkout and administration closed without configuration', async t => {
  const directory = await directoryFor(t);
  await fs.writeFile(path.join(directory, 'index.html'), '<!doctype html><title>Snacks</title>');
  await fs.writeFile(path.join(directory, 'learn123.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const { base, get } = await start(t, {
    dataFile: path.join(directory, 'state.json'), publicDir: directory, adminKey: '', cashtags: '',
  });
  assert.equal((await get('/healthz')).status, 200);
  const site = await fetch(base + '/');
  assert.match(site.headers.get('Content-Type'), /^text\/html/);
  assert.match(await site.text(), /<title>Snacks<\/title>/);
  const svg = await fetch(base + '/learn123.svg');
  assert.equal(svg.headers.get('Content-Type'), 'image/svg+xml');
  await svg.text();
  assert.deepEqual((await get('/api/menu')).data, { items: DEFAULT_ITEMS, cashtags: [], ordersEnabled: false });
  assert.equal((await get('/api/admin')).status, 503);
  assert.equal((await get('/api/order', { body: makeOrder() })).status, 503);
  assert.throws(() => createSnacksServer({ adminKey: 'short' }), /SNACKS_ADMIN_KEY/);
});

test('orders and suggestions survive restart and private data stays behind admin auth', async t => {
  const directory = await directoryFor(t);
  const dataFile = path.join(directory, 'state.json');
  const first = await start(t, { dataFile });
  assert.equal((await first.get('/api/admin')).status, 401);
  assert.equal((await first.get('/api/order', { body: makeOrder() })).status, 409);
  const items = DEFAULT_ITEMS.map(item => ({ ...item, stock: 3 }));
  assert.equal((await first.admin({ action: 'items', items })).status, 200);
  const input = makeOrder({ expectedTotalCents: 200 });
  const secondInput = makeOrder({ orderType: 'same-day' });
  const submit = body => first.get('/api/order', { body });
  const stale = await submit(makeOrder({ expectedTotalCents: 199 }));
  assert.equal(stale.status, 409);
  assert.match(stale.data.error, /Refresh the menu/);
  const [submitted, retry] = await Promise.all([submit(input), submit(input)]);
  assert.equal(submitted.status, 200);
  assert.deepEqual(submitted.data, retry.data);
  assert.equal(submitted.data.order.status, 'Pending');
  assert.equal(submitted.data.order.orderType, 'preorder');
  assert.equal(submitted.data.order.total, 2);
  assert.equal(stock(submitted.data), 3);
  assert.deepEqual(Object.keys(submitted.data.order).sort(), ['createdAt', 'id', 'lines', 'orderType', 'status', 'total']);
  assert.equal((await submit({ ...input, name: 'Different Name' })).status, 409);
  assert.equal((await submit({ ...input, orderType: 'same-day' })).status, 409);
  assert.equal((await submit(makeOrder({ orderType: null }))).status, 400);
  const other = await submit(secondInput);
  assert.equal(other.status, 200);
  assert.equal(other.data.order.orderType, 'same-day');

  const suggestion = { title: 'Pretzels', details: 'Salted', operation: randomUUID() };
  assert.deepEqual((await first.get('/api/request', { body: suggestion })).data, { ok: true });
  assert.equal((await first.get('/api/request', { body: suggestion })).status, 200);
  const previousAdmin = (await first.admin()).data;
  assert.equal(previousAdmin.orders.length, 2);
  assert.deepEqual(previousAdmin.orders.map(order => order.orderType), ['preorder', 'same-day']);
  assert.equal(previousAdmin.orders[0].payer, input.payer);
  assert.equal(previousAdmin.requests.length, 1);
  assert.equal((await first.admin({ action: 'resolve-request', id: previousAdmin.requests[0].id })).data.requests[0].status, 'Resolved');
  assert.equal((await first.get('/state.json')).status, 404);
  await first.stop();
  const priorSchema = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  delete priorSchema.orders[0].orderType;
  await fs.writeFile(dataFile, JSON.stringify(priorSchema));

  const { admin, get } = await start(t, { dataFile });
  const id = submitted.data.order.id;
  const receipt = `/api/order/${id}`;
  const read = await get(receipt);
  assert.deepEqual(read.data, { order: submitted.data.order });
  assert.equal((await get(`/api/order/${other.data.order.id}`)).data.order.orderType, 'same-day');
  assert.equal(read.headers.get('Cache-Control'), 'no-store');
  assert.equal((await admin()).data.requests[0].status, 'Resolved');

  const update = (status, orderId = id) => admin({ action: 'status', id: orderId, status });
  assert.equal(stock((await update('Paid')).data), 1);
  assert.equal((await get(receipt)).data.order.status, 'Paid');
  assert.equal((await update('Paid', other.data.order.id)).status, 409);
  assert.equal(stock((await update('Done')).data), 1);
  assert.equal(stock((await update('Cancelled')).data), 3);
  assert.equal(stock((await update('Paid', other.data.order.id)).data), 1);

  const newPrices = (await admin()).data.items.map(item => ({ ...item, price: 8 }));
  assert.equal((await admin({ action: 'items', items: newPrices })).status, 200);
  assert.equal((await get(receipt)).data.order.total, 2);
  assert.equal((await get('/api/order', { body: input })).data.order.total, 2, 'retry keeps the original total');
  assert.equal((await admin({ action: 'delete', id })).status, 200);
  assert.equal((await get(receipt)).status, 404);
  assert.equal((await get('/api/order', { body: input })).status, 409);
});

test('caps request bodies and failed admin authentication attempts', async t => {
  const directory = await directoryFor(t);
  const { base, get } = await start(t, { dataFile: path.join(directory, 'state.json') });
  const oversized = { title: 'Pretzels', details: 'a'.repeat(17 * 1024), operation: randomUUID() };
  assert.equal((await get('/api/request', { body: oversized })).status, 413);
  const chunkedResponse = await new Promise((resolve, reject) => {
    const request = httpRequest(base + '/api/request', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.write(' '.repeat(10 * 1024));
    request.end(' '.repeat(10 * 1024));
  });
  assert.equal(chunkedResponse, 413);
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await get('/api/admin', { authorization: 'Bearer wrong' })).status, 401);
  }
  const blocked = await get('/api/admin', { authorization: 'Bearer wrong' });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});

test('pauses payments and mutations while keeping authorized snapshot imports available', async t => {
  const directory = await directoryFor(t);
  const { snacks, tickets } = legacyData();
  const { admin, get } = await start(t, { dataFile: path.join(directory, 'state.json'), paused: true });
  assert.deepEqual((await get('/api/menu')).data, { items: DEFAULT_ITEMS, cashtags: [], ordersEnabled: false });
  assert.equal((await get('/api/order', { body: makeOrder() })).status, 503);
  assert.equal((await get('/api/request', { body: { title: 'Pretzels', operation: randomUUID() } })).status, 503);
  assert.equal((await admin({ action: 'items', items: [] })).status, 503);
  const snapshot = prepareLobbySnapshot(snacks, tickets);
  assert.equal((await admin({ action: 'import-lobby', snapshot })).status, 200);
  const view = await admin();
  assert.deepEqual(view.data.cashtags, []);
  assert.equal(view.data.orders.length, 2);
  assert.equal((await get('/healthz')).status, 200);
});

test('privately imports a Lobby snapshot into an unused hosted store', async t => {
  const directory = await directoryFor(t);
  const { order, snacks, tickets } = legacyData();
  const snapshot = prepareLobbySnapshot(snacks, tickets);
  assert.equal(snapshot.orders[0].owner, undefined);
  assert.equal(snapshot.requests[0].replies, undefined);
  const { admin, get } = await start(t, { dataFile: path.join(directory, 'state.json') });
  const body = { action: 'import-lobby', snapshot };
  assert.equal((await get('/api/admin', { body })).status, 401);
  assert.equal((await admin({ ...body, snapshot: { items: [], orders: [{}] } })).status, 400);
  const imported = await admin(body);
  assert.deepEqual(imported.data, { ok: true, imported: { items: 2, orders: 2, requests: 1 } });
  assert.equal((await admin(body)).status, 409);

  const { data } = await admin();
  assert.equal(stock(data), 3, 'import preserves the already-deducted stock');
  assert.equal(data.orders[0].source, 'lobby');
  assert.equal(data.orders[0].orderType, 'preorder');
  assert.equal(data.orders[0].priceEstimated, true);
  assert.equal(data.orders[1].total, null);
  assert.equal(data.orders[1].lines[0].name, 'Removed snack');
  assert.equal(data.requests[0].id, tickets[0].id);
  assert.equal((await get(`/api/order/${order.id}`)).data.order.priceEstimated, true);
  const retried = await get('/api/order', { body: order });
  assert.equal(retried.data.order.id, order.id, 'valid legacy retry IDs are preserved');
  assert.equal((await admin()).data.orders.length, 2);
  const cancelled = await admin({ action: 'status', id: order.id, status: 'Cancelled' });
  assert.equal(stock(cancelled.data), 5, 'cancelling a paid Lobby order restores its stock once');
});

test('writes a local migration once and keeps customer details out of CLI output', async t => {
  const directory = await directoryFor(t);
  const { snacks, tickets } = legacyData();
  const snacksFile = path.join(directory, 'old-snacks.json');
  const ticketsFile = path.join(directory, 'old-requests.json');
  const dataFile = path.join(directory, 'private', 'state.json');
  await Promise.all([fs.writeFile(snacksFile, JSON.stringify(snacks)), fs.writeFile(ticketsFile, JSON.stringify(tickets))]);
  const cli = fileURLToPath(new URL('./import-lobby.mjs', import.meta.url));
  const run = () => promisify(execFile)(process.execPath, [cli, '--snacks', snacksFile, '--requests', ticketsFile, '--output', dataFile]);
  assert.equal((await run()).stdout.trim(), 'Imported 2 menu items, 2 orders, and 1 snack request.');
  const migrated = await fs.readFile(dataFile, 'utf8');
  await assert.rejects(run, /The destination already has stored data/);
  assert.equal(await fs.readFile(dataFile, 'utf8'), migrated);
  assert.equal(JSON.parse(migrated).requests[0].source, 'lobby');
});

test('transfers the current shared store without repricing purchases or forgetting deletions', async t => {
  const directory = await directoryFor(t);
  const firstFile = path.join(directory, 'first.json');
  const nextFile = path.join(directory, 'next.json');
  const first = await start(t, { dataFile: firstFile });
  const next = await start(t, { dataFile: nextFile });
  const { snacks, tickets } = legacyData();
  const snapshot = prepareLobbySnapshot(snacks, tickets);
  assert.equal((await first.admin({ action: 'import-lobby', snapshot })).status, 200);
  const deleted = makeOrder();
  const ordered = makeOrder({ orderType: 'same-day' });
  const submit = input => first.get('/api/order', { body: input });
  const deletedId = (await submit(deleted)).data.order.id;
  const orderedId = (await submit(ordered)).data.order.id;
  assert.equal((await first.admin({ action: 'delete', id: deletedId })).status, 200);
  assert.equal((await first.admin({ action: 'status', id: orderedId, status: 'Paid' })).status, 200);
  const newItems = (await first.admin()).data.items.map(item => ({ ...item, price: 8 }));
  assert.equal((await first.admin({ action: 'items', items: newItems })).status, 200);
  assert.equal((await first.get('/api/request', { body: { title: 'New request', operation: randomUUID() } })).status, 200);

  const cli = fileURLToPath(new URL('./import-lobby.mjs', import.meta.url));
  const run = () => promisify(execFile)(process.execPath, [cli, '--shared', firstFile, '--target', next.base], {
    env: { ...process.env, SNACKS_ADMIN_KEY: key },
  });
  const result = await run();
  assert.match(result.stdout, /Imported 2 menu items, 3 orders, and 2 snack requests/);
  assert.deepEqual(JSON.parse(await fs.readFile(nextFile, 'utf8')), JSON.parse(await fs.readFile(firstFile, 'utf8')));
  const retryDeleted = await next.get('/api/order', { body: deleted });
  assert.equal(retryDeleted.status, 409);
  const retryPaid = await next.get('/api/order', { body: ordered });
  assert.equal(retryPaid.data.order.id, orderedId);
  assert.equal(retryPaid.data.order.total, 2);
  assert.equal(retryPaid.data.order.orderType, 'same-day');
  assert.equal((await next.get(`/api/order/${deletedId}`)).status, 404);
  await assert.rejects(run, /hosted stand already has stored data/);
});
