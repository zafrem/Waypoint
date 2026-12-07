import test from 'node:test';
import assert from 'node:assert';
import { setupTestDb, teardownTestDb } from './helpers.js';
import { ORG_IDS, USER_IDS } from '../db/seed.js';
import {
  addTemplate, applyTemplate, createFromTemplate, listTemplates, saveOrganizationAsTemplate,
} from '../services/orgTemplates.js';
import { getAllOrganizations, getChildOrganizations, getOrganizationById, updateOrganization } from '../models/organization.js';
import { exportToJson, importFromJson } from '../db/json-data.js';
import { createSession } from '../models/webSession.js';
import { createWebServer } from '../web/index.js';

const cookie = (userId: string) => ({ cookie: `waypoint_session=${createSession(userId).token}` });

test('Organization templates and the agents workspace', async (t) => {
  setupTestDb();

  await t.test('save an organization tree and create a copy from it', () => {
    updateOrganization(ORG_IDS.ENGINEERING, { isAi: true });
    const saved = saveOrganizationAsTemplate(ORG_IDS.ENGINEERING, 'Eng setup', true);
    const copy = createFromTemplate(saved.id, ORG_IDS.ACME_CORP, 'Engineering Copy');
    const source = getOrganizationById(ORG_IDS.ENGINEERING)!;
    assert.strictEqual(copy.name, 'Engineering Copy');
    assert.strictEqual(copy.aiGuidelines, source.aiGuidelines);
    assert.strictEqual(copy.isAi, true);
    assert.deepStrictEqual(
      getChildOrganizations(copy.id).map((o) => o.name),
      getChildOrganizations(ORG_IDS.ENGINEERING).map((o) => o.name)
    );
    assert.throws(() => saveOrganizationAsTemplate(ORG_IDS.PRODUCT, 'Eng setup', false), /already exists/);
  });

  await t.test('loading into an existing organization keeps its name, adds children, never re-enables MCP', () => {
    updateOrganization(ORG_IDS.SALES, { mcpDisabled: true });
    const name = getOrganizationById(ORG_IDS.SALES)!.name;
    const before = getChildOrganizations(ORG_IDS.SALES).length;
    const template = listTemplates()[0];
    const result = applyTemplate(template.id, ORG_IDS.SALES);
    assert.strictEqual(result.name, name);
    assert.strictEqual(result.mcpDisabled, true);
    assert.strictEqual(result.isAi, true);
    const added = getChildOrganizations(ORG_IDS.SALES).length;
    assert.ok(added > before);
    applyTemplate(template.id, ORG_IDS.SALES);
    assert.strictEqual(getChildOrganizations(ORG_IDS.SALES).length, added, 'loading twice adds nothing');
  });

  await t.test('invalid files are rejected before anything is created', () => {
    const count = getAllOrganizations().length;
    assert.throws(() => addTemplate('hello: world'), /Not a valid/);
    assert.throws(
      () => addTemplate('waypoint_template: 1\nname: Bad\norganization:\n  name: A\n  children:\n    - name: B\n      standards:\n        nope:\n          - name: x\n'),
      /Unknown standard type/
    );
    assert.strictEqual(getAllOrganizations().length, count);
  });

  await t.test('templates survive a data export and import', () => {
    const data = exportToJson();
    importFromJson(data);
    assert.deepStrictEqual(listTemplates().map((x) => x.name), ['Eng setup']);
  });

  await t.test('pages render, are admin-only, and save, download and load work over HTTP', async () => {
    const server = await createWebServer();
    const get = (url: string, userId = USER_IDS.ADMIN) => server.inject({ method: 'GET', url, headers: cookie(userId) });
    try {
      assert.strictEqual((await get('/templates', USER_IDS.JANE_SMITH)).statusCode, 403);
      assert.strictEqual((await get('/agents', USER_IDS.JANE_SMITH)).statusCode, 403);

      process.env.WAYPOINT_AGENTS_ENABLED = 'true';
      const agents = await get('/agents');
      assert.match(agents.body, /id="agent-picker"/);
      assert.match(agents.body, /Engineering Department/);

      const save = await server.inject({
        method: 'POST', url: `/organizations/${ORG_IDS.PRODUCT}/template`,
        headers: { ...cookie(USER_IDS.ADMIN), 'content-type': 'application/x-www-form-urlencoded' }, payload: 'name=Product',
      });
      assert.match(String(save.headers.location), /success=/);
      assert.match((await get('/templates')).body, /Product/);

      const id = listTemplates().find((x) => x.name === 'Product')!.id;
      const file = await get(`/templates/${id}/download`);
      assert.match(String(file.headers['content-disposition']), /product\.waypoint\.yaml/);
      const upload = await server.inject({
        method: 'POST', url: '/templates/upload',
        headers: { ...cookie(USER_IDS.ADMIN), 'content-type': 'application/json' },
        payload: JSON.stringify({ content: file.body.replace('name: Product', 'name: Product again') }),
      });
      assert.strictEqual(upload.statusCode, 200);
    } finally {
      delete process.env.WAYPOINT_AGENTS_ENABLED;
      await server.close();
    }
  });

  teardownTestDb();
});
