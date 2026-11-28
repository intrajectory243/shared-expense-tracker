import { readFile, readdir } from 'node:fs/promises';
import postgres from 'postgres';

export function connect(url) {
  if (!url || !/^postgres(?:ql)?:\/\//.test(url)) {
    throw new Error('Set DATABASE_URL to a PostgreSQL connection URL');
  }
  return postgres(url, { connection: { timezone: 'UTC' } });
}

export async function migrate(db) {
  const directory = new URL('./migrations/', import.meta.url);
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  await db.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(287164391)`;
    await tx`CREATE TABLE IF NOT EXISTS halves_migrations (name text PRIMARY KEY)`;
    const applied = new Set((await tx`SELECT name FROM halves_migrations`).map(row => row.name));
    for (const file of files) {
      if (applied.has(file)) continue;
      await tx.unsafe(await readFile(new URL(file, directory), 'utf8'));
      await tx`INSERT INTO halves_migrations (name) VALUES (${file})`;
    }
  });
}

export async function lockHousehold(tx, householdId) {
  const [household] = await tx`SELECT * FROM households WHERE id = ${householdId} FOR UPDATE`;
  return household;
}

export async function invalidateBalance(tx, householdId) {
  await tx`DELETE FROM balance_cache WHERE household_id = ${householdId}`;
}
