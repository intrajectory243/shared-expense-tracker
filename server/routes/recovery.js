import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, userUuid } from '../auth.js';
import { body, check, email, password } from '../http.js';

const tokenAndPassword = z.object({ token: z.hash('sha256'), password });
const lifetimeHours = { verify: 24, reset: 1 };

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function tokenDigest(token) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

export function recovery({ db, auth, mail }) {
  const router = new Hono();
  router.get('/auth/options', c => c.json({ email_verification: Boolean(mail) }));
  if (!mail) return router;

  async function send(user, purpose) {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await tokenDigest(token);
    const hours = lifetimeHours[purpose];
    const expiresAt = new Date(Date.now() + hours * 3600000);
    const [issued] = await db`
      INSERT INTO auth_email_tokens (user_id, purpose, token_hash, expires_at)
      VALUES (${user.id}, ${purpose}, ${hash}, ${expiresAt})
      ON CONFLICT (user_id, purpose) DO UPDATE SET token_hash = excluded.token_hash,
        expires_at = excluded.expires_at, sent_at = now()
      WHERE auth_email_tokens.sent_at <= now() - interval '1 minute'
      RETURNING user_id
    `;
    if (!issued) return;
    // Requests return the same response regardless of account eligibility or SMTP timing.
    void mail.send({ to: user.email, language: user.language, token, lifetimeHours: hours, purpose }).catch(error => {
      console.error('Could not deliver account email', error.code ?? error.name);
    });
  }

  function findToken(hash, purpose) {
    return db`SELECT users.* FROM auth_email_tokens JOIN users ON users.id = auth_email_tokens.user_id
      WHERE token_hash = ${hash} AND purpose = ${purpose} AND expires_at > now()
        AND users.status NOT IN ('removed', 'unclaimed') AND users.invite_token IS NULL`;
  }

  async function consumeToken(tx, hash, purpose) {
    const [used] = await tx`DELETE FROM auth_email_tokens WHERE token_hash = ${hash}
      AND purpose = ${purpose} AND expires_at > now() RETURNING user_id`;
    check(used, 400, 'Invalid or expired link');
  }

  router.post('/auth/request-email-verification', requireUser(db, auth), async c => {
    const user = c.get('user');
    if (!user.email_verified_at && user.status !== 'unclaimed' && !user.invite_token) await send(user, 'verify');
    return c.body(null, 204);
  });

  router.post('/auth/verify-email', async c => {
    const input = await body(c, tokenAndPassword);
    const hash = await tokenDigest(input.token);
    const [user] = await findToken(hash, 'verify');
    check(user, 400, 'Invalid or expired link');
    check(await auth.verify(input.password, user.password_hash), 400, 'Incorrect password');
    await db.begin(async tx => {
      await consumeToken(tx, hash, 'verify');
      const [updated] = await tx`UPDATE users SET email_verified_at = now() WHERE id = ${user.id}
        AND password_version = ${user.password_version} AND email = ${user.email}
        AND status NOT IN ('removed', 'unclaimed') AND invite_token IS NULL RETURNING id`;
      check(updated, 400, 'Invalid or expired link');
    });
    return c.body(null, 204);
  });

  router.post('/auth/forgot-password', async c => {
    const input = await body(c, z.object({ email }));
    const [user] = await db`SELECT * FROM users WHERE (email = ${input.email} OR id = ${userUuid(input.email)})
      AND email_verified_at IS NOT NULL AND invite_token IS NULL AND status NOT IN ('removed', 'unclaimed')`;
    if (user) await send(user, 'reset');
    return c.body(null, 204);
  });

  router.post('/auth/reset-password', async c => {
    const input = await body(c, tokenAndPassword);
    const hash = await tokenDigest(input.token);
    const [user] = await findToken(hash, 'reset');
    check(user?.email_verified_at, 400, 'Invalid or expired link');
    const passwordHash = await auth.hash(input.password);
    await db.begin(async tx => {
      await consumeToken(tx, hash, 'reset');
      const [updated] = await tx`UPDATE users SET password_hash = ${passwordHash},
        password_version = password_version + 1
        WHERE id = ${user.id} AND password_version = ${user.password_version} AND email = ${user.email}
        AND email_verified_at IS NOT NULL AND status NOT IN ('removed', 'unclaimed') AND invite_token IS NULL
        RETURNING id`;
      check(updated, 400, 'Invalid or expired link');
    });
    return c.body(null, 204);
  });

  return router;
}
