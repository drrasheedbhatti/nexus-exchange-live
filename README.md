# Nexus Exchange v13 — Standalone (Live, Self-Hosted)

A complete standalone runnable copy of Nexus Exchange. **Paper trading only — no real money.**

## What is real vs simulated

| Feature | Status |
|---|---|
| Prices | Live via CoinGecko (top 100), cached 30s, seeded fallback if offline |
| Spot / Futures / Options / Margin / Staking / P2P | Paper (simulated) |
| Deposits / withdrawals / fiat buys | Simulated — no real on-chain settlement, no real payment processor |
| Order book | 2s polling, Nexus market-maker depth — **no WebSocket** |
| KYC screening | Built-in rules (sanctioned jurisdictions auto-reject), not a licensed provider |
| Passkeys | WebCrypto ECDSA P-256 device keys, not WebAuthn |
| Cold storage / multi-sig / proof-of-reserves | Paper summary only (see Status tab) |

## Run locally

```bash
node --version   # needs Node >= 18 (tested on Node 24)
node server.js
# open http://localhost:3000
```

No `npm install` needed — Node standard library only (`http`, `fs`, `crypto`).

- New accounts start with **$100,000 paper cash**.
- Data persists in `data/nexus.json` (JSON file DB, auto-created). Passwords are stored as SHA-256 + salt, never plain text.
- To reset: stop the server, delete `data/nexus.json`, restart.

## Change the port

```bash
PORT=8080 node server.js
# or edit .env.example -> copy to .env (server reads process.env.PORT)
```

## Deploy

Full step-by-step guide (including the persistent-data warning — without a
disk/volume, all accounts are wiped on redeploy): see **[DEPLOY.md](DEPLOY.md)**.
One-click-ready files are included: `render.yaml` (Render Blueprint),
`railway.json` (Railway), and `Procfile`.

### Render / Railway (short version)
- **Render:** New → Blueprint → select this repo → Apply. Free plan sleeps
  after ~15 min idle; first visit takes ~30–60s to wake.
- **Railway:** New Project → Deploy from GitHub repo → Generate Domain.
  Add a Volume mounted at `/app/data` or data is lost on redeploy.
- Both: Build command *(none)*, Start command `node server.js`, `PORT` is
  provided by the platform and read by the server.

### VPS
```bash
git clone <your-repo> && cd nexus-exchange-live
node server.js
# or with pm2: pm2 start server.js --name nexus
# put Nginx/Caddy in front for HTTPS
```

### Docker
```bash
docker build -t nexus-exchange .
docker run -p 3000:3000 -v nexus-data:/app/data nexus-exchange
# or
docker compose up -d
```

## API

All endpoints under `/api/*`, JSON. Auth: `Authorization: Bearer <token>` (returned by signup/login).

`GET /api/health` · `GET /api/markets` · `GET /api/chart?coin=bitcoin&days=7` · `GET /api/orderbook?coin=bitcoin`
`POST /api/auth/signup|login|logout` · `GET /api/auth/session`
`POST /api/trade` · `POST/GET /api/orders` · `GET /api/portfolio` · `GET /api/margin` · `POST /api/futures/open|close`
`POST /api/options/buy|close` · `GET/POST /api/wallet/*` · `GET/POST /api/earn/*` · `GET/POST /api/p2p/*`
`POST /api/kyc` · `GET /api/referral` · `POST /api/lab/create` (Admin) · `GET/POST /api/copy/*` · `GET/POST /api/bots/*`
`POST /api/fiat/buy|sell` · `GET/POST /api/alerts` · `GET /api/notifications` · `GET /api/tax?year=2026` · `GET /api/export?kind=trades|wallet|fiat|futures|staking|commissions|tax` (CSV)
`POST /api/launchpad/subscribe` · `GET/POST /api/nfts/*` · `GET/POST /api/security/*` (2FA TOTP, whitelist, devices, passkeys, API keys)
`GET/POST /api/subaccounts/*` · `GET/POST /api/loans/*` · `GET/POST /api/tickets` · `GET/POST /api/chat` · `GET /api/status` · `GET /api/admin/overview` (Admin)

## Features

Auth & roles (Trader/VIP/Admin/Support), Markets (CoinGecko top 100 + 14 networks incl. Arbitrum & Optimism), Trade terminal (canvas chart, SMA/EMA, RSI, MACD, order book), Spot + Limit/Stop-Limit/OCO/Trailing/TWAP/VWAP/Iceberg, Cross-margin 2x–10x (0.02%/day, block <1.50, liquidate <1.10), Futures 1–50x, Options (Black-Scholes, 1/7/30d), Wallet (per-network deposit addresses, XRP tag), Staking (USDT up to 10% APY), P2P (6 fiat currencies, escrow), KYC with automated screening, Referrals (Starter 20% / Bronze 30% / Silver 40% / Gold 50%, payout min $10), Coin Lab (Standard/Meme, Degen), Copy trading (mirrors spot, resting fills, TWAP/VWAP/iceberg, futures) + DCA/Grid bots, Fiat ramp (USD/EUR/GBP/AED/INR/PKR, bank 0.8% / card 2.49%), Price alerts & notifications, Tax FIFO + CSV export, Launchpad & NFT (2.5% fee), Security (real TOTP, recovery codes, anti-phishing, whitelist, devices, passkeys, API keys), Sub-accounts (max 5), Crypto loans (50% max LTV), Support tickets, live chat, Help, Status.

## Troubleshooting

- **CoinGecko unreachable / rate-limited:** markets fall back to a seeded list with a small random walk — the app still works offline.
- **Port in use:** `PORT=3001 node server.js`.
- **Forgot password:** no reset flow in this standalone build — delete the user from `data/nexus.json` or reset the DB (see above).
