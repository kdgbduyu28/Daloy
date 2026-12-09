# Deploying Daloy (₱0)

The API runs on Render's free plan, the database on Neon's free plan, and RabbitMQ on
CloudAMQP's free Little Lemur plan. GitHub Actions migrates the database and then calls Render's
deploy hook after CI passes on `main`.

## 1. Neon (database)

1. In the Neon console, create a project `daloy` (region: AWS Singapore).
2. In the SQL editor (as the project owner), create the runtime role. It must **not** bypass
   row-level security, so create it with SQL rather than in the console:

   ```sql
   create role daloy_app login nobypassrls password '<generate one>';
   grant connect on database neondb to daloy_app;
   ```

3. Copy two connection strings (pooled is fine), with `sslmode=require`:
   - owner: `MIGRATION_DATABASE_URL`
   - `daloy_app`: `DATABASE_URL`

## 2. CloudAMQP (RabbitMQ)

1. Create a free account and an instance on the **Little Lemur** plan (no card), region close to
   Singapore.
2. Copy the instance's AMQP URL (`amqps://…`): `AMQP_URL`.

## 3. Render (API)

1. Render → New → Blueprint → pick the `Daloy` repo. Fill in `DATABASE_URL`,
   `MIGRATION_DATABASE_URL` and `AMQP_URL` when asked.
2. In the service's settings, copy the **Deploy Hook** URL.
3. Public API settings (optional): `PUBLIC_API_RATE_LIMIT` (requests per key per minute, default
   120). Leave `WEBHOOK_ALLOW_PRIVATE` **unset** in production: it allows plain-http webhook URLs
   on private addresses and exists for local development and tests only.

## 4. GitHub

Repository secrets:

| Secret | Value |
|---|---|
| `MIGRATION_DATABASE_URL` | Neon owner connection string |
| `RENDER_DEPLOY_HOOK` | Render deploy hook URL |
| `API_ORIGIN` | `https://daloy-api.onrender.com` (or the URL Render gives) |

Then set the repository **variable** `DALOY_DEPLOYED=true`. The next green CI run on `main`
deploys; you can also run "Deploy API" by hand from the Actions tab.

## 5. Cloudflare Pages (dashboard)

The dashboard is uploaded directly, like Kita's (no Git integration needed):

```bash
cd web
npm ci && npm run build
npx wrangler pages deploy        # project "daloy", output dist/, Functions from functions/
```

`wrangler.toml` sets `API_ORIGIN` for the Pages Function that forwards `/api/*` to Render. If the
project gets a URL other than `https://daloy.pages.dev`, set `WEB_ORIGIN` on Render to it (the
session cookie is marked `Secure` when `WEB_ORIGIN` is https).

## 6. Seed the demo users

Once, from a machine with the Neon `daloy_app` URL:

```bash
cd api
DATABASE_URL='<daloy_app url>' SEED_PASSWORD='<choose one>' \
  SECRETS_KEY='<the same value as on Render>' \
  DALOY_BASE_URL='https://daloy-api.onrender.com' npm run seed
```

The seed also creates the simulated partners' accounts (docs/partners), one demo API key per brand
and one demo webhook subscription per brand pointing at its simulated receiver
(`/sim/brand-hooks/<brand>`). Set `DEMO_API_KEY_KAPE_TAYO`, `DEMO_API_KEY_BANIG_HOME` and
`DEMO_API_KEY_LAKAD` (any `dly_…` strings) to choose the demo keys; otherwise the seed prints new
ones once. `DALOY_BASE_URL` is
where they send webhooks; if Render gives the service another URL, use that here and in the
`DALOY_BASE_URL` / `PUBLIC_BASE_URL` settings, and run the seed again (it keeps credentials and
only updates the webhook URLs).

The free Render service sleeps after about 15 minutes idle; the first request wakes it in
roughly a minute.
