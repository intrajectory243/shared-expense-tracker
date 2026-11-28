# Halves

A self-hosted, source-available expense tracker for splitting shared costs between roommates (or any group) — one running balance, minimal taps to log an expense, no clutter.

**Status: `0.9.6` — beta.** Live at [halves.ir](https://halves.ir). Core flows are built and tested end-to-end; the `0.x` version line means the app is still beta and the 1.0 stability commitment hasn't been made yet.

**There's a public instance at [halves.ir](https://halves.ir) that I run and keep on the latest version** — you're welcome to use it instead of standing up your own. What that means for your data is spelled out in [Using the hosted instance](#using-the-hosted-instance) below.

Created by [intrajectory243](https://github.com/intrajectory243).

---

## Why this exists

Most shared-expense apps try to do too much. Halves is built around one design principle that applies to every feature: **keep it dead simple.** Log an expense in a few taps, see the balance front and center, and don't make people think about anything else. It's a web app rather than separate iOS/Android apps specifically to avoid platform fragmentation — one codebase, works on any phone or laptop with a browser.

It's self-hosted by design: you run your own instance (Docker or a plain Node.js process), pointed at your own domain if you want one, with your own PostgreSQL database as the source of truth. No accounts on a third-party service, no data leaving your server.

## Using the hosted instance

[halves.ir](https://halves.ir) is a personal instance I maintain. I keep it updated and intend to keep it running, but it's a one-person hobby project — no company, no SLA, no guarantees. Use it freely; if you'd rather own every byte, self-hosting (below) gives you exactly that.

**What it stores:** your email, a bcrypt hash of your password (never the password itself), your display name and language, and the expenses, settlements, and household membership you create — descriptions and amounts as you type them.

**Who can see it:** the people in your household, and me. As the operator I have database access — same as anyone running any self-hosted app. I don't browse household data except to debug something you've reported, there are no analytics, ads, or third-party trackers in the app, and nothing is shared or sold.

**Current gaps:** there's no self-service account or data deletion yet — "leaving" a household hides you but keeps your past entries so everyone else's balances stay correct. Reach me if you want your data actually removed. Password resets also go through me for now.

**Caveats:** beta software; data is not encrypted at rest beyond the disk itself; I take periodic database backups.

**Getting in touch:** contact options are on [my site](https://intrajectory243.github.io/) — for questions, and to ask for your data to be deleted.

## Features

**Expenses**
- Each expense has its own participant list — costs split only among whoever's actually tagged on that item, not a blanket "shared" flag. Milk for the whole house and milk for just two people are tracked differently.
- Equal split by default. Admins can re-weight any expense afterwards (e.g. 2 shares vs 1 share instead of a straight 50/50) from the History screen.
- Every expense records who paid *and*, separately, who actually logged it — since any member can log an expense on someone else's behalf.

**Balances & settling up**
- One net number per person: what they're owed or what they owe.
- For groups of 3+, a greedy min-cash-flow algorithm suggests the minimum number of payments needed to settle everyone up, not just a raw pairwise table.
- Settle-up action logs a real repayment and zeroes out the balance; it can be logged by either side of the payment.

**Households & membership**
- Sign up to create a new household or join an existing one. Whoever creates a household is auto-approved as its admin, so it's usable immediately; joins are pending until one of that household's admins approves them.
- Admins can promote/demote roles, rename the household, invite people directly (shareable link, skips the approval queue), and decline pending requests.
- Leaving is a status change, never a deletion. **Moved out** keeps someone's sign-in but restricts it (they can still see history and settle up, just can't log new expenses). **Revoked** removes sign-in entirely. Either way, their past expenses, shares, and any outstanding balance stay in the books, and both states can be reversed.

## Tech stack

- Backend — Hono, Node.js 24, PostgreSQL, and versioned SQL migrations. Existing bcrypt password hashes and JWT signing settings can be carried over during a migration.
- Frontend — The same buildless vanilla JavaScript PWA, served by the Hono process.
- Tests — The Node integration suite exercises the HTTP API against PostgreSQL. The previous Python app and suite remain under `backend/` for legacy maintenance.

## Getting started

With Docker Compose:

```bash
cp backend/.env.example backend/.env
# Set SECRET_KEY in backend/.env and DATABASE_URL and POSTGRES_PASSWORD in the root .env.
docker compose up --build
```

The frontend and API are available on port 8130. Compose starts PostgreSQL on its internal network. See [DEPLOY.md](DEPLOY.md) for production configuration.

With a running PostgreSQL server and Node.js 24+:

```bash
npm ci
cp backend/.env.example backend/.env
# Set DATABASE_URL and SECRET_KEY in backend/.env.
npm start
```

The default port is 8000. Use `npm run dev` for backend watch mode. Sign up to create a household or request to join one.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | Required | PostgreSQL connection URL. Compose reads it from the root environment. |
| `SECRET_KEY` | Required | JWT signing key. Keep the previous key if active sign-ins should carry over. |
| `PORT` | `8000` | HTTP listen port inside the application. |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | `10080` | Session token lifetime. |
| `ALGORITHM` | `HS256` | JWT HMAC algorithm. |
| `BOOTSTRAP_ADMIN` | `true` | Auto-approves a founder or first member of a household with no active admin. |
| `TRASH_RETENTION_DAYS` | `30` | Retention for deleted expenses and settlements. Use `0` to disable automatic purge. |
| `VAPID_CONTACT` | `mailto:push@halves.local` | Contact sent with Web Push notifications. |
| `PUSH_HOSTS` | Empty | Additional trusted HTTPS push-provider hostnames, comma separated. |

## Database migrations and backups

The app applies versioned files from `server/migrations/` at startup. Add a new SQL file for schema changes after the initial migration has been applied.

Household admins can export a JSON backup and restore it into their household. This includes categories, expenses, participant shares, and settlements, including trashed records. The Node server also reads earlier Halves SQLite household backups with UUID-based user references. Household backups reference account IDs but don't carry sign-in credentials or instance settings. See [DEPLOY.md](DEPLOY.md) for whole-instance backup and cutover details.

## Running tests

Use an expendable PostgreSQL database and a role allowed to create a schema. The suite creates and removes a temporary test schema.

```bash
TEST_DATABASE_URL=postgresql://halves@localhost/halves_test npm test
```

The HTTP app and SQL routes live under `server/`. The previous backend and migration scripts live under `backend/`. The PWA lives under `frontend/`.

## License

[PolyForm Noncommercial 1.0.0](LICENSE) — free to use, self-host, modify, and share for any noncommercial purpose. Commercial use isn't permitted without the author's permission. See the [LICENSE](LICENSE) file for the full terms.
