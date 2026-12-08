# @parallax/web

One Vite project, two sites: the landing page and `/docs/` (linecall.trade) and the play app (app.linecall.trade).
React 19, TanStack Router and Query, Tailwind v4, Privy email sign-in with Solana embedded wallets.

```sh
bun run dev        # landing :5173, app :5174 (VITE_DATA=mock runs an in-browser simulation)
bun run test
bun run smoke      # one round end to end in a real browser
bun run brand      # regenerate public/brand/* from the mark's geometry
```

Design system: [DESIGN.md](DESIGN.md) · brand: [BRAND.md](BRAND.md) · product: [PRODUCT.md](PRODUCT.md) · hosting:
[DEPLOY.md](DEPLOY.md).
