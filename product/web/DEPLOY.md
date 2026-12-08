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
- Privy (dashboard.privy.io, this app): allowed domains hold `https://app.linecall.trade` (without it the sign-in is
  refused and the app cannot trade); email is an enabled login method; and "Return user data in an identity token" is
  on (User management, Authentication, Advanced): the drip verifies that token, so without it no one gets play money.
  With it off the app never asks the drip (it has no token to send), so the API logs nothing: the only sign is a new
  player's "play money is unavailable" with a 15 min retry. After any change to the Privy app, sign in once with a new
  email and see the play money land. If an app client is used (`VITE_PRIVY_CLIENT_ID`), its allowed origins are its
  own, not the app's: they hold `https://app.linecall.trade` too.
- The app's Solana RPC (`VITE_SOLANA_RPC_URL`, `VITE_SOLANA_WS_URL`) is a Helius key of its own, restricted in Helius
  to the sites' domains (localhost is not among them: run `bun run dev` with the public devnet RPC in those two
  variables). It is in the bundle for anyone to read, so it is never the key the API, keeper or verifiers use.
- The tunnel runs as the ops service `tunnel` (`bun product/ops/src/main.ts deploy --only tunnel`). Its management
  certificate is `~/.cloudflared/cert-linecall.pem` (pass `TUNNEL_ORIGIN_CERT` to `cloudflared tunnel …` commands);
  `~/.cloudflared/cert.pem` belongs to another project.
- Behind the tunnel every request reaches the API from loopback, so the API service sets
  `PARALLAX_TRUSTED_PROXIES=127.0.0.1/32,::1/128`: it then takes the visitor's address from the `X-Forwarded-For` entry
  Cloudflare's edge appends. Without it every visitor is one client and shares every per-client limit (the drip's
  included). Check it from two addresses (IPv4 and IPv6 of one machine are two): exhaust the readings limit with
  `curl -4` and the next `curl -6` post must still be answered 400, not 429.
