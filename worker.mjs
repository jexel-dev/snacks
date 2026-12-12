import { DurableObject } from 'cloudflare:workers';
import { isIP } from 'node:net';
import { createSnacksApi, makeInitialState, websitePolicy } from './api.mjs';

const stateKey = 'snacks-state';
const peerHeader = 'X-Snacks-Edge-Peer';

function createStore(storage) {
  return {
    read() {
      return storage.kv.get(stateKey) ?? makeInitialState();
    },
    save(data) {
      storage.kv.put(stateKey, data);
    },
    importSnapshot(data) {
      storage.transactionSync(() => {
        if (storage.kv.get(stateKey) !== undefined) {
          throw Object.assign(new Error('The Snacks store already exists.'), { code: 'EEXIST' });
        }
        storage.kv.put(stateKey, data);
      });
    },
  };
}

export class SnacksStand extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.handle = createSnacksApi({
      store: createStore(ctx.storage),
      adminKey: env.SNACKS_ADMIN_KEY ?? '',
      cashtags: env.SNACKS_CASHTAGS ?? '',
      paused: env.SNACKS_PAUSE_WRITES === '1' || !env.SNACKS_ADMIN_KEY || !env.SNACKS_CASHTAGS?.trim(),
    });
  }

  fetch(request) {
    return this.handle(request, { peer: request.headers.get(peerHeader) || 'unknown' });
  }
}

function secure(response) {
  const secured = new Response(response.body, response);
  secured.headers.set('X-Content-Type-Options', 'nosniff');
  secured.headers.set('Referrer-Policy', 'no-referrer');
  if (secured.headers.get('Content-Type')?.startsWith('text/html')) {
    secured.headers.set('Content-Security-Policy', websitePolicy);
  }
  return secured;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/') || pathname === '/api' || pathname === '/healthz') {
      const headers = new Headers(request.headers);
      // Use the edge-supplied address for rate limits and overwrite the private header.
      const address = request.cf && !headers.has('CF-Worker') ? headers.get('CF-Connecting-IP') : '';
      headers.set(peerHeader, isIP(address ?? '') ? address : 'unknown');
      const stand = env.SNACKS_STAND.getByName('main');
      return secure(await stand.fetch(new Request(request, { headers })));
    }
    return secure(await env.ASSETS.fetch(request));
  },
};
