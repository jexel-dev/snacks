import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { importBodyLimit, importCounts, invariant, LobbyImportError, lobbyStoreData, prepareLobbySnapshot, sharedStoreData } from './snapshot.mjs';

export { importBodyLimit, importCounts, LobbyImportError, lobbyStoreData, prepareLobbySnapshot, sharedStoreData };

const directory = path.dirname(fileURLToPath(import.meta.url));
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
