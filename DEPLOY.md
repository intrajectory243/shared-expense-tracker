# Deploying Halves

Halves runs in Node.js and serves the PWA and API from the same origin. PostgreSQL stores the application data.

## Docker Compose

1. Set a strong `SECRET_KEY` in `backend/.env`.
2. For the bundled PostgreSQL service, set `POSTGRES_PASSWORD` and the corresponding `DATABASE_URL` in a git-ignored `.env` at the repo root. The connection URL should use the hostname `postgres` and a URL-encoded password. For a managed PostgreSQL instance, set `DATABASE_URL` to the provider's connection URL. The bundled database still needs `POSTGRES_PASSWORD` when using the Compose file as written.
3. Run `docker compose -f docker-compose.yml up -d --build`. Put your TLS-terminating proxy in front of port 8130.
4. Check `curl -fsS http://localhost:8130/health`. The endpoint checks PostgreSQL connectivity. The app applies its SQL migrations on startup.

Use the base Compose file explicitly in production. The development override mounts source and enables Node's watch mode.

## Data transfer from SQLite

For a household-only transfer, download the backup from **Menu → Backup** on the old instance and restore it as an admin of the target household. Halves accepts its legacy UUID-based SQLite household files and its versioned JSON backups. A restore changes only the target household and saves its prior state in `pre_restore_backups`. Users referenced by a backup without an account on the target become unclaimed placeholders.

For an instance cutover, keep a consistent copy of the original shared and household SQLite databases. Transfer the shared household and user records before importing their ledger data. Preserve the household IDs, user UUIDs, bcrypt hashes, membership states and language, and reset the Postgres household identity sequence after inserting explicit household IDs. To keep existing subscriptions, carry over their endpoint and keys alongside the VAPID settings. Keep the previous JWT secret and algorithm if existing tokens should remain valid. Household export files contain ledger data, categories and record references. Account credentials and instance settings are part of the separate instance transfer.

Verify household balances, sign-in, and a household restore before switching traffic. Keep the old data volume until the cutover is verified. Starting Compose on the new branch initializes a separate PostgreSQL volume and does not ingest SQLite files automatically.

## Backups

Use PostgreSQL's backup tooling or your managed provider's backups for whole-instance recovery. Household admins can use the JSON export from **Menu → Backup** for a portable copy of their household data.

## Email verification and password reset

To enable account emails at `halves.ir`, set the following in `backend/.env` and restart the app.

```dotenv
REQUIRE_EMAIL_DELIVERY=true
PUBLIC_URL=https://halves.ir
MAIL_FROM=no-reply@halves.ir
SMTP_URL=smtps://username:password@smtp.example.com:465
```

Use the SMTP settings from a provider authorized to send for `halves.ir`. URL-encode credentials as needed and configure the provider's domain verification and DNS records. The `smtp://` option requires STARTTLS. Setting the requirement flag makes startup fail if the mail configuration is missing.

Verification is optional. Existing accounts, new registrations and invited users can sign in before verifying their address. Users can request verification from the app menu or their pending-approval screen. The link expires after 24 hours and confirmation asks for their current password.

Only verified addresses can receive a password reset link. The reset link expires after one hour. Both links can be used once and open on the Halves domain. A successful password reset invalidates existing sign-in tokens.
