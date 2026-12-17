# fpl-trends-api

Backend for **FPL Trends** (https://fpltrends.live) — a Fantasy Premier League analytics platform.

Fetches data from the official FPL API, stores it in PostgreSQL via Prisma, and exposes it through a small REST API consumed by [`fpl-trends-app`](https://github.com/soseen/fpl-trends-app).

> **Operator-focused per-flow docs** for the more complicated jobs live under [`docs/`](./docs/) — see [`local-season-reset.md`](./docs/local-season-reset.md), [`populate-managers.md`](./docs/populate-managers.md), [`backfill-nonactive-history.md`](./docs/backfill-nonactive-history.md), and [`backfill-picks.md`](./docs/backfill-picks.md). Read those first if you're trying to operate the system rather than understand the architecture.

---

## Table of contents

1. [Overview](#overview)
2. [Stack](#stack)
3. [Project structure](#project-structure)
4. [Database schema](#database-schema)
5. [API endpoints](#api-endpoints)
6. [Local development](#local-development)
7. [Production deployment](#production-deployment-hetzner)
8. [Operating the production server](#operating-the-production-server)
9. [Data refresh / populate](#data-refresh--populate)
10. [Manager rank estimation (My Trends)](#manager-rank-estimation-my-trends)
11. [Manager comparison (sample averages + top 10k)](#manager-comparison-sample-averages--top-10k)
12. [Backfill scripts (one-off)](#backfill-scripts-one-off)
13. [Start-of-season runbook](#start-of-season-runbook)
14. [Troubleshooting](#troubleshooting)
15. [Known issues](#known-issues)

---

## Overview

The API has three responsibilities:

1. **Ingest** data from the official FPL API (`https://fantasy.premierleague.com/api/...`) — players, teams, fixtures, gameweek events, per-match history.
2. **Store** it in PostgreSQL using Prisma migrations as the source of truth for schema.
3. **Serve** a small set of REST endpoints to the SPA frontend.

Ingest is **manual** — there's no scheduler in the Node process itself. In production we rely on a system **cron** to call the populate script on a schedule (see [Data refresh](#data-refresh--populate)).

The system is **season-aware**: every populate run detects whether the FPL season has changed (by reading the first event's deadline year and comparing it against `app_metadata.current_season` in the DB). On change, the outgoing bulk API payloads are saved in `season_archives` before the live game tables are wiped and re-populated.

In addition to the per-player ingest, the API maintains a **stratified sample of FPL managers** in `manager_summary` and `manager_history` tables. This powers the [My Trends](#manager-rank-estimation-my-trends) feature on the frontend, which estimates a user's rank within a chosen gameweek range. Sample collection is incremental and runs via a separate cron-friendly script (`npm run populate-managers`).

---

## Stack

- **Runtime:** Node.js 22+ (LTS)
- **Language:** TypeScript 5.7 (`target: ES2022`, `module: Node16`, strict mode)
- **HTTP:** Express 4.21 + Helmet + Compression + CORS
- **DB:** PostgreSQL 16 via Prisma 6.2
- **Outbound HTTP:** Axios
- **Process manager (prod):** pm2
- **Reverse proxy / TLS (prod):** nginx + Let's Encrypt (certbot)

---

## Project structure

```
src/
├── server.ts                          — Express app, routes, middleware, CORS config
├── fetch.ts                           — HTTP helpers for FPL API calls
├── file.helpers.ts                    — File path constants for cached JSON data
├── types.ts                           — Shared TypeScript types
├── utils.ts                           — General utilities (delay)
├── bootstrapStatic/
│   ├── fetchBootstrapStatic.ts        — Fetches bulk FPL data (teams, events, players list)
│   └── types.ts                       — Bootstrap response types
├── database/
│   ├── client.ts                      — Prisma client singleton
│   ├── populateDatabase.ts            — Orchestrates full data refresh (season-aware)
│   ├── populateManagers.ts            — Stratified sample ingest: history + picks per manager
│   ├── backfillNonActiveHistory.ts    — One-off: re-fetch history for inactive/troll managers
│   ├── backfillPicks.ts               — One-off: fill manager_picks for every (manager, finished GW)
│   ├── seasonManager.ts               — Season detection, wipe, and reset logic
│   ├── resetSeason.ts                 — Manual season reset script
│   ├── insertFootballers.ts           — Upserts player data
│   ├── insertFootballersFixtures.ts   — Upserts upcoming fixtures per player
│   ├── insertFootballersHistory.ts    — Upserts match-by-match history per player
│   ├── insertTeams.ts                 — Upserts team data
│   └── insertTeamHistory.ts           — Aggregates + inserts team-level stats per GW
├── events/
│   ├── getEvents.ts                   — API handler for /api/eventsData
│   └── insertEvents.ts                — Upserts gameweek event data
├── footballers/
│   ├── fetchFootballers.ts            — Batch-fetches per-player summaries
│   ├── getAllFootballersData.ts       — API handler for /api/footballersData
│   ├── types.ts                       — Footballer-specific types
│   └── utils.ts                       — Footballer utilities
├── managers/
│   ├── fetchManager.ts                — FPL API calls for entry/history/standings
│   ├── fetchPicks.ts                  — FPL API call for entry/{id}/event/{gw}/picks/ + summarize helper
│   ├── activityFilter.ts              — Inactive / trolling classifier (pure)
│   ├── rateLimitGovernor.ts           — Adaptive backoff for ingestion
│   ├── getManagerSummary.ts           — Handler for /api/manager/:id/summary
│   ├── getRangeRank.ts                — Handler for /api/manager/:id/range-rank
│   ├── getManagerTrajectory.ts        — Handler for /api/manager/:id/trajectory
│   ├── getManagerComparison.ts        — Handler for /api/manager/:id/comparison (incl. top-10k column)
│   └── types.ts                       — Manager-specific types
├── teams/
│   └── getTeamsData.ts                — API handler for /api/teamsData
└── data/                              — Cached API responses (gitignored)
    ├── raw_bootstrap_static.json
    └── raw_footballers.json

prisma/
├── schema.prisma                      — DB schema (7 models incl. app_metadata)
└── migrations/                        — Prisma migration history
```

---

## Database schema

10 tables, all defined in `prisma/schema.prisma`.

| Table                 | Purpose                                                                            | Key fields                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `app_metadata`        | Application state KV store                                                         | `key`, `value` (stores `current_season`, manager ingest cursors)                                                      |
| `footballers`         | Player data (~100+ columns)                                                        | `id`, `web_name`, `team_id`, `now_cost`, `total_points`, `xG`, `xA`, `xGI`, `ICT`, `form`, `status`, per-90 variants  |
| `history`             | Per-match player stats                                                             | composite PK `(footballer_id, fixture_id)`, `total_points`, goals, assists, xG, xGI, xGC, minutes, opponent           |
| `footballer_fixtures` | Upcoming fixtures per player                                                       | `footballer_id`, `fixture_id`, `difficulty`, `is_home`, `team_h`, `team_a`                                            |
| `teams`               | Club data + strength ratings                                                       | `id`, `name`, `short_name`, `strength_*` (attack/defence × home/away)                                                 |
| `team_history`        | Aggregated team stats per GW                                                       | composite PK `(team_id, round)`, `teamXGS`, `teamXGC`, `goals`, `goals_conceded`                                      |
| `events`              | Gameweek metadata                                                                  | `id`, `name`, `finished`, `is_current`, `deadline_time`, `most_selected`, `top_element`, `ranked_count`, `chip_plays` |
| `manager_summary`     | One row per FPL manager evaluated for the rank-estimation sample                   | `entry_id`, `overall_rank`, `total_points`, `stratum` (1/2/3), `rejected_reason`, `last_checked_gw`                   |
| `manager_history`     | Per-GW net points + transfer/bench data for sampled managers (all classifications) | composite PK `(entry_id, gw)`, `points`, `event_transfers`, `event_transfers_cost`, `points_on_bench`                 |
| `manager_picks`       | Per-GW captain choice + active chip per sampled manager                            | composite PK `(entry_id, gw)`, `captain_element`, `vice_captain_element`, `captain_multiplier`, `active_chip`         |

Cascade delete is set on the `footballers → history`, `footballers → footballer_fixtures`, `teams → team_history`, `manager_summary → manager_history`, and `manager_summary → manager_picks` relations. The three manager tables are wiped on season change (they're season-scoped — points and picks only make sense within the season they were earned).

> **Note on `manager_history` for non-active managers:** prior to commit `023c25e` we deleted history rows on inactive/troll classification. This biased range-rank counts (managers who played early then quit looked invisible). The classifier still tags them via `rejected_reason`, but their per-GW history is now retained so the rank-count predicate sees real scores. Comparison-average queries continue to filter `rejected_reason IS NULL` so a 60-hit account doesn't skew "average hits taken".

---

## API endpoints

`GET /api/seasons` reports the current season, archived seasons, preseason
state, and default analytics season. The four bulk endpoints accept an optional
`?season=YYYY-YY`; archived requests return the same payload shape as the live
endpoints and return `404` if the archive does not exist.

Read endpoints are intentionally unauthenticated — the data they serve is public FPL data and the app has no user accounts. The privileged `/api/populate` route requires `Authorization: Bearer $ADMIN_TOKEN`. CORS allowlist is configured via `ALLOWED_ORIGINS`. All `/api/*` routes are rate-limited to **60 requests per minute per IP**; exceeding the limit returns `429` with `RateLimit-*` headers.

| Method | Path                                        | Auth       | Returns                                                                                                    |
| ------ | ------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/health`                               | —          | Liveness + DB ping. `200` if DB reachable, `503` otherwise                                                 |
| `GET`  | `/api/footballersData`                      | —          | All players with team, history, and fixtures (Prisma `include`)                                            |
| `GET`  | `/api/teamsData`                            | —          | All teams with `team_history`                                                                              |
| `GET`  | `/api/totalPlayersCount`                    | —          | `{ totalPlayers: number }`                                                                                 |
| `GET`  | `/api/eventsData`                           | —          | Gameweek events                                                                                            |
| `GET`  | `/api/populate`                             | **Bearer** | Triggers a full data refresh from the FPL API                                                              |
| `GET`  | `/api/manager/:id/analysis?start=X&end=Y`   | —          | Personal results and prepared details. See [Manager rank estimation](#manager-rank-estimation-my-trends). |

The manager endpoint accepts entry IDs from 1 to 20,000,000 and ranges with
`1 <= start <= end <= 38`. It returns HTTP 200 with saved analysis or personal
results, HTTP 202 while a first profile loads, HTTP 400 for invalid input,
HTTP 404 for an unknown manager, and HTTP 503 when preparation cannot proceed
and there is no saved result.

`/api/populate` returns `401 Unauthorized` if the bearer token is missing or wrong, and `503 Server not configured.` if `ADMIN_TOKEN` is unset on the server (fail-closed). Production cron does not use this route — it invokes `node dist/database/populateDatabase.js` directly, so the cron path is unaffected by the token guard. The HTTP route is for manual operator-initiated refreshes:

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://fpltrends.live/api/populate
```

CORS allowed origins are configured via the `ALLOWED_ORIGINS` env var (comma-separated). If unset, it falls back to:

```
https://fpltrends.live
https://www.fpltrends.live
```

In dev (`NODE_ENV !== "production"`), `http://localhost:5000` is also allowed automatically.

---

## Local development

### Prerequisites

- Node 22+
- PostgreSQL 16 running locally (default port 5432)
- A local DB user + database to point Prisma at

### One-time setup

```bash
# 1. Clone
git clone git@github.com:soseen/fpl-trends-api.git
cd fpl-trends-api

# 2. Install deps
npm install

# 3. Create local Postgres role + db (run once)
sudo -u postgres psql <<EOF
CREATE USER fpl WITH PASSWORD 'localdevpass';
CREATE DATABASE "fpl-trends-db" OWNER fpl;
GRANT ALL PRIVILEGES ON DATABASE "fpl-trends-db" TO fpl;
EOF

# 4. .env
cat > .env <<EOF
DATABASE_URL="postgresql://fpl:localdevpass@localhost:5432/fpl-trends-db"
NODE_ENV=development
PORT=3000
ADMIN_TOKEN="dev-token-$(openssl rand -hex 16)"
# Optional: comma-separated list. Dev auto-allows localhost:5000.
# ALLOWED_ORIGINS="https://fpltrends.live,https://www.fpltrends.live"
EOF

# 5. Generate the client, apply migrations, and seed official FPL data
npm run bootstrap
```

### Running

```bash
npm run dev          # API on PORT (3000 by default)
npm run analytics:worker  # in a second terminal for My Trends
```

Use `npm.cmd` in PowerShell if execution policy blocks `npm.ps1`. On Windows,
stop the API and worker before running `bootstrap` so Prisma can replace its
generated DLL. On a migrated database with the Prisma client already generated,
`npm run populate -- --seed-penalty-history` can finish a first import and skips
historical penalty seasons with complete coverage. If port 3000 is occupied,
set `PORT` in the API `.env` and update the frontend's `API_BASE_URL`.

For UI development, the worker can prepare matchday benchmarks from public FPL
data. Check `latest_gw` and `matchday_gws` at `/api/health/ready` as they fill in.
That endpoint's HTTP readiness status requires the full collector publications.

### Other useful commands

```bash
npm run lint         # ESLint check
npm run lint:fix     # ESLint autofix
npx prisma studio    # GUI to inspect the DB
```

### Adding / changing schema

1. Edit `prisma/schema.prisma`
2. `npx prisma migrate dev --name <descriptive-name>` — creates a new migration and applies it locally
3. Commit the new migration folder under `prisma/migrations/`
4. On the server, `npx prisma migrate deploy` will apply pending migrations

### Local dev gotchas

If `git fetch`/`git push` (or `ssh deploy@…`) hangs at a passphrase prompt, the SSH agent doesn't have your key loaded for this terminal session. Run once per session in a real terminal (not inside an editor's integrated shell):

```bash
ssh-add ~/.ssh/id_ed25519
```

The key is then cached for the lifetime of the agent. No global config change is needed.

---

## Production deployment (Hetzner)

The site runs on a **Hetzner Cloud CX23** (2 vCPU, 4 GB RAM, 40 GB SSD) in Falkenstein, Ubuntu 24.04 LTS, no managed backups (rebuild-on-failure stance — see [`memory/feedback_disposable_infra.md`](../memory/feedback_disposable_infra.md)).

Server IP: `91.98.145.120` · IPv6: `2a01:4f8:c013:a22c::1`

### One-time server bootstrap

This is the full sequence used to bring up the box from a clean Ubuntu 24.04 install. Steps run as `root` are noted; everything else runs as the `deploy` user.

#### 1. SSH hardening (as root)

```bash
apt update && apt upgrade -y
adduser deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
chown -R deploy:deploy /home/deploy/.ssh
chmod 700 /home/deploy/.ssh
chmod 600 /home/deploy/.ssh/authorized_keys
```

Verify `ssh deploy@<ip>` works in a separate terminal **before** running the lockdown:

```bash
sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sed -i 's/^#*PubkeyAuthentication.*/PubkeyAuthentication yes/' /etc/ssh/sshd_config
systemctl reload ssh
```

#### 2. Firewall (as root or `sudo`)

```bash
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
```

#### 3. Stack install (`sudo`)

```bash
apt update
apt install -y curl git build-essential ca-certificates gnupg ufw
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
apt install -y nodejs postgresql postgresql-contrib nginx
snap install --classic certbot
ln -sf /snap/bin/certbot /usr/bin/certbot
npm install -g pm2
```

#### 4. Database (as `deploy`, with sudo)

```bash
sudo -u postgres psql <<EOF
CREATE USER fpl WITH PASSWORD '<STRONG_PASSWORD>';
CREATE DATABASE "fpl-trends-db" OWNER fpl;
GRANT ALL PRIVILEGES ON DATABASE "fpl-trends-db" TO fpl;
EOF
```

Generate `<STRONG_PASSWORD>` with `openssl rand -base64 24` and save it.

#### 5. SSH key for GitHub (as `deploy`)

```bash
ssh-keygen -t ed25519 -C "deploy@fpl-trends-prod" -f ~/.ssh/github -N ""
cat ~/.ssh/github.pub
```

Add the printed public key at https://github.com/settings/keys.

```bash
cat > ~/.ssh/config <<'EOF'
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/github
  IdentitiesOnly yes
EOF
chmod 600 ~/.ssh/config
```

#### 6. Clone + build the API (as `deploy`)

```bash
cd ~
git clone git@github.com:soseen/fpl-trends-api.git
cd fpl-trends-api
npm install

cat > .env <<EOF
DATABASE_URL="postgresql://fpl:<STRONG_PASSWORD>@localhost:5432/fpl-trends-db"
NODE_ENV=production
PORT=3000
ALLOWED_ORIGINS="https://fpltrends.live,https://www.fpltrends.live"
ADMIN_TOKEN="<openssl rand -hex 32>"
EOF
chmod 600 .env

npm run bootstrap   # tsc + migrate + populate (first-time only)
```

#### 7. Run under pm2

```bash
pm2 start dist/server.js --name fpl-trends-api
pm2 save
pm2 startup systemd
# → run the printed `sudo env PATH=... pm2 startup systemd ...` command
pm2 save
```

Verify:

```bash
curl http://localhost:3000/api/totalPlayersCount   # → {"totalPlayers":...}
```

#### 8. Frontend build (as `deploy`)

```bash
cd ~
git clone git@github.com:soseen/fpl-trends-app.git
cd fpl-trends-app
echo 'API_BASE_URL=/api' > .env
npm install
npm run build
```

#### 9. nginx (`sudo`)

```bash
sudo tee /etc/nginx/sites-available/fpltrends.live > /dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name fpltrends.live www.fpltrends.live;

    root /home/deploy/fpl-trends-app/dist;
    index index.html;

    location /api/ {
        proxy_pass http://127.0.0.1:3000/api/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }

    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff2?)$ {
        expires 30d;
        add_header Cache-Control "public, immutable";
    }
}
EOF

sudo ln -sf /etc/nginx/sites-available/fpltrends.live /etc/nginx/sites-enabled/fpltrends.live
sudo rm -f /etc/nginx/sites-enabled/default
sudo chmod o+x /home/deploy
sudo chmod -R o+rX /home/deploy/fpl-trends-app/dist
sudo nginx -t
sudo systemctl reload nginx
```

#### 10. DNS (at registrar — currently Porkbun → Cloudflare)

| Type | Host  | Value                   |
| ---- | ----- | ----------------------- |
| A    | `@`   | `91.98.145.120`         |
| A    | `www` | `91.98.145.120`         |
| AAAA | `@`   | `2a01:4f8:c013:a22c::1` |
| AAAA | `www` | `2a01:4f8:c013:a22c::1` |

Wait until `nslookup fpltrends.live` resolves to the IP before running certbot.

#### 11. TLS (`sudo`)

```bash
sudo certbot --nginx -d fpltrends.live -d www.fpltrends.live
```

Certbot edits the nginx config in place to add the HTTPS server block + redirects. Certs auto-renew via the bundled systemd timer.

#### 12. Cron for populate (as `deploy`)

```bash
crontab -e
# Add:
*/30 * * * * cd /home/deploy/fpl-trends-api && /usr/bin/node dist/database/populateDatabase.js >> /home/deploy/populate.log 2>&1
```

(Or use the smart-cadence wrapper script — see [Data refresh](#data-refresh--populate).)

---

## Operating the production server

### Connect

```bash
ssh deploy@91.98.145.120
```

### Common pm2 commands

```bash
pm2 status                       # process list
pm2 logs fpl-trends-api          # tail logs
pm2 logs fpl-trends-api --err    # only stderr
pm2 restart fpl-trends-api       # restart after config change
pm2 reload fpl-trends-api        # zero-downtime reload
pm2 stop fpl-trends-api
pm2 delete fpl-trends-api
pm2 save                         # persist current process list
```

### Deploy a new version

```bash
ssh deploy@91.98.145.120
cd ~/fpl-trends-api && npm run deploy
pm2 logs fpl-trends-api --lines 30   # verify it came up
```

`npm run deploy` runs `git pull && npm install && npm run build && prisma migrate deploy && pm2 restart fpl-trends-api`. The migrate step is idempotent — safe to run every deploy. The populate step is **not** included; run `npm run populate` separately when you need to refresh data.

For first-time setup on a fresh server, use `npm run bootstrap` (`tsc + migrate + populate`).

### nginx changes

```bash
sudo nano /etc/nginx/sites-available/fpltrends.live
sudo nginx -t                    # syntax check
sudo systemctl reload nginx
```

### Database access

```bash
sudo -u postgres psql -d fpl-trends-db
# or
PGPASSWORD='<STRONG_PASSWORD>' psql -h localhost -U fpl -d fpl-trends-db
```

### Rotating secrets

Secrets live in `~/fpl-trends-api/.env`, which should be `chmod 600` and owned by `deploy`. Rotation runbooks below assume you're SSH'd in as `deploy`.

**Confirm permissions before doing anything else:**

```bash
ls -l ~/fpl-trends-api/.env
# expect: -rw------- 1 deploy deploy ...

# if it isn't:
chmod 600 ~/fpl-trends-api/.env
chown deploy:deploy ~/fpl-trends-api/.env
```

**Rotate `ADMIN_TOKEN`** (the `/api/populate` bearer token):

```bash
NEW_TOKEN=$(openssl rand -hex 32)
sed -i.bak "s|^ADMIN_TOKEN=.*|ADMIN_TOKEN=\"$NEW_TOKEN\"|" ~/fpl-trends-api/.env
rm ~/fpl-trends-api/.env.bak
pm2 restart fpl-trends-api
echo "$NEW_TOKEN"   # capture in your password manager — it's the only copy
```

Verify:

```bash
curl -i https://fpltrends.live/api/populate                           # → 401
curl -i -H "Authorization: Bearer $NEW_TOKEN" https://fpltrends.live/api/populate  # → 200 (after a few minutes)
```

**Rotate the database password:**

Order matters — change postgres first, then `.env`. If you flip them, pm2 restarts into a broken connection. Use `openssl rand -hex 24` (not `-base64`): hex output is URL-safe by construction, so the password drops into `DATABASE_URL` without percent-encoding.

```bash
NEW_PW=$(openssl rand -hex 24)
sudo -u postgres psql -c "ALTER USER fpl WITH PASSWORD '$NEW_PW';"

sed -i.bak "s|^DATABASE_URL=.*|DATABASE_URL=\"postgresql://fpl:$NEW_PW@localhost:5432/fpl-trends-db\"|" ~/fpl-trends-api/.env
rm ~/fpl-trends-api/.env.bak
pm2 restart fpl-trends-api
echo "$NEW_PW"      # capture in your password manager
```

Verify the API is healthy after restart:

```bash
curl https://fpltrends.live/api/health
# → {"status":"ok","db":{"status":"up", ...}}
```

If the health check returns `503` with `db.status: "down"`, the `.env` and the postgres role are out of sync — re-run `ALTER USER` with the value in `.env`, or re-edit `.env` to match.

### Logs

| What              | Where                                                       |
| ----------------- | ----------------------------------------------------------- |
| API stdout/stderr | `pm2 logs fpl-trends-api` (also files under `~/.pm2/logs/`) |
| nginx access      | `/var/log/nginx/access.log`                                 |
| nginx error       | `/var/log/nginx/error.log`                                  |
| populate cron     | `/home/deploy/populate.log`                                 |
| Postgres          | `/var/log/postgresql/`                                      |
| auth/SSH          | `journalctl -u ssh`                                         |

---

## Data refresh / populate

Production manager ingestion uses
`node dist/database/populateManagersWithDiskGuard.js` from the API directory.
The wrapper skips a run when the shared root filesystem has less than 4 GiB
available, preserving headroom for PostgreSQL. The existing manager lock and
outer cron timeout still apply. Manual `npm run populate-managers` bypasses this
production wrapper. See the [October 21 change review](docs/2026-10-21-change-review.md)
for the retained fixes, archived optimization, and outstanding capacity work.

`npm run populate` runs `tsx src/database/populateDatabase.ts`, which:

1. Fetches `bootstrap-static` (teams, events, all players' bulk fields).
2. Detects whether the FPL season has changed. If yes → wipes all game tables, clears cached JSON, stores the new season key.
3. Detects whether the current season is closed. Once the final bootstrap event is `finished && data_checked`, the jobs keep running through `SEASON_END_GRACE_DAYS` (default `5`) and then each job performs one final successful run before stamping itself closed.
4. Batch-fetches per-player summaries (32 players/batch, 60 ms delay, 3 retries with exponential backoff).
5. Upserts every table.

After the bulk job is stamped closed for the season, future cron ticks still fetch `bootstrap-static` so a new FPL season can be detected automatically, but they skip the expensive player/team/history refresh until the first event belongs to a new season. The manager sampler uses the same bootstrap-observed season-end signal and stamps itself closed only after the final GW manager sample has fully finalized.

Each entrypoint that runs via `tsx` or compiled `node` loads `.env` automatically (`import "dotenv/config"` at the top of `populateDatabase.ts`, `resetSeason.ts`, `server.ts`). This means cron and pm2 don't need a sourced shell.

### Production cron

Simple version (every 30 minutes, all the time):

```cron
*/30 * * * * cd /home/deploy/fpl-trends-api && /usr/bin/node dist/database/populateDatabase.js >> /home/deploy/populate.log 2>&1
```

Smart cadence (every 30 minutes when matches are live, hourly otherwise):

```cron
*/30 * * * * /home/deploy/fpl-trends-api/scripts/smart-populate.sh >> /home/deploy/populate.log 2>&1
```

The wrapper script decides whether to actually trigger populate based on whether any fixture is currently in progress (kickoff < now < kickoff + 2.5h). Keep the cron tick at `*/30` and let the script self-skip on the off-half-hour outside game windows.

### Manual populate

```bash
cd ~/fpl-trends-api
npm run populate
```

---

## Manager rank estimation (My Trends)

`GET /api/manager/:id/analysis?start=X&end=Y` returns the selected gameweek
range. The API serves a prepared range when one is available. Otherwise, it
derives points and rank history from a small season and manager profile and
schedules any missing work. One profile works for every range. The first
lookup for an uncached manager can return HTTP 202 while a dedicated worker
slot fetches FPL summary and history.

For a range starting in GW1, the rank uses FPL's overall rank at the end of
the selection when available. Other ranges use an estimate from the published
rank buckets. Personal points reflect the weeks available in FPL history.
Where the last selected GW has no result yet, the page shows which GW the
displayed points are through.

The manager collector starts with a bounded live roster of up to 2,000 managers
and expands to the full sample after FPL checks the gameweek. See the
[collector guide](docs/populate-managers.md) for cron and disk guard behavior
and the [analytics rollout guide](docs/analytics-rollout.md) for calculation,
retention and release checks.

---

## Manager comparison (sample averages + top 10k)

When the required publications are available, the worker adds comparison,
team impact, transfers and captaincy to the same analysis response.
Comparison includes points, captaincy, transfer, bench and chip metrics
alongside available overall and Top 10k benchmarks. Missing cohort coverage
leaves the corresponding value unavailable. See the
[metric definitions and coverage rules](docs/analytics-rollout.md#definitions-and-accuracy).

Detailed calculations run in the background and reuse gameweek publications.
Saved range results remain available during a refresh. Maintenance targets
the latest 20 ranges per manager and up to 5,000 saved range results across
managers, with a grace period. The gameweek slider supports arbitrary ranges
without pre-generating a result for every selection.

---

## Backfill scripts (one-off)

Two `npm run` scripts cover gaps the regular cron can't fill on its own.

### `npm run backfill-nonactive-history`

Re-fetches `/entry/{id}/history/` for managers classified inactive/trolling under the **pre-fix** code path that deleted their history rows. Idempotent — selects only entries with zero existing `manager_history` rows.

- Run once after deploying the rank-undercount fix.
- ~3–5 minutes wall-clock for a typical sample size.
- Safe to interrupt and resume.

```bash
npm run backfill-nonactive-history
```

After this completes, future inactive/troll classifications keep their history automatically — no need to re-run.

### `npm run backfill-picks`

Walks every `(entry_id, gw)` pair in the sample where `manager_picks` is missing, fetching `/entry/{id}/event/{gw}/picks/` and upserting. Walks stratum 1 → 2 → 3 so the comparison table's top-10k column lights up first.

- Run once after the schema migration adds `manager_picks`.
- ~9 hours wall-clock at sustained ~25 req/s for a fully-sampled production DB (~25k managers × ~33 finished GWs).
- Run in the background: `nohup npm run backfill-picks > backfill-picks.log 2>&1 &`.
- Resumable; safe to kill and restart.

```bash
nohup npm run backfill-picks > backfill-picks.log 2>&1 &
tail -f backfill-picks.log    # progress every 500 (manager, GW) pairs
```

After this completes, the regular `populate-managers` cron handles every subsequent GW transition — managers' new-GW picks ingest inline once the GW becomes finished. Re-running `backfill-picks` is only necessary if you significantly expand the sample (e.g. bump `STRATUM_C_ID_MAX` and want to retroactively fill picks for newly-eligible managers).

### Order of operations after a release that touches both layers

```bash
ssh deploy@91.98.145.120
cd ~/fpl-trends-api && npm run deploy            # pulls, builds, runs prisma migrate deploy, restarts pm2
npm run backfill-nonactive-history               # ~3–5 min
nohup npm run backfill-picks > backfill-picks.log 2>&1 &   # ~9 h background
cd ~/fpl-trends-app && npm run deploy            # frontend
```

---

## Start-of-season runbook

For the complete local database procedure, verification steps, and preseason
notes, see [`docs/local-season-reset.md`](./docs/local-season-reset.md).

When a new Premier League season begins (typically mid-August), the FPL API resets to the new season. The system **should** detect this automatically on the next populate, but here's the manual path if it doesn't.

### Automatic path (preferred)

Just wait for the next scheduled populate. `seasonManager.ts` derives the season from the first event's deadline year (e.g. an Aug 2026 first deadline → season `"2026-27"`) and compares it to `app_metadata.current_season`. On mismatch:

1. The outgoing footballer, team, event, and total-player payloads are written to `season_archives`. A non-empty outgoing dataset must archive successfully or the reset aborts.
2. All live game data tables are truncated (`footballers`, `history`, `footballer_fixtures`, `teams`, `team_history`, `events`, plus manager tables since they're season-scoped).
3. Cached JSON files in `src/data/` are deleted.
4. The new season key is stored.
5. A fresh populate runs. Player `history_past` from the new FPL player summaries is retained for the frontend's aggregate preseason mode.

You'll see this in the populate logs:

```
🆕 Season change detected: 2025-26 → 2026-27. Wiping…
✓ All game data tables wiped
✓ Cached JSON deleted
✓ New season identifier stored
Populating teams…  …  ✅ Database populated successfully!
```

### Manual path (fallback)

If detection misses (rare — usually only if FPL changed their data shape), force a clean slate:

```bash
ssh deploy@91.98.145.120
cd ~/fpl-trends-api
npm run reset-season   # truncates all game tables + clears season key
npm run populate       # re-fetches everything from FPL API
pm2 restart fpl-trends-api
```

### Things to double-check at start of season

1. **CORS** — confirm `ALLOWED_ORIGINS` in `~/fpl-trends-api/.env` still matches the live domain.
2. **Front-end env** — confirm `~/fpl-trends-app/.env` still has `API_BASE_URL=/api`.
3. **Cron** — `crontab -l` should still show the populate entry.
4. **TLS** — certs renew automatically via certbot's systemd timer; if you want to be sure: `sudo certbot certificates`.
5. **Disk** — `df -h /` (FPL data is small, but logs grow).
6. **Bundle freshness** — if any client-side code referencing player IDs/positions changed mid-summer, rebuild the frontend (`cd ~/fpl-trends-app && git pull && npm run build`).

---

## Troubleshooting

### Populate fails with `Environment variable not found: DATABASE_URL`

Each entrypoint already loads dotenv, but if you've added a new tsx-run script, add `import "dotenv/config";` as the first line.

Workaround in any shell session:

```bash
set -a; source .env; set +a
npm run populate
```

### `pm2 status` shows API as `errored`

```bash
pm2 logs fpl-trends-api --err --lines 100
```

Most common causes: DB connection refused (Postgres not running, or password wrong), port 3000 already taken, missing `.env`.

### Frontend loads but XHR calls fail with `ERR_CONNECTION_REFUSED`

The bundle is hardcoded with the wrong `API_BASE_URL`. Rebuild with `API_BASE_URL=/api` so the browser calls the same origin (nginx then proxies `/api/` → port 3000).

### `nginx -t` reports config OK but site shows "403 Forbidden"

nginx (running as `www-data`) can't traverse `/home/deploy`. Fix:

```bash
sudo chmod o+x /home/deploy
sudo chmod -R o+rX /home/deploy/fpl-trends-app/dist
```

### TLS cert renew failure

```bash
sudo certbot renew --dry-run
sudo certbot renew --force-renewal
sudo systemctl reload nginx
```

### "Most recent populate stopped halfway"

The FPL API is occasionally flaky during gameweeks. Re-run `npm run populate`. The script is idempotent (everything is upsert-by-id).

---

## Known issues

1. **No automated data refresh inside the Node process** — relies on system cron in production.
2. **Arbitrary-range ranks are estimates.** Precision varies by gameweek coverage and rank band. The [rollout guide](docs/analytics-rollout.md#definitions-and-accuracy) describes the calibration limits.
3. **Benchmark freshness depends on FPL and available disk.** Production pauses collection and benchmark builds below 4 GiB free. Personal results continue as long as the service can read saved results or fetch and persist FPL history.
4. **Picks backfill is heavy** — ~9 hours for a fully-sampled production DB. Can't be parallelised across processes (single lockfile). Kicking off with `nohup` and tailing the log is the recommended pattern.
5. **`stratum` on `manager_summary` is whatever it was at last classification** — a manager who climbed from stratum 3 to stratum 2 since their last cron pass still appears under stratum 3 in queries until re-encountered. Small drift; not corrected because comparison/rank queries treat strata as roughly-equal-density buckets.
