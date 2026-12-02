# mailstr.app — merged web frontend

One app for [mailstr.app](https://mailstr.app): the SEO-ready landing
(prerendered at build time, Vite SSG, styled after `about-formstr`) plus the
mail client mounted at `/mails`. Signup is driven by the formstr-backend APIs.

## Routes

- `/` — landing page with the signup flow (prerendered)
- `/privacy-policy` — rendered from `src/pages/privacy-policy.md` (prerendered)
- `/mails` — the mail client (SPA shell; `noindex`, empty HTML — the client
  renders entirely after hydration)

## Signup flow

1. The hero input accepts an `npub`, hex pubkey, bare name, or
   `name@mailstr.app`.
2. `GET /api/mails/mailbox/:pubkey` — if a mailbox exists, the user is
   redirected to the mail UI at `/mails`.
3. Otherwise the wizard opens: sign in with `@formstr/signer` (NIP-07 /
   NIP-46 / NIP-49 / NIP-55), pick a name (availability via
   `GET /api/nip-05/get-pubkey/:name`), then
   `POST /api/generate-invoice/mail` (NIP-98 auth) returns a Lightning
   invoice. A WebSocket on `?hash=<paymentHash>` reports `paid`, the backend
   provisions the mailbox + NIP-05, and the user is redirected to `/mails`.

## Development

```bash
pnpm install
pnpm dev           # API proxied to VITE_API_PROXY_TARGET (default https://api.formstr.app)
pnpm build         # tsc + client build + SSR build + prerender (+ SPA shell)
pnpm test          # vitest unit tests (lib/ modules)
pnpm e2e           # Playwright: landing + mail app specs against a mock relay
pnpm preview
```

In dev the browser only issues same-origin requests: Vite's `/api` and `/ws`
proxies forward them upstream (stripping `Origin`/`Referer`, which the API
answers with a 500 — see docs/ARCHITECTURE.md). To run against a local
formstr-backend on port 5000:

```bash
VITE_API_PROXY_TARGET=http://localhost:5000 pnpm dev
```

Configuration resolves at runtime in the deployed container, then from Vite env
vars (see `.env.example`), then from defaults: `window.__MAILSTR_CONFIG__` →
`import.meta.env.VITE_*` → built-in values. The settings are
`VITE_API_BASE_URL`, `VITE_WS_BASE_URL`, `VITE_API_CANONICAL_BASE_URL`,
`VITE_MAIL_DOMAIN`, `VITE_MAILS_URL`, `VITE_BRIDGE_DOMAIN`, and optional
`VITE_PGP_KEYSERVER`. Dev defaults go through the Vite proxy; production
defaults point at `https://api.formstr.app`. Deployment values are never baked
into the image.

## Deployment

One Docker service builds the whole site and copies the dist to a host
directory that the external nginx serves:

```bash
cp .env.example .env   # set WEB_DIST_PATH (and API URLs if different)
docker compose up --build
```

At start the container writes `/output/config.js` from its environment
(`VITE_*`), so the same image can be deployed to different environments without
rebuilding. The container exits after copying — re-run it to redeploy.

### External nginx

The dist is fully static: prerendered landing pages at the root, the noindex
SPA shell at `/mails/index.html`. `/mails` needs no proxy any more — every
`/mails/*` URL serves the shell and the app hydrates on top:

```nginx
server {
    server_name mailstr.app;

    root /var/www/mailstr;   # = WEB_DIST_PATH
    index index.html;

    # mail UI: SPA shell + its assets (history navigations need the fallback)
    location /mails {
        try_files $uri $uri/ /mails/index.html;
    }

    # prerendered routes resolve to their own index.html; anything else
    # falls back to the landing SPA shell
    location / {
        try_files $uri $uri/index.html /index.html;
    }
}
```

If a path other than `/mails` is ever needed, set `VITE_MAILS_URL` at build
time *and* deploy time — the prerendered shell location is built at that path,
while the router prefix and signup redirects read it at runtime. Leave it at
`/mails` unless the nginx layout also changes.

### Backend prerequisites

- `mailstr.app` must be in formstr-backend's CORS allowlist
  (`src/config/corsConfig.ts`).
- The backend deployment must run with `MAIL_DOMAIN=mailstr.app` (NIP-05
  records and mailcow local parts derive from it) and a configured `LUD16`
  for invoice generation.

## Assets

`public/og-image.png` is referenced by the OG/Twitter meta tags but not
checked in — drop a 1200×630 image there before launch. `public/favicon.svg`
is a placeholder glyph; replace at will.