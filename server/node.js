import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.js';
import { connect, migrate } from './db.js';
import { readLegacyBackup } from './legacy-backup.js';
import { pushService } from './push.js';
import { makeVerificationMailer } from './mailer.js';

function integer(key, fallback) {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${key}`);
  return value;
}

const secret = process.env.SECRET_KEY;
if (!secret || secret === 'dev-secret-key-change-me') throw new Error('Set SECRET_KEY before starting Halves');
const algorithm = process.env.ALGORITHM ?? 'HS256';
if (!['HS256', 'HS384', 'HS512'].includes(algorithm)) throw new Error('Unsupported JWT ALGORITHM');

const mail = makeVerificationMailer({
  smtpUrl: process.env.SMTP_URL, publicUrl: process.env.PUBLIC_URL, from: process.env.MAIL_FROM,
});
if (!mail && process.env.REQUIRE_EMAIL_DELIVERY === 'true') {
  throw new Error('Email delivery requires SMTP_URL and PUBLIC_URL');
}

const db = connect(process.env.DATABASE_URL);
const version = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim();
const config = {
  secret, algorithm, tokenMinutes: integer('ACCESS_TOKEN_EXPIRE_MINUTES', 10080),
  bootstrapAdmin: !['false', '0', 'no', 'off'].includes(process.env.BOOTSTRAP_ADMIN?.toLowerCase()),
  retentionDays: integer('TRASH_RETENTION_DAYS', 30),
};
const push = pushService(db, {
  contact: process.env.VAPID_CONTACT ?? 'mailto:push@halves.local',
  extraHosts: (process.env.PUSH_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean),
});
try {
  await migrate(db);
} catch (error) {
  await db.end({ timeout: 5 });
  throw error;
}

const app = createApp({ db, push, mail, legacyBackup: readLegacyBackup, version, config });
const root = fileURLToPath(new URL('../frontend/', import.meta.url));
app.get('/', serveStatic({ root, path: 'index.html' }));
app.get('*', serveStatic({ root }));

const server = serve({ fetch: app.fetch, port: integer('PORT', 8000), hostname: '0.0.0.0' }, ({ port }) => {
  console.log(`Halves listening on port ${port}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => void db.end({ timeout: 5 })));
}
