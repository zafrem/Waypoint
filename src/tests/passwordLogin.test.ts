import test from 'node:test';
import assert from 'node:assert';
import { existsSync, unlinkSync } from 'fs';
import { closeDb, getDb } from '../db/index.js';
import { setupTestDb, teardownTestDb } from './helpers.js';
import { bootstrapAdmin } from '../db/bootstrap.js';
import { USER_IDS, ORG_IDS } from '../db/seed.js';
import { createUser } from '../models/user.js';
import { exportToJson, importFromJson } from '../db/json-data.js';
import { hasPassword, mustChangePassword, setUserPassword, verifyPassword, getPasswordHash, resetLoginThrottle } from '../services/password.js';
import { createWebServer } from '../web/index.js';

const form = { 'content-type': 'application/x-www-form-urlencoded' };
const body = (f: Record<string, string>) => new URLSearchParams(f).toString();
const cookieOf = (res: { headers: Record<string, unknown> }) =>
  String(([] as string[]).concat(res.headers['set-cookie'] as string[]).find((c) => c.startsWith('waypoint_session=')) ?? '').split(';')[0];

test('Password login for admins', async (t) => {
  setupTestDb();
  const server = await createWebServer();
  const login = (email: string, password = '', ip?: string) =>
    server.inject({ method: 'POST', url: '/auth/login', headers: form, payload: body({ email, password }), remoteAddress: ip });

  await t.test('hashes are salted scrypt and verify', async () => {
    const h = getPasswordHash(USER_IDS.ADMIN)!;
    assert.match(h, /^scrypt\$/);
    assert.strictEqual(await verifyPassword('password', h), true);
    assert.strictEqual(await verifyPassword('nope', h), false);
    assert.strictEqual(await verifyPassword('x', null), false);
  });

  await t.test('admins need the right password; other users sign in by email until they get a password', async () => {
    assert.strictEqual((await login('admin@acme.com')).statusCode, 401);
    assert.strictEqual((await login('admin@acme.com', 'wrong', '10.0.0.1')).statusCode, 401);
    const ok = await login('admin@acme.com', 'password');
    assert.strictEqual(ok.statusCode, 302);
    assert.ok(cookieOf(ok));

    assert.strictEqual((await login('jane.smith@acme.com')).statusCode, 302, 'non-admin without a password');
    const jane = getUserJane();
    setUserPassword(jane, 'a-long-password-1');
    assert.strictEqual((await login('jane.smith@acme.com')).statusCode, 401, 'once set, a password is required');
    assert.strictEqual((await login('jane.smith@acme.com', 'a-long-password-1')).statusCode, 302);
  });

  await t.test('an admin without a password cannot sign in', async () => {
    createUser({ orgId: ORG_IDS.ACME_CORP, name: 'No Pass', email: 'nopass@acme.com', isAdmin: true });
    assert.strictEqual((await login('nopass@acme.com')).statusCode, 401);
    assert.strictEqual((await login('nopass@acme.com', 'password')).statusCode, 401);
  });

  await t.test('repeated failures are throttled', async () => {
    for (let i = 0; i < 5; i++) assert.strictEqual((await login('admin@acme.com', 'bad' + i, '10.0.0.9')).statusCode, 401);
    assert.strictEqual((await login('admin@acme.com', 'password', '10.0.0.9')).statusCode, 429);
  });

  resetLoginThrottle();
  await t.test('import keeps existing passwords and refuses files that would lock admins out', async () => {
    const exp = exportToJson();
    assert.ok(!JSON.stringify(exp).includes('scrypt$'), 'exports carry no hashes');
    importFromJson(exp);
    assert.ok(hasPassword(USER_IDS.ADMIN), 'password survives import');

    const admin = await server.inject({ method: 'POST', url: '/auth/login', headers: { ...form, 'x-forwarded-for': '1' }, payload: body({ email: 'admin@acme.com', password: 'password' }), remoteAddress: '10.0.0.77' });
    const cookie = cookieOf(admin);
    const noPassAdmins = { ...exp, data: { ...exp.data, users: exp.data.users.map((u) => ({ ...u, isAdmin: u.email === 'nopass@acme.com' })) } };
    const res = await server.inject({
      method: 'POST', url: '/settings/import', headers: { cookie, 'content-type': 'application/json' }, payload: JSON.stringify(noPassAdmins),
    });
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.json().error, /no admin that currently has a password/);
  });

  await server.close();
  teardownTestDb();
});

function getUserJane(): string {
  return USER_IDS.JANE_SMITH;
}

test('Default admin / password must be changed at first login', async (t) => {
  const DB = './waypoint-default-admin-test.db';
  process.env.WAYPOINT_DB_PATH = DB;
  if (existsSync(DB)) unlinkSync(DB);
  closeDb();
  getDb();
  bootstrapAdmin({});
  const server = await createWebServer();

  const signIn = async () => {
    const res = await server.inject({ method: 'POST', url: '/auth/login', headers: form, payload: body({ email: 'admin', password: 'password' }) });
    assert.strictEqual(res.statusCode, 302);
    return cookieOf(res);
  };
  const change = (cookie: string, fields: Record<string, string>) =>
    server.inject({ method: 'POST', url: '/auth/change-password', headers: { ...form, cookie }, payload: body(fields) });

  await t.test('the default login works but everything else redirects to change-password', async () => {
    const cookie = await signIn();
    for (const url of ['/', '/settings', '/organizations']) {
      const res = await server.inject({ method: 'GET', url, headers: { cookie } });
      assert.strictEqual(res.statusCode, 302, url);
      assert.strictEqual(res.headers.location, '/auth/change-password', url);
    }
    const page = await server.inject({ method: 'GET', url: '/auth/change-password', headers: { cookie } });
    assert.strictEqual(page.statusCode, 200);
    assert.match(page.body, /must set a new password/);
  });

  await t.test('weak, default, mismatched or wrong-current passwords are rejected', async () => {
    const cookie = await signIn();
    const adminId = (getDb().prepare("SELECT id FROM users WHERE email = 'admin'").get() as { id: string }).id;
    for (const f of [
      { currentPassword: 'password', newPassword: 'short', confirmPassword: 'short' },
      { currentPassword: 'password', newPassword: 'password', confirmPassword: 'password' },
      { currentPassword: 'password', newPassword: 'a-long-password-1', confirmPassword: 'different-long-1' },
      { currentPassword: 'wrong-current', newPassword: 'a-long-password-1', confirmPassword: 'a-long-password-1' },
    ]) {
      assert.strictEqual((await change(cookie, f)).statusCode, 400);
    }
    assert.strictEqual(mustChangePassword(adminId), true);
  });

  resetLoginThrottle();
  await t.test('changing the password unlocks the app and retires the default', async () => {
    const cookie = await signIn();
    const res = await change(cookie, { currentPassword: 'password', newPassword: 'a-long-password-1', confirmPassword: 'a-long-password-1' });
    assert.strictEqual(res.statusCode, 302);
    const home = await server.inject({ method: 'GET', url: '/', headers: { cookie } });
    assert.notStrictEqual(home.headers.location, '/auth/change-password');

    const old = await server.inject({ method: 'POST', url: '/auth/login', headers: form, payload: body({ email: 'admin', password: 'password' }) });
    assert.strictEqual(old.statusCode, 401);
    const fresh = await server.inject({ method: 'POST', url: '/auth/login', headers: form, payload: body({ email: 'admin', password: 'a-long-password-1' }) });
    assert.strictEqual(fresh.statusCode, 302);
  });

  await server.close();
  closeDb();
  for (const ext of ['', '-wal', '-shm']) if (existsSync(DB + ext)) unlinkSync(DB + ext);
});
