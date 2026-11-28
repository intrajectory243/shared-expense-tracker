import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const householdRevisions = new Set([
  '7d3f0c9a1b52', 'b3e7291caa04', 'c4a8f1e9b3d2', 'e1f2a3b4c5d6',
]);

export async function readLegacyBackup(bytes) {
  const folder = await mkdtemp(join(tmpdir(), 'halves-restore-'));
  let database;
  try {
    const path = join(folder, 'backup.db');
    await writeFile(path, bytes, { mode: 0o600 });
    database = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    database.exec('PRAGMA trusted_schema = OFF');
    const integrity = database.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0].quick_check !== 'ok') throw new Error('Invalid SQLite backup');
    const revision = database.prepare('SELECT version_num FROM alembic_version').get()?.version_num;
    if (!householdRevisions.has(revision)) throw new Error('Unrecognized household backup');
    const rows = table => database.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
    const expenses = rows('expenses');
    const settlements = rows('settlements');
    const participants = database.prepare('SELECT * FROM expense_participants ORDER BY expense_id, user_id').all();
    const table = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'categories'").get();
    const categories = table ? rows('categories') : [];
    return { version: 1, expenses, settlements, expense_participants: participants, categories };
  } finally {
    database?.close();
    await rm(folder, { recursive: true, force: true });
  }
}
