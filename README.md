# ORB Retest - paper trading (Cloudflare Worker + Sahi market data)
Paper trading only: no real orders. Files (all in the repo root): index.js, lib.js, dash.js, wrangler.jsonc, README.md
Edit wrangler.jsonc on GitHub to set SAHI_AUTH_BASE, SAHI_API_BASE and HOLIDAYS.
Secrets (Cloudflare > Settings > Variables and Secrets): ADMIN_KEY, SAHI_KEY_ID, SAHI_SECRET.
Dashboard: https://<your-worker>.workers.dev/dashboard?k=<ADMIN_KEY>   ·   Connection check: /admin?k=<ADMIN_KEY>
