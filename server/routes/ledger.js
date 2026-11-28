import { Hono } from 'hono';
import { z } from 'zod';
import { householdTransaction, requireUser } from '../auth.js';
import { invalidateBalance } from '../db.js';
import { amount, body, check, dateOnly, flag, idParam, recordDate, settlementOut, userId, userOut } from '../http.js';

const expenseSchema = z.object({
  amount, description: z.string().min(1).max(255), category: z.string().max(60).default('general'),
  date: recordDate, participant_ids: z.array(userId).min(1), payer_id: userId.nullish(),
});
const sharesSchema = z.object({ participants: z.array(z.object({ user_id: userId, share: amount })).min(1) });
const settlementSchema = z.object({ to_user_id: userId, amount, date: recordDate, from_user_id: userId.nullish() });
const epsilon = 0.005;

async function checkActiveUsers(tx, householdId, ids) {
  const uniqueIds = [...new Set(ids)];
  const users = await tx`
    SELECT id, status FROM users WHERE household_id = ${householdId} AND id = ANY(${uniqueIds}::uuid[])
  `;
  const activeIds = new Set(users.filter(user => user.status === 'approved').map(user => user.id));
  const missing = uniqueIds.filter(id => !activeIds.has(id)).sort();
  check(!missing.length, 400, `User id(s) [${missing.map(id => "'"+id+"'").join(', ')}] are not active members of your household`);
}

async function sharesByExpense(tx, householdId, expenses) {
  if (!expenses.length) return new Map();
  const ids = expenses.map(expense => expense.id);
  const rows = await tx`SELECT expense_id, user_id, share FROM expense_participants
    WHERE household_id = ${householdId} AND expense_id = ANY(${ids}::integer[]) ORDER BY position, user_id`;
  const result = new Map();
  for (const { expense_id, user_id, share } of rows) {
    if (!result.has(expense_id)) result.set(expense_id, []);
    result.get(expense_id).push({ user_id, share });
  }
  return result;
}

async function formatExpenses(tx, householdId, expenses) {
  if (!expenses.length) return [];
  const allShares = await sharesByExpense(tx, householdId, expenses);
  const ids = [...new Set([
    ...expenses.flatMap(expense => [expense.payer_id, expense.created_by_id]),
    ...[...allShares.values()].flatMap(shares => shares.map(share => share.user_id)),
  ])];
  const rows = await tx`SELECT * FROM users WHERE household_id = ${householdId} AND id = ANY(${ids}::uuid[])`;
  const users = new Map(rows.map(user => [user.id, userOut(user)]));
  const resolve = id => users.get(id) ?? {
    id, email: `unclaimed-${id}@unclaimed.internal`, name: 'Unknown member', role: 'member',
    status: 'unclaimed', language: 'en', household_id: householdId, invited: false,
  };
  return expenses.map(expense => {
    const { id, amount, description, category, date, created_at, deleted_at, deleted_by_id } = expense;
    const shares = allShares.get(id) ?? [];
    return { id, amount, description, category, date: dateOnly(date), created_at, deleted_at, deleted_by_id,
      payer: resolve(expense.payer_id), created_by: resolve(expense.created_by_id),
      participants: shares.map(row => resolve(row.user_id)), shares };
  });
}

async function replaceShares(tx, householdId, id, participants) {
  await tx`DELETE FROM expense_participants WHERE household_id = ${householdId} AND expense_id = ${id}`;
  const rows = participants.map(({ user_id, share }, position) => ({
    household_id: householdId, expense_id: id, user_id, share, position,
  }));
  await tx`INSERT INTO expense_participants ${tx(rows)}`;
}

async function purgeExpired(tx, householdId, retentionDays) {
  if (retentionDays <= 0) return;
  const cutoff = new Date(Date.now() - retentionDays * 86400000);
  await tx`DELETE FROM expenses WHERE household_id = ${householdId} AND deleted_at < ${cutoff}`;
  await tx`DELETE FROM settlements WHERE household_id = ${householdId} AND deleted_at < ${cutoff}`;
}

function roundMoney(value) {
  return Number(value.toFixed(2));
}

export function calculateBalances(expenses, shares, settlements, users) {
  const net = new Map();
  const add = (id, value) => net.set(id, (net.get(id) ?? 0) + value);
  for (const expense of expenses) {
    const participants = shares.get(expense.id) ?? [];
    const weight = participants.reduce((total, row) => total + row.share, 0);
    if (weight <= 0) continue;
    add(expense.payer_id, expense.amount);
    for (const row of participants) add(row.user_id, -expense.amount * (row.share / weight));
  }
  for (const row of settlements) {
    add(row.from_user_id, row.amount);
    add(row.to_user_id, -row.amount);
  }
  const names = new Map(users.map(({ id, name }) => [id, name]));
  const sorted = [...net.entries()].sort((left, right) => right[1] - left[1]);
  const balances = sorted.filter(([id, value]) => names.has(id) && Math.abs(value) > epsilon)
    .map(([user_id, value]) => ({ user_id, name: names.get(user_id), net: roundMoney(value) }));
  const creditors = sorted.filter(([, value]) => value > epsilon);
  const debtors = [...net.entries()].filter(([, value]) => value < -epsilon)
    .map(([id, value]) => [id, -value]).sort((left, right) => right[1] - left[1]);
  const settlements_to_make = [];
  let debtorIndex = 0;
  let creditorIndex = 0;
  while (debtorIndex < debtors.length && creditorIndex < creditors.length) {
    const debtor = debtors[debtorIndex];
    const creditor = creditors[creditorIndex];
    const payment = roundMoney(Math.min(debtor[1], creditor[1]));
    if (payment <= epsilon) break;
    if (names.has(debtor[0]) && names.has(creditor[0])) {
      settlements_to_make.push({ from_user_id: debtor[0], from_name: names.get(debtor[0]),
        to_user_id: creditor[0], to_name: names.get(creditor[0]), amount: payment });
    }
    debtor[1] -= payment;
    creditor[1] -= payment;
    if (debtor[1] <= epsilon) debtorIndex++;
    if (creditor[1] <= epsilon) creditorIndex++;
  }
  return { balances, settlements_to_make };
}

function trashRoutes(router, { db, member, admin, table, label, canDelete, forbidden, format }) {
  const path = `/${table}/:id`;
  router.delete(path, member, async c => {
    const id = idParam(c);
    const purge = flag(c, 'purge');
    await householdTransaction(db, c.get('user'), 'household', async (tx, actor) => {
      const householdId = actor.household_id;
      const [row] = await tx`SELECT * FROM ${tx(table)} WHERE household_id = ${householdId} AND id = ${id}`;
      check(row, 404, `${label} not found`);
      if (purge) {
        check(actor.role === 'admin', 403, 'Admin access required');
        check(row.deleted_at !== null, 409, `Delete the ${label.toLowerCase()} before purging it`);
        await tx`DELETE FROM ${tx(table)} WHERE household_id = ${householdId} AND id = ${id}`;
        return;
      }
      check(row.deleted_at === null, 409, `${label} is already deleted`);
      check(actor.role === 'admin' || canDelete(row, actor.id), 403, forbidden);
      await tx`UPDATE ${tx(table)} SET deleted_at = now(), deleted_by_id = ${actor.id}
        WHERE household_id = ${householdId} AND id = ${id}`;
      await invalidateBalance(tx, householdId);
    });
    return c.body(null, 204);
  });

  router.post(`${path}/restore`, admin, async c => {
    const id = idParam(c);
    const result = await householdTransaction(db, c.get('user'), 'admin', async (tx, actor) => {
      const householdId = actor.household_id;
      const [row] = await tx`SELECT * FROM ${tx(table)} WHERE household_id = ${householdId} AND id = ${id}`;
      check(row, 404, `${label} not found`);
      check(row.deleted_at !== null, 409, `${label} is not deleted`);
      const [restored] = await tx`UPDATE ${tx(table)} SET deleted_at = NULL, deleted_by_id = NULL
        WHERE household_id = ${householdId} AND id = ${id} RETURNING *`;
      await invalidateBalance(tx, householdId);
      return format(tx, householdId, restored);
    });
    return c.json(result);
  });
}

export function ledger({ db, auth, push, retentionDays }) {
  const router = new Hono();
  const member = requireUser(db, auth, 'household');
  const active = requireUser(db, auth, 'active');
  const admin = requireUser(db, auth, 'admin');

  router.post('/expenses', active, async c => {
    const input = await body(c, expenseSchema);
    const actor = c.get('user');
    const payerId = input.payer_id ?? actor.id;
    check(input.participant_ids.length === new Set(input.participant_ids).size, 400, 'Each participant can only appear once');
    const result = await householdTransaction(db, actor, 'active', async (tx, user) => {
      const householdId = user.household_id;
      await checkActiveUsers(tx, householdId, [...input.participant_ids, payerId]);
      const [expense] = await tx`INSERT INTO expenses
        (household_id, id, payer_id, created_by_id, amount, description, category, date)
        VALUES (${householdId}, (SELECT COALESCE(max(id), 0) + 1 FROM expenses WHERE household_id = ${householdId}), ${payerId}, ${user.id}, ${input.amount}, ${input.description},
          ${input.category}, COALESCE(${input.date ?? null}::date, current_date)) RETURNING *`;
      await replaceShares(tx, householdId, expense.id, input.participant_ids.map(user_id => ({ user_id, share: 1 })));
      await invalidateBalance(tx, householdId);
      return (await formatExpenses(tx, householdId, [expense]))[0];
    });
    const recipients = await db`SELECT id FROM users WHERE household_id = ${actor.household_id}
      AND status = 'approved' AND id <> ${actor.id}`;
    await push.notify(recipients.map(row => row.id), 'New expense',
      `${actor.name} added “${result.description}” — ${Math.round(result.amount).toLocaleString('en-US')} toman`);
    return c.json(result, 201);
  });

  router.get('/expenses', member, async c => {
    const includeDeleted = flag(c, 'include_deleted');
    const result = await householdTransaction(db, c.get('user'), 'household', async (tx, actor) => {
      const householdId = actor.household_id;
      await purgeExpired(tx, householdId, retentionDays);
      const rows = await tx`SELECT * FROM expenses WHERE household_id = ${householdId}
        AND (${includeDeleted && actor.role === 'admin'} OR deleted_at IS NULL) ORDER BY date DESC, id DESC`;
      return formatExpenses(tx, householdId, rows);
    });
    return c.json(result);
  });

  router.get('/expenses/:id', member, async c => {
    const id = idParam(c);
    const result = await householdTransaction(db, c.get('user'), 'household', async (tx, actor) => {
      const [row] = await tx`SELECT * FROM expenses WHERE household_id = ${actor.household_id}
        AND id = ${id} AND deleted_at IS NULL`;
      check(row, 404, 'Expense not found');
      return (await formatExpenses(tx, actor.household_id, [row]))[0];
    });
    return c.json(result);
  });

  router.patch('/expenses/:id/shares', admin, async c => {
    const id = idParam(c);
    const { participants } = await body(c, sharesSchema);
    const ids = participants.map(row => row.user_id);
    check(ids.length === new Set(ids).size, 400, 'Each participant can only appear once');
    const result = await householdTransaction(db, c.get('user'), 'admin', async (tx, actor) => {
      const householdId = actor.household_id;
      const [row] = await tx`SELECT * FROM expenses WHERE household_id = ${householdId}
        AND id = ${id} AND deleted_at IS NULL`;
      check(row, 404, 'Expense not found');
      await checkActiveUsers(tx, householdId, ids);
      await replaceShares(tx, householdId, id, participants);
      await invalidateBalance(tx, householdId);
      return (await formatExpenses(tx, householdId, [row]))[0];
    });
    return c.json(result);
  });

  router.post('/settlements', member, async c => {
    const input = await body(c, settlementSchema);
    const result = await householdTransaction(db, c.get('user'), 'household', async (tx, actor) => {
      const from = input.from_user_id ?? actor.id;
      const to = input.to_user_id;
      check(from !== to, 400, 'Cannot settle up with yourself');
      check([from, to].includes(actor.id), 403, "You can only log a settlement you're a party to");
      const users = await tx`SELECT id FROM users WHERE household_id = ${actor.household_id}
        AND id IN (${from}, ${to})`;
      check(users.length === 2, 400, 'Both users must be in your household');
      const [row] = await tx`INSERT INTO settlements (household_id, id, from_user_id, to_user_id, amount, date)
        VALUES (${actor.household_id}, (SELECT COALESCE(max(id), 0) + 1 FROM settlements WHERE household_id = ${actor.household_id}),
          ${from}, ${to}, ${input.amount}, COALESCE(${input.date ?? null}::date, current_date))
        RETURNING *`;
      await invalidateBalance(tx, actor.household_id);
      return settlementOut(row);
    });
    return c.json(result, 201);
  });

  router.get('/settlements', member, async c => {
    const actor = c.get('user');
    const rows = await db`SELECT * FROM settlements WHERE household_id = ${actor.household_id}
      AND (${flag(c, 'include_deleted') && actor.role === 'admin'} OR deleted_at IS NULL) ORDER BY date DESC, id DESC`;
    return c.json(rows.map(settlementOut));
  });

  trashRoutes(router, { db, member, admin, table: 'expenses', label: 'Expense',
    canDelete: (row, actorId) => row.payer_id === actorId,
    forbidden: 'Only the payer or an admin can delete this expense',
    format: async (tx, householdId, row) => (await formatExpenses(tx, householdId, [row]))[0] });
  trashRoutes(router, { db, member, admin, table: 'settlements', label: 'Settlement',
    canDelete: (row, actorId) => [row.from_user_id, row.to_user_id].includes(actorId),
    forbidden: 'Only a party to this settlement or an admin can delete it',
    format: (_tx, _householdId, row) => settlementOut(row) });

  router.get('/balances', member, async c => {
    const summary = await householdTransaction(db, c.get('user'), 'household', async (tx, actor) => {
      const householdId = actor.household_id;
      await purgeExpired(tx, householdId, retentionDays);
      const [cached] = await tx`SELECT payload FROM balance_cache WHERE household_id = ${householdId}`;
      if (cached) return cached.payload;
      const expenses = await tx`SELECT id, payer_id, amount FROM expenses WHERE household_id = ${householdId}
        AND deleted_at IS NULL ORDER BY id`;
      const shares = await sharesByExpense(tx, householdId, expenses);
      const settlements = await tx`SELECT * FROM settlements WHERE household_id = ${householdId}
        AND deleted_at IS NULL ORDER BY id`;
      const users = await tx`SELECT id, name FROM users WHERE household_id = ${householdId}`;
      const result = calculateBalances(expenses, shares, settlements, users);
      await tx`INSERT INTO balance_cache (household_id, payload) VALUES (${householdId}, ${tx.json(result)})`;
      return result;
    });
    return c.json(summary);
  });

  return router;
}
