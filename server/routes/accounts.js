import { Hono } from 'hono';
import { z } from 'zod';
import { check, body, email, name, password, language, currency, role, status, identifier, userId, userOut, validate } from '../http.js';
import { householdTransaction, requireUser, userUuid } from '../auth.js';
import { invalidateBalance, lockHousehold } from '../db.js';

const signupSchema = z.object({
  email, password, name,
  household_id: identifier.nullish(),
  household_name: z.string().max(120).nullish(),
  household_currency: currency.default('toman'),
  language: language.default('en'),
});
const inviteSchema = z.object({ email, name, role: role.default('member') });
const acceptSchema = z.object({ token: z.string(), password });
const approveSchema = z.object({ role: role.default('member') });
const updateSchema = z.object({ role: role.nullish(), status: status.nullish() });

async function admins(db, householdId) {
  return db`SELECT id FROM users WHERE household_id = ${householdId} AND role = 'admin' AND status = 'approved'`;
}

export function accounts({ db, auth, push, bootstrapAdmin }) {
  const router = new Hono();
  const signedIn = requireUser(db, auth);
  const member = requireUser(db, auth, 'household');
  const admin = requireUser(db, auth, 'admin');

  async function createSignup(tx, input, passwordHash) {
    const id = userUuid(input.email);
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
    const [existing] = await tx`SELECT * FROM users WHERE id = ${id}`;
    check(!existing || existing.status === 'unclaimed', 400, 'Email already registered');
    let household;
    if (existing) {
      household = await lockHousehold(tx, existing.household_id);
    } else if (input.household_name) {
      [household] = await tx`
        INSERT INTO households (name, currency) VALUES (${input.household_name}, ${input.household_currency}) RETURNING *
      `;
    } else if (input.household_id) {
      household = await lockHousehold(tx, input.household_id);
      check(household, 404, 'Household not found');
    }
    const isAdmin = household && bootstrapAdmin && !(await admins(tx, household.id)).length;
    const role = isAdmin ? 'admin' : 'member';
    const status = isAdmin ? 'approved' : 'pending';
    const householdId = household?.id ?? null;
    const [user] = await tx`
      INSERT INTO users (id, email, password_hash, name, language, role, status, household_id)
      VALUES (${id}, ${input.email}, ${passwordHash}, ${input.name}, ${input.language}, ${role}, ${status}, ${householdId})
      ON CONFLICT (id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash,
        name = excluded.name, language = excluded.language, role = excluded.role, status = excluded.status
      WHERE users.status = 'unclaimed'
      RETURNING *
    `;
    check(user, 400, 'Email already registered');
    if (existing && household) await invalidateBalance(tx, household.id);
    return { user, household };
  }

  async function announceSignup({ user, household }) {
    if (household && user.status === 'pending') {
      await push.notify((await admins(db, household.id)).map(row => row.id), 'New approval request',
        `${user.name} wants to join ${household.name}`);
    }
  }

  router.post('/auth/signup', async c => {
    const { password: plainPassword, ...input } = await body(c, signupSchema);
    const passwordHash = await auth.hash(plainPassword);
    const result = await db.begin(tx => createSignup(tx, input, passwordHash));
    await announceSignup(result);
    return c.json(userOut(result.user), 201);
  });

  router.post('/auth/login', async c => {
    const form = await c.req.parseBody();
    const username = validate(z.string().min(1), form.username);
    const password = validate(z.string().min(1), form.password);
    const [user] = await db`SELECT * FROM users WHERE email = ${username}`;
    check(user && user.status !== 'unclaimed' && await auth.verify(password, user.password_hash),
      401, 'Incorrect email or password');
    check(user.status !== 'removed', 401,
      'This account no longer has access to this household. Ask a household admin to restore it.');
    return c.json({ access_token: await auth.token(user.email, user.password_version), token_type: 'bearer' });
  });

  router.get('/auth/me', signedIn, c => {
    const user = c.get('user');
    return c.json({ ...userOut(user), email_verified: Boolean(user.email_verified_at) });
  });

  router.get('/auth/invite/:token', async c => {
    const [invite] = await db`
      SELECT users.name, users.email, households.name AS household_name
      FROM users JOIN households ON households.id = users.household_id WHERE invite_token = ${c.req.param('token')}
    `;
    check(invite, 404, 'Invite not found or already used');
    return c.json(invite);
  });

  async function acceptInvite(tx, token, passwordHash) {
    const [user] = await tx`
      UPDATE users SET password_hash = ${passwordHash}, status = 'approved', invite_token = NULL
      WHERE invite_token = ${token} RETURNING *
    `;
    check(user, 404, 'Invite not found or already used');
    return user;
  }

  router.post('/auth/accept-invite', async c => {
    const input = await body(c, acceptSchema);
    const passwordHash = await auth.hash(input.password);
    return c.json(userOut(await acceptInvite(db, input.token, passwordHash)));
  });

  router.get('/users', member, async c => {
    const users = await db`SELECT * FROM users WHERE household_id = ${c.get('user').household_id}
      AND status IN ('approved', 'unclaimed') ORDER BY created_at, id`;
    return c.json(users.map(userOut));
  });

  router.get('/users/pending', admin, async c => {
    const users = await db`SELECT * FROM users WHERE household_id = ${c.get('user').household_id}
      AND status = 'pending' ORDER BY created_at, id`;
    return c.json(users.map(userOut));
  });

  router.get('/users/former', admin, async c => {
    const users = await db`SELECT * FROM users WHERE household_id = ${c.get('user').household_id}
      AND status IN ('moved_out', 'removed') ORDER BY created_at, id`;
    return c.json(users.map(userOut));
  });

  router.patch('/users/me/language', signedIn, async c => {
    const input = await body(c, z.object({ language }));
    const [user] = await db`UPDATE users SET language = ${input.language} WHERE id = ${c.get('user').id} RETURNING *`;
    return c.json(userOut(user));
  });

  router.post('/users/invite', admin, async c => {
    const input = await body(c, inviteSchema);
    const token = crypto.randomUUID();
    const passwordHash = await auth.hash(crypto.randomUUID());
    const user = await householdTransaction(db, c.get('user'), 'admin', async (tx, actor) => {
      const [created] = await tx`
        INSERT INTO users (id, email, name, password_hash, role, status, household_id, invite_token)
        VALUES (${userUuid(input.email)}, ${input.email}, ${input.name}, ${passwordHash}, ${input.role},
          'pending', ${actor.household_id}, ${token})
        ON CONFLICT DO NOTHING RETURNING *
      `;
      check(created, 400, 'Email already registered');
      return created;
    });
    return c.json({ user: userOut(user), invite_token: token }, 201);
  });

  router.patch('/users/:id/approve', admin, async c => {
    const id = validate(userId, c.req.param('id'));
    const input = await body(c, approveSchema);
    const user = await householdTransaction(db, c.get('user'), 'admin', async (tx, actor) => {
      const [target] = await tx`SELECT * FROM users WHERE id = ${id}`;
      check(target, 404, 'User not found');
      check(target.household_id === actor.household_id, 403, 'User is not in your household');
      if (target.role === 'admin' && target.status === 'approved' && input.role === 'member') {
        check((await admins(tx, actor.household_id)).length > 1, 400, 'A household needs at least one admin');
      }
      const [updated] = await tx`UPDATE users SET status = 'approved', role = ${input.role} WHERE id = ${id} RETURNING *`;
      return updated;
    });
    return c.json(userOut(user));
  });

  router.patch('/users/:id', admin, async c => {
    const id = validate(userId, c.req.param('id'));
    const input = await body(c, updateSchema);
    const user = await householdTransaction(db, c.get('user'), 'admin', async (tx, actor) => {
      const [target] = await tx`SELECT * FROM users WHERE id = ${id} AND household_id = ${actor.household_id}`;
      check(target, 404, 'User not found');
      check(target.status !== 'pending', 400, 'Use PATCH /users/{id}/approve or DELETE for a pending request');
      let nextRole = input.role ?? target.role;
      const nextStatus = input.status ?? target.status;
      if (nextStatus !== target.status) {
        check(nextStatus !== 'pending', 400, "Can't move a member back to pending");
        if (nextStatus !== 'approved') {
          check(id !== actor.id, 400, 'Ask another admin to change your own access');
          nextRole = 'member';
        }
      }
      if (target.role === 'admin' && target.status === 'approved' && (nextRole !== 'admin' || nextStatus !== 'approved')) {
        check((await admins(tx, actor.household_id)).length > 1, 400, 'A household needs at least one admin');
      }
      const [updated] = await tx`UPDATE users SET role = ${nextRole}, status = ${nextStatus} WHERE id = ${id} RETURNING *`;
      return updated;
    });
    return c.json(userOut(user));
  });

  router.delete('/users/:id', admin, async c => {
    const id = validate(userId, c.req.param('id'));
    await householdTransaction(db, c.get('user'), 'admin', async (tx, actor) => {
      const [deleted] = await tx`DELETE FROM users WHERE id = ${id} AND household_id = ${actor.household_id}
        AND status = 'pending' RETURNING id`;
      check(deleted, 404, 'Pending request not found');
    });
    return c.body(null, 204);
  });

  return router;
}
