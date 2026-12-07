# Deploying the web

Two static sites on Cloudflare (Workers static assets), the API on this Mac behind a Cloudflare Tunnel:

| Address | What | Config |
| --- | --- | --- |
| https://linecall.trade | the landing page and /docs/ | `wrangler.landing.jsonc` |
| https://app.linecall.trade | the play app (single-page: unknown paths are its routes) | `wrangler.app.jsonc` |
| https://api.linecall.trade | the API (port 8787) | tunnel `linecall-api`, `~/.parallax/v3/tunnel.yml`, ops service `tunnel` |

## Release the sites

From `product/web`, build with the live addresses (they are compiled in), then upload each site:

```sh
VITE_DATA=api VITE_API_URL=https://api.linecall.trade VITE_SITE_URL=https://linecall.trade \
  VITE_APP_URL=https://app.linecall.trade bun run build
bunx wrangler deploy -c wrangler.landing.jsonc
bunx wrangler deploy -c wrangler.app.jsonc
```

`VITE_PRIVY_APP_ID` and the Solana RPC come from `.env.local`; everything `VITE_*` is public, so the RPC must be one
whose URL may be public. `bunx wrangler login` once per machine.

## What else has to agree

- The API's CORS list (`PARALLAX_CORS_ORIGINS` in `~/.parallax/v3/services.json`) holds both site origins.
- Privy (dashboard.privy.io, this app, allowed domains) holds `https://app.linecall.trade`; without it the guest
  wallet is refused and the app cannot trade.
- The tunnel runs as the ops service `tunnel` (`bun product/ops/src/main.ts deploy --only tunnel`). Its management
  certificate is `~/.cloudflared/cert-linecall.pem` (pass `TUNNEL_ORIGIN_CERT` to `cloudflared tunnel …` commands);
  `~/.cloudflared/cert.pem` belongs to another project.
