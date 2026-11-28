import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { hash } from 'bcryptjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import postgres from 'postgres';
import { createApp } from '../app.js';
import { migrate } from '../db.js';
import { readLegacyBackup } from '../legacy-backup.js';
import { pushService } from '../push.js';

const url = process.env.TEST_DATABASE_URL;
const schema = 'halves_test_' + crypto.randomUUID().replaceAll('-', '');
let adminDb;
let db;
let app;
const password = randomBytes(24).toString('base64url');
const config = {
  secret: randomBytes(32).toString('base64url'), tokenMinutes: 5, algorithm: 'HS256',
  bootstrapAdmin: true, retentionDays: 30,
};

before(async () => {
  assert.ok(url, 'Set TEST_DATABASE_URL to an expendable PostgreSQL database');
  adminDb = postgres(url, { onnotice: () => {} });
  await adminDb`CREATE SCHEMA ${adminDb(schema)}`;
  db = postgres(url, { connection: { search_path: schema, timezone: 'UTC' }, onnotice: () => {} });
  await migrate(db);
  await migrate(db);
  const push = pushService(db, { contact: 'mailto:test@example.com', extraHosts: [] });
  app = createApp({ db, push, legacyBackup: readLegacyBackup, version: 'test', config });
});

after(async () => {
  await db?.end();
  if (adminDb) {
    await adminDb`DROP SCHEMA IF EXISTS ${adminDb(schema)} CASCADE`;
    await adminDb.end();
  }
});

function request(path, { method = 'GET', token, data } = {}) {
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  let body = data;
  if (data && !(data instanceof FormData) && !(data instanceof URLSearchParams)) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(data);
  }
  return app.request(path, { method, headers, body });
}

async function expectStatus(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  return response;
}

async function signup(address, household) {
  const result = await request('/auth/signup', { method: 'POST',
    data: { email: address, password, name: address.split('@')[0], ...household } });
  return (await expectStatus(result, 201)).json();
}

async function login(username) {
  const result = await request('/auth/login', {
    method: 'POST', data: new URLSearchParams({ username, password }),
  });
  return (await (await expectStatus(result, 200)).json()).access_token;
}

async function makeHousehold(address) {
  const user = await signup(address, { household_name: address.split('@')[0] + ' household' });
  assert.equal(user.status, 'approved');
  return { ...user, token: await login(address) };
}

async function makeExpense(actor, details = {}) {
  const response = await request('/expenses', { method: 'POST', token: actor.token, data: {
    description: 'Groceries', amount: 120, participant_ids: [actor.id], ...details,
  }});
  return (await expectStatus(response, 201)).json();
}

function restore(actor, file, filename) {
  const data = new FormData();
  data.append('file', file, filename);
  return request(`/households/${actor.household_id}/restore`, { method: 'POST', token: actor.token, data });
}

test('membership, ledger, categories and PostgreSQL household isolation', async () => {
  assert.equal((await request('/health')).status, 200);
  const owner = await makeHousehold('owner@example.com');
  const other = await makeHousehold('separate@example.com');
  const member = await signup('member@example.com', { household_id: owner.household_id });
  const memberToken = await login(member.email);
  assert.equal(member.status, 'pending');
  await expectStatus(await request('/expenses', { token: memberToken }), 403);
  await expectStatus(await request(`/users/${member.id}/approve`, {
    method: 'PATCH', token: owner.token, data: {},
  }), 200);
  await expectStatus(await request(`/users/${owner.id}`, {
    method: 'PATCH', token: owner.token, data: { role: 'member' },
  }), 400);
  const result = await makeExpense(owner, {
    category: 'Groceries', date: '2024-01-02', participant_ids: [owner.id, member.id],
  });
  assert.equal(result.date, '2024-01-02');
  assert.equal(result.payer.id, owner.id);
  assert.deepEqual(result.shares.map(share => share.user_id), [owner.id, member.id]);

  const own = await makeExpense(other, { description: 'Separate' });
  assert.equal(own.id, result.id);
  const outsiders = await (await request('/expenses', { token: other.token })).json();
  assert.deepEqual(outsiders.map(row => row.description), ['Separate']);
  await expectStatus(await request('/expenses', { method: 'POST', token: other.token,
    data: { amount: 1, description: 'Cross-household', participant_ids: [owner.id] } }), 400);
  await expectStatus(await request(`/households/${owner.household_id}/export`, { token: other.token }), 403);

  await expectStatus(await request(`/expenses/${result.id}/shares`, { method: 'PATCH', token: owner.token,
    data: { participants: [{ user_id: owner.id, share: 1 }, { user_id: member.id, share: 3 }] } }), 200);
  const getBalances = async () => (await (await expectStatus(await request('/balances', { token: owner.token }), 200)).json()).balances;
  assert.deepEqual((await getBalances()).map(row => row.net), [90, -90]);
  await expectStatus(await request('/settlements', { method: 'POST', token: memberToken,
    data: { to_user_id: owner.id, amount: 30, date: '2024-01-03' } }), 201);
  assert.deepEqual((await getBalances()).map(row => row.net), [60, -60]);

  const categories = await (await request('/categories', { token: owner.token })).json();
  const groceries = categories.find(row => row.name === 'Groceries');
  assert.equal(groceries.usage, 1);
  await expectStatus(await request(`/categories/${groceries.id}`, { method: 'PATCH', token: owner.token,
    data: { name: 'Food' } }), 200);
  const updated = await (await request(`/expenses/${result.id}`, { token: owner.token })).json();
  assert.equal(updated.category, 'Food');
  await expectStatus(await request(`/expenses/${result.id}`, { method: 'DELETE', token: owner.token }), 204);
  assert.deepEqual(await (await request('/expenses?include_deleted=true', { token: memberToken })).json(), []);
  await expectStatus(await request(`/expenses/${result.id}/restore`, { method: 'POST', token: owner.token }), 200);

  const invite = await (await expectStatus(await request('/users/invite', { method: 'POST', token: owner.token,
    data: { name: 'Invited', email: 'invite@example.com' } }), 201)).json();
  assert.equal(invite.user.invited, true);
  const accept = () => request('/auth/accept-invite', { method: 'POST', data: { token: invite.invite_token, password } });
  await expectStatus(await accept(), 200);
  await expectStatus(await accept(), 404);
  const key = await (await expectStatus(await request('/push/vapid-public-key', { token: owner.token }), 200)).json();
  assert.equal(typeof key.public_key, 'string');
});

test('JSON export restores atomically and preserves local record IDs', async () => {
  const source = await makeHousehold('source@example.com');
  const target = await makeHousehold('target@example.com');
  const expense = await makeExpense(source, { description: 'Already in export' });
  await makeExpense(target, { description: 'Before restore' });
  const response = await expectStatus(await request(`/households/${source.household_id}/export`, { token: source.token }), 200);
  assert.match(response.headers.get('content-disposition'), /\.json"/);
  const backup = await response.json();
  const invalid = { ...backup, expense_participants: [{ ...backup.expense_participants[0], expense_id: 999 }] };
  await expectStatus(await restore(target, new Blob([JSON.stringify(invalid)]), 'bad.json'), 400);
  let rows = await (await request('/expenses', { token: target.token })).json();
  assert.equal(rows[0].description, 'Before restore');
  await expectStatus(await restore(target, new Blob([JSON.stringify(backup)]), 'good.json'), 200);
  rows = await (await request('/expenses', { token: target.token })).json();
  assert.equal(rows[0].description, 'Already in export');
  assert.equal(rows[0].id, expense.id);
  assert.equal(rows[0].payer.name, 'Unknown member');
  assert.equal((await makeExpense(target)).id, expense.id + 1);
});

test('accepts a SQLite snapshot from the previous backend', async () => {
  const actor = await makeHousehold('legacy@example.com');
  const directory = await mkdtemp(join(tmpdir(), 'halves-test-'));
  const path = join(directory, 'legacy.db');
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE alembic_version(version_num text);
      INSERT INTO alembic_version VALUES ('c4a8f1e9b3d2');
      CREATE TABLE expenses(id int, payer_id text, created_by_id text, amount real,
        description text, category text, date text, created_at text);
      CREATE TABLE settlements(id int, from_user_id text, to_user_id text, amount real, date text, created_at text);
      CREATE TABLE expense_participants(expense_id int, user_id text, share real);
    `);
    legacy.prepare("INSERT INTO expenses VALUES (7, ?, ?, 120, 'Legacy', 'Rent', '2024-01-02', '2024-01-02 00:00:00')")
      .run(actor.id, actor.id);
    legacy.prepare('INSERT INTO expense_participants VALUES (7, ?, 1)').run(actor.id);
    legacy.close();
    await expectStatus(await restore(actor, new Blob([await readFile(path)]), 'legacy.db'), 200);
    const rows = await (await request('/expenses', { token: actor.token })).json();
    assert.equal(rows[0].id, 7);
    assert.equal(rows[0].description, 'Legacy');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('sign-in accepts the existing bcrypt hash and HMAC token format', async () => {
  const email = 'existing@example.com';
  const id = '723236fa-6cc3-4d9c-9356-c6927f56ac90';
  // Existing users have bcrypt hashes and JWTs without a password-version claim.
  const passwordHash = await hash(password, 4);
  await db`INSERT INTO users (id, email, password_hash, name, role, status)
    VALUES (${id}, ${email}, ${passwordHash}, 'Existing', 'member', 'pending')`;
  const current = await login(email);
  const encoded = new TextEncoder();
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: email, exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
  const unsigned = header + '.' + payload;
  const key = await crypto.subtle.importKey('raw', encoded.encode(config.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoded.encode(unsigned));
  const legacy = unsigned + '.' + Buffer.from(signature).toString('base64url');
  for (const token of [current, legacy]) {
    const response = await expectStatus(await request('/auth/me', { token }), 200);
    assert.equal((await response.json()).id, id);
  }
});

test('sign-in is independent of verification and password reset requires a verified address', async () => {
  const sent = [];
  const mailApp = createApp({
    db, config, version: 'test', push: { notify: async () => {} },
    mail: { send: async message => { sent.push(message); } },
  });
  const run = (path, { method = 'POST', data, token } = {}) => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    if (data && !(data instanceof URLSearchParams)) headers['Content-Type'] = 'application/json';
    return mailApp.request(path, { method, headers,
      body: data instanceof URLSearchParams ? data : JSON.stringify(data) });
  };
  const email = 'recover@example.com';
  const newPassword = randomBytes(24).toString('base64url');
  const signIn = (username, plainPassword = password) => run('/auth/login', {
    data: new URLSearchParams({ username, password: plainPassword }),
  });
  const sendReset = address => run('/auth/forgot-password', { data: { email: address } });
  const requestVerification = token => run('/auth/request-email-verification', { token });
  const verify = (token, plainPassword = password) => run('/auth/verify-email', { data: { token, password: plainPassword } });
  const reset = token => run('/auth/reset-password', { data: { token, password: newPassword } });
  const getMe = token => run('/auth/me', { method: 'GET', token });

  const signup = await expectStatus(await run('/auth/signup', {
    data: { name: 'Recover', household_name: 'Recovery household', language: 'fa', email, password },
  }), 201);
  const { id } = await signup.json();
  const { access_token: originalToken } = await (await expectStatus(await signIn(email), 200)).json();
  assert.equal((await (await getMe(originalToken)).json()).email_verified, false);
  await expectStatus(await sendReset(email), 204);
  await expectStatus(await sendReset('unknown@example.com'), 204);
  assert.equal(sent.length, 0);

  await expectStatus(await requestVerification(), 401);
  await expectStatus(await requestVerification(originalToken), 204);
  await expectStatus(await requestVerification(originalToken), 204);
  assert.equal(sent.length, 1);
  const message = sent[0];
  assert.equal(message.to, email);
  assert.equal(message.language, 'fa');
  assert.equal(message.purpose, 'verify');
  assert.equal(message.lifetimeHours, 24);
  const [stored] = await db`SELECT token_hash FROM auth_email_tokens WHERE user_id = ${id}`;
  assert.notEqual(stored.token_hash, message.token);
  await expectStatus(await verify(message.token, randomBytes(24).toString('base64url')), 400);
  await expectStatus(await reset(message.token), 400);
  await expectStatus(await verify(message.token), 204);
  await expectStatus(await verify(message.token), 400);
  assert.equal((await (await getMe(originalToken)).json()).email_verified, true);

  await expectStatus(await sendReset(email), 204);
  await expectStatus(await sendReset(email), 204);
  assert.equal(sent.length, 2);
  const oldReset = sent[1];
  assert.equal(oldReset.purpose, 'reset');
  assert.equal(oldReset.lifetimeHours, 1);
  await db`UPDATE auth_email_tokens SET expires_at = now() - interval '1 minute',
    sent_at = now() - interval '2 minutes' WHERE user_id = ${id} AND purpose = 'reset'`;
  await expectStatus(await reset(oldReset.token), 400);
  await expectStatus(await sendReset(email), 204);
  assert.equal(sent.length, 3);
  const newReset = sent[2].token;
  await expectStatus(await verify(newReset), 400);
  await expectStatus(await reset(newReset), 204);
  await expectStatus(await reset(newReset), 400);
  await expectStatus(await getMe(originalToken), 401);
  await expectStatus(await signIn(email), 401);
  const { access_token: updatedToken } = await (await expectStatus(await signIn(email, newPassword), 200)).json();

  const invitedEmail = 'recover-invite@example.com';
  const invite = await (await expectStatus(await run('/users/invite', {
    token: updatedToken, data: { email: invitedEmail, name: 'Invited' },
  }), 201)).json();
  await expectStatus(await run('/auth/accept-invite', { data: { token: invite.invite_token, password } }), 200);
  await expectStatus(await signIn(invitedEmail), 200);
  await expectStatus(await sendReset(invitedEmail), 204);
  await expectStatus(await signIn('existing@example.com'), 200);
  await expectStatus(await sendReset('existing@example.com'), 204);
  assert.equal(sent.length, 3);
});
