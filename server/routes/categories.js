import { Hono } from 'hono';
import { z } from 'zod';
import { householdTransaction, requireUser } from '../auth.js';
import { body, check, idParam } from '../http.js';

const names = {
  en: ['Rent', 'Groceries', 'Utilities', 'Household', 'Eating out', 'Transport', 'Other'],
  fa: ['اجاره', 'خواروبار', 'آب و برق', 'خانه', 'رستوران', 'حمل‌ونقل', 'سایر'],
};
const input = z.object({ name: z.string().min(1).max(60) });

async function list(tx, householdId) {
  return tx`SELECT categories.id, categories.name, COALESCE(expense_usage.total, 0) AS usage
    FROM categories LEFT JOIN (
      SELECT category, count(*)::integer AS total FROM expenses WHERE household_id = ${householdId} GROUP BY category
    ) AS expense_usage ON expense_usage.category = categories.name
    WHERE categories.household_id = ${householdId} ORDER BY categories.id`;
}

function checkedName(value, others) {
  const name = value.trim();
  check(name, 400, 'Name the category first.');
  check(!others.some(row => row.name.toLowerCase() === name.toLowerCase()), 400, 'That one already exists.');
  return name;
}

export function categories({ db, auth }) {
  const router = new Hono();
  const member = requireUser(db, auth, 'household');
  const active = requireUser(db, auth, 'active');

  router.get('/categories', member, async c => {
    const result = await householdTransaction(db, c.get('user'), 'household', async (tx, actor) => {
      const householdId = actor.household_id;
      const rows = await list(tx, householdId);
      if (rows.length) return rows;
      const defaults = names[actor.language].map((name, index) => ({ household_id: householdId, id: index + 1, name }));
      await tx`INSERT INTO categories ${tx(defaults)}`;
      return list(tx, householdId);
    });
    return c.json(result);
  });

  router.post('/categories', active, async c => {
    const payload = await body(c, input);
    const result = await householdTransaction(db, c.get('user'), 'active', async (tx, actor) => {
      const rows = await list(tx, actor.household_id);
      const name = checkedName(payload.name, rows);
      const id = (rows.at(-1)?.id ?? 0) + 1;
      await tx`INSERT INTO categories (household_id, id, name) VALUES (${actor.household_id}, ${id}, ${name})`;
      return { id, name, usage: 0 };
    });
    return c.json(result, 201);
  });

  router.patch('/categories/:id', active, async c => {
    const id = idParam(c);
    const payload = await body(c, input);
    const result = await householdTransaction(db, c.get('user'), 'active', async (tx, actor) => {
      const householdId = actor.household_id;
      const rows = await list(tx, householdId);
      const category = rows.find(row => row.id === id);
      check(category, 404, 'Category not found');
      const name = checkedName(payload.name, rows.filter(row => row.id !== id));
      if (name !== category.name) {
        await tx`UPDATE categories SET name = ${name} WHERE household_id = ${householdId} AND id = ${id}`;
        await tx`UPDATE expenses SET category = ${name} WHERE household_id = ${householdId} AND category = ${category.name}`;
      }
      return (await list(tx, householdId)).find(row => row.id === id);
    });
    return c.json(result);
  });

  router.delete('/categories/:id', active, async c => {
    const id = idParam(c);
    await householdTransaction(db, c.get('user'), 'active', async (tx, actor) => {
      const rows = await list(tx, actor.household_id);
      const category = rows.find(row => row.id === id);
      check(category, 404, 'Category not found');
      check(!category.usage, 400, `${category.name} is still on ${category.usage} expense${category.usage === 1 ? '' : 's'}.`);
      check(rows.length > 1, 400, 'Keep at least one category.');
      await tx`DELETE FROM categories WHERE household_id = ${actor.household_id} AND id = ${id}`;
    });
    return c.body(null, 204);
  });
  return router;
}
