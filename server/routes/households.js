import { Hono } from 'hono';
import { z } from 'zod';
import { householdTransaction, requireUser } from '../auth.js';
import { invalidateBalance } from '../db.js';
import { amount, ApiError, body, check, currency, dateOnly, householdOut, identifier, idParam, name, userId } from '../http.js';

const timestamp = z.union([z.date(), z.string().transform(value => {
  const iso = value.replace(' ', 'T');
  return new Date(/Z$|[+-]\d\d:\d\d$/.test(iso) ? iso : iso + 'Z');
}).pipe(z.date())]);
const record = {
  id: identifier, amount, date: z.iso.date(), created_at: timestamp,
  deleted_at: timestamp.nullish().transform(value => value ?? null),
  deleted_by_id: userId.nullish().transform(value => value ?? null),
};
const backupSchema = z.object({
  version: z.literal(1),
  expenses: z.array(z.object({ ...record, payer_id: userId, created_by_id: userId,
    description: z.string().max(255), category: z.string().max(60) })),
  settlements: z.array(z.object({ ...record, from_user_id: userId, to_user_id: userId })),
  expense_participants: z.array(z.object({ expense_id: identifier, user_id: userId,
    share: amount, position: z.number().int().nonnegative().optional() })),
  categories: z.array(z.object({ id: identifier, name: z.string().min(1).max(60), created_at: timestamp })),
});
const maximumBackupSize = 10 * 1024 * 1024;

async function snapshot(tx, id) {
  const expenses = await tx`SELECT * FROM expenses WHERE household_id = ${id} ORDER BY id`;
  const settlements = await tx`SELECT * FROM settlements WHERE household_id = ${id} ORDER BY id`;
  const portable = row => ({ ...row, date: dateOnly(row.date) });
  return {
    version: 1,
    expenses: expenses.map(portable),
    settlements: settlements.map(portable),
    expense_participants: await tx`SELECT * FROM expense_participants WHERE household_id = ${id} ORDER BY expense_id, position, user_id`,
    categories: await tx`SELECT * FROM categories WHERE household_id = ${id} ORDER BY id`,
  };
}

async function parseBackup(file, legacyBackup) {
  check(file instanceof File && file.size > 0, 422, 'Choose a backup file');
  check(file.size <= maximumBackupSize, 413, 'Backup file is too large');
  let data;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const decoder = new TextDecoder();
    const sqlite = decoder.decode(bytes.subarray(0, 16)) === 'SQLite format 3\0';
    data = sqlite && legacyBackup ? await legacyBackup(bytes) : JSON.parse(decoder.decode(bytes));
  } catch {
    throw new ApiError(400, 'Not a recognized household backup file');
  }
  const parsed = backupSchema.safeParse(data);
  check(parsed.success, 400, 'Invalid household backup records');
  const backup = parsed.data;
  const expenseIds = new Set(backup.expenses.map(row => row.id));
  const participantIds = new Set(backup.expense_participants.map(row => `${row.expense_id}:${row.user_id}`));
  check(expenseIds.size === backup.expenses.length
    && new Set(backup.settlements.map(row => row.id)).size === backup.settlements.length
    && new Set(backup.categories.map(row => row.id)).size === backup.categories.length
    && new Set(backup.categories.map(row => row.name.toLowerCase())).size === backup.categories.length
    && participantIds.size === backup.expense_participants.length
    && backup.expense_participants.every(row => expenseIds.has(row.expense_id))
    && backup.settlements.every(row => row.from_user_id !== row.to_user_id),
  400, 'Invalid household backup references');
  return backup;
}

async function insertRows(tx, table, rows) {
  for (let offset = 0; offset < rows.length; offset += 500) {
    await tx`INSERT INTO ${tx(table)} ${tx(rows.slice(offset, offset + 500))}`;
  }
}

async function restore(tx, householdId, backup) {
  const previous = await snapshot(tx, householdId);
  await tx`INSERT INTO pre_restore_backups (household_id, payload) VALUES (${householdId}, ${tx.json(previous)})
    ON CONFLICT (household_id) DO UPDATE SET payload = excluded.payload, created_at = now()`;
  const referenced = new Set([
    ...backup.expenses.flatMap(row => [row.payer_id, row.created_by_id, row.deleted_by_id]),
    ...backup.settlements.flatMap(row => [row.from_user_id, row.to_user_id, row.deleted_by_id]),
    ...backup.expense_participants.map(row => row.user_id),
  ].filter(Boolean));
  let stubs = 0;
  for (const id of [...referenced].sort()) {
    const [created] = await tx`INSERT INTO users (id, email, password_hash, name, role, status, household_id)
      VALUES (${id}, ${`unclaimed-${id}@unclaimed.internal`}, '', 'Unknown member', 'member', 'unclaimed', ${householdId})
      ON CONFLICT (id) DO NOTHING RETURNING id`;
    if (created) stubs++;
  }
  await tx`DELETE FROM expenses WHERE household_id = ${householdId}`;
  await tx`DELETE FROM settlements WHERE household_id = ${householdId}`;
  await tx`DELETE FROM categories WHERE household_id = ${householdId}`;
  for (const table of ['expenses', 'settlements', 'categories']) {
    await insertRows(tx, table, backup[table].map(row => ({ ...row, household_id: householdId })));
  }
  await insertRows(tx, 'expense_participants', backup.expense_participants.map((row, index) =>
    ({ ...row, position: row.position ?? index, household_id: householdId })));
  await invalidateBalance(tx, householdId);
  return {
    expenses_restored: backup.expenses.filter(row => row.deleted_at === null).length,
    settlements_restored: backup.settlements.filter(row => row.deleted_at === null).length,
    unclaimed_users_created: stubs,
  };
}

export function households({ db, auth, legacyBackup }) {
  const router = new Hono();
  const admin = requireUser(db, auth, 'admin');

  router.get('/households', async c => c.json((await db`SELECT * FROM households ORDER BY id`).map(householdOut)));

  router.patch('/households/:id', admin, async c => {
    const id = idParam(c);
    check(id === c.get('user').household_id, 403, 'Not your household');
    const update = await body(c, z.object({ name: name.nullish(), currency: currency.nullish() }));
    const result = await householdTransaction(db, c.get('user'), 'admin', async (tx, _actor, household) => {
      const [changed] = await tx`UPDATE households SET name = ${update.name?.trim() ?? household.name},
        currency = ${update.currency ?? household.currency} WHERE id = ${id} RETURNING *`;
      return householdOut(changed);
    });
    return c.json(result);
  });

  router.get('/households/:id/export', admin, async c => {
    const id = idParam(c);
    check(id === c.get('user').household_id, 403, 'Not your household');
    return householdTransaction(db, c.get('user'), 'admin', async (tx, _actor, household) => {
      const slug = household.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'household';
      const date = new Date().toISOString().slice(0, 10);
      c.header('Content-Disposition', `attachment; filename="${slug}-${date}.json"`);
      c.header('Cache-Control', 'no-store');
      return c.json(await snapshot(tx, id));
    });
  });

  router.post('/households/:id/restore', admin, async c => {
    const id = idParam(c);
    check(id === c.get('user').household_id, 403, 'Not your household');
    const contentLength = Number(c.req.header('Content-Length') ?? 0);
    check(contentLength <= maximumBackupSize + 4096, 413, 'Backup file is too large');
    const { file } = await c.req.parseBody();
    const data = await parseBackup(file, legacyBackup);
    const result = await householdTransaction(db, c.get('user'), 'admin', tx => restore(tx, id, data));
    return c.json(result);
  });

  return router;
}
