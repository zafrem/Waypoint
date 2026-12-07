import test from 'node:test';
import assert from 'node:assert';
import { setupTestDb, teardownTestDb } from './helpers.js';
import { ORG_IDS, USER_IDS } from '../db/seed.js';
import { getAllOrganizations, getOrganizationById } from '../models/organization.js';
import { createSession } from '../models/webSession.js';
import { createWebServer } from '../web/index.js';

test('Organization creation and deletion', async (t) => {
  setupTestDb();
  delete process.env.WAYPOINT_ALLOW_REMOTE_ORG_MANAGEMENT;
  const server = await createWebServer();
  const post = (url: string, payload = '', extra: Record<string, string> = {}, remoteAddress = '127.0.0.1', userId = USER_IDS.ADMIN) =>
    server.inject({
      method: 'POST', url, payload, remoteAddress,
      headers: {
        cookie: `waypoint_session=${createSession(userId).token}`,
        'content-type': 'application/x-www-form-urlencoded',
        ...extra,
      },
    });
  const find = (name: string) => getAllOrganizations().find((o) => o.name === name);

  await t.test('local admins can create and delete', async () => {
    const res = await post('/organizations', `name=Lab&parentId=${ORG_IDS.ACME_CORP}&isAi=1`);
    assert.strictEqual(res.statusCode, 302);
    const lab = find('Lab')!;
    assert.deepStrictEqual([lab.parentId, lab.isAi], [ORG_IDS.ACME_CORP, true]);
    assert.strictEqual((await post(`/organizations/${lab.id}/delete`)).headers.location, '/organizations');
    assert.strictEqual(find('Lab'), undefined);
  });

  await t.test('organizations with contents are not deleted', async () => {
    const res = await post(`/organizations/${ORG_IDS.ENGINEERING}/delete`);
    assert.match(decodeURIComponent(String(res.headers.location)), /sub-organization.*user.*first/);
    assert.ok(getOrganizationById(ORG_IDS.ENGINEERING));
  });

  await t.test('non-admins cannot', async () => {
    assert.strictEqual((await post('/organizations', 'name=Nope', {}, '127.0.0.1', USER_IDS.JANE_SMITH)).statusCode, 403);
  });

  await t.test('external access is refused by default: network, public host name, or proxy', async () => {
    for (const [extra, ip] of [
      [{}, '192.168.0.10'],
      [{ host: 'waypoint.example.com' }, '127.0.0.1'],
      [{ 'x-forwarded-for': '203.0.113.9' }, '127.0.0.1'],
    ] as Array<[Record<string, string>, string]>) {
      assert.strictEqual((await post('/organizations', 'name=Remote', extra, ip)).statusCode, 403);
      assert.strictEqual((await post(`/organizations/${ORG_IDS.ACME_CORP}/delete`, '', extra, ip)).statusCode, 403);
    }
    const unit = await post(`/workspaces/${ORG_IDS.ACME_CORP}/units`, '{"name":"Remote"}', { 'content-type': 'application/json' }, '10.0.0.2');
    assert.strictEqual(unit.statusCode, 403);
    assert.match(unit.json().error, /disabled for remote access/);
    assert.strictEqual(find('Remote'), undefined);
  });

  await t.test('and allowed when the server enables it', async () => {
    process.env.WAYPOINT_ALLOW_REMOTE_ORG_MANAGEMENT = 'true';
    assert.strictEqual((await post('/organizations', 'name=Remote', {}, '192.168.0.10')).statusCode, 302);
    assert.ok(find('Remote'));
    delete process.env.WAYPOINT_ALLOW_REMOTE_ORG_MANAGEMENT;
  });

  await server.close();
  teardownTestDb();
});
