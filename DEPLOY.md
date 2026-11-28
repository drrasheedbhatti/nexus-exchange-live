# Deploy Nexus Exchange Live — Render or Railway

Paper trading only — no real money. This gets the standalone copy you
already have onto a public URL so anyone (or just you) can open it.

**First step for both: put the code in Git.**
```bash
cd nexus-exchange-live
git init
git add .
git commit -m "Nexus Exchange v13"
# create an empty repo on GitHub, then:
git remote add origin https://github.com/YOUR-USERNAME/nexus-exchange-live.git
git push -u origin main
```
No build step and no `npm install` — Node standard library only.

---

## Option A — Render (recommended, free)

1. Go to [render.com](https://render.com) → sign up / sign in → **New + → Blueprint**.
2. Connect your GitHub repo and select it. Render reads `render.yaml` and
   creates the web service automatically. Click **Apply**.
3. Wait for the deploy to finish (about 1–2 minutes). Your URL is shown
   on the service page, e.g. `https://nexus-exchange.onrender.com`.
4. Open it, sign up, and check **Status** — it should show CoinGecko OK.

Notes:
- The Blueprint sets `PORT`, `COINGECKO_API_URL`, and generates a
  `JWT_SECRET` for you. No build command is needed.
- It also attaches a **1 GB persistent disk at `/app/data`**. Without
  that, `data/nexus.json` (all accounts, trades, holdings) is wiped on
  every redeploy. The disk keeps it.
- Free plan: the service sleeps after ~15 minutes idle and takes
  ~30–60 seconds to wake on the first visit. That is normal — the
  first load will be slow, then it is fast.
- **Custom domain:** Service → Settings → Custom Domain → add yours,
  then add the CNAME Render shows at your DNS provider. HTTPS is
  automatic.

## Option B — Railway

1. Go to [railway.app](https://railway.app) → **New Project → Deploy from GitHub repo** → select your repo.
2. Railway detects Node, uses `railway.json`, and deploys with
   start command `node server.js`. No build command needed.
3. Click the service → **Settings → Generate Domain** to get a public
   URL, e.g. `https://nexus-exchange-production.up.railway.app`.
4. **Important — persistent data:** Railway's filesystem is ephemeral
   by default. Add a Volume: service → **Settings → Volumes → New
   Volume**, mount path `/app/data`. Without it, all accounts and
   trades are lost on redeploy. (On the free trial, check the volume
   is within your usage limits.)
5. Optional env vars (Variables tab): `COINGECKO_API_URL` is already
   the default; set `JWT_SECRET` to a long random string if you want
   your own instead of the default.

Notes:
- Railway does not sleep like Render's free plan, but the free trial
  has usage credits — the app itself is tiny (Node only, no database
  server), so it uses very little.
- **Custom domain:** service → Settings → Networking → Custom Domain.

## Option C — VPS / Docker (if you have a server)

```bash
docker compose up -d
# open http://YOUR-SERVER-IP:3000
# put Caddy or Nginx in front for HTTPS, e.g. Caddy reverse_proxy :3000
```
Data persists in the `nexus-data` Docker volume.

## After it is live — smoke test (2 minutes)

1. Open your URL → sign up as Trader → you should see **$100,000 paper cash**.
2. Markets tab → live prices load (BTC etc.).
3. Buy $100 of BTC → Portfolio shows the holding.
4. Sign up a second account as **Admin** → Coin Lab / Launchpad tabs appear.
5. Status tab → CoinGecko OK, reserves 100%.

If markets show the fallback list instead of live prices, CoinGecko
is rate-limiting that IP — wait a minute and refresh; the app still works.

## What NOT to do

- Do not treat this as a real exchange: deposits, fiat buys, withdrawals,
  staking rewards and affiliate payouts are simulated paper money.
- Do not commit a real `.env` with secrets to Git. `.env.example` is
  the template only.
- Do not share the live URL as "real trading" — the Status tab in the
  app already says what is real vs simulated; keep that wording.
