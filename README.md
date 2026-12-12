# Snacks

The Snacks website and the Lobby Snacks tab use one menu, stock level, order queue and snack request list when Lobby is connected to this server. The standalone site lets customers browse and order without a Lobby sign-in.

## Run locally

Requires Node.js 22 or newer. Run these commands from this folder.

```sh
npm ci
npm run build
npm start
```

Open [the local stand](http://127.0.0.1:8080/). The build produces `public/index.html` with CSS, JavaScript, fonts and artwork inline. Open that file directly to view the catalog offline.

| Environment variable | Purpose |
| --- | --- |
| `SNACKS_CASHTAGS` | Comma-separated Cash App recipients, such as `$StoreOne,$StoreTwo`. Checkout opens when at least one is set. |
| `SNACKS_ADMIN_KEY` | Random 32-character or longer private admin key. |
| `SNACKS_DATA_FILE` | Private store path. The default is `data/stand.json`. |
| `SNACKS_SITE_URL` | Public website URL used in the generated SVG. Render supplies `RENDER_EXTERNAL_URL` automatically. |

The host stores orders and requests. Only an admin can see customer names and payer handles or confirm that an order is paid. A customer can check their own order status from the same browser.

## Connect Lobby

Set `SNACKS_SHARED_URL` in the Lobby API's environment to the Snacks server origin and `SNACKS_SHARED_ADMIN_KEY` to the value of that server's `SNACKS_ADMIN_KEY`. Restart the Lobby API. Both settings stay on the server. Use HTTPS in production. Loopback HTTP works for local development.

When you move to a new server, pause ordering briefly, transfer the current shared store to the fresh host, then point Lobby at the new URL. Run this with the destination's `SNACKS_ADMIN_KEY` in the environment.

```sh
node import-lobby.mjs --shared data/stand.json --target https://your-snacks-host.example/
```

For a first connection, the import tool accepts `--snacks` and `--requests` paths to the original Lobby files. Both transfers refuse to overwrite an existing store. For a fresh stand, stock starts at zero and admins can set it from either site.

## Publish

Publish this folder as the root of the Snacks GitHub repository. `render.yaml` configures a single paid web service with a persistent disk and a generated admin key. Set the stand's Cash App recipients as `SNACKS_CASHTAGS` in Render. Retrieve `SNACKS_ADMIN_KEY` from the service's Environment settings and keep it private. The health check is `/healthz`.

After the live URL is assigned, rebuild the two files for publication and commit them in the public Snacks repo.

```sh
npm run build -- https://your-snacks-host.example/
```

Share the live URL for orders or open the SVG directly to follow its **Open Snacks site** link. The SVG carries the complete HTML as UTF-8 base64 under `metadata` and can be served by jsDelivr at `https://cdn.jsdelivr.net/gh/OWNER/REPO@COMMIT/public/learn123.svg`.

Before public hosting is ready, `npm run build -- --cdn-preview` builds a shareable menu preview with the same embedded HTML.

`npm test` exercises the API with its own temporary store. Font licenses accompany the embedded fonts.
