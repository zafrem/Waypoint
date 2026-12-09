import test from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setupTestDb, teardownTestDb } from './helpers.js';
import { ORG_IDS, USER_IDS } from '../db/seed.js';
import { formatOutputLine, startRun } from '../services/agentRunner.js';
import { createOrganization, getOrganizationById, updateOrganization } from '../models/organization.js';
import { exportToJson, importFromJson } from '../db/json-data.js';
import { getUserById } from '../models/user.js';
import { createSession } from '../models/webSession.js';
import { createWebServer } from '../web/index.js';

const cookie = (userId: string) => ({ cookie: `waypoint_session=${createSession(userId).token}` });

test('Organization agents', async (t) => {
  setupTestDb();
  const dir = mkdtempSync(join(tmpdir(), 'waypoint-agent-'));
  // Stand-in agent: echoes its prompt and the Waypoint variables it can see; waits if asked to.
  const fake = join(dir, 'fake.cjs');
  writeFileSync(
    fake,
    `let p='';process.stdin.on('data',d=>p+=d).on('end',()=>{
       console.log(p);console.log('leaked:'+Object.keys(process.env).filter(k=>k.startsWith('WAYPOINT_')).length);
       if(p.includes('WAIT'))setTimeout(()=>{},60000);});`
  );
  process.env.WAYPOINT_AGENT_COMMAND = `${process.execPath} ${fake}`;
  process.env.WAYPOINT_AGENT_WORKDIR = join(dir, 'work');
  delete process.env.WAYPOINT_AGENTS_ENABLED;

  const server = await createWebServer();
  const runsUrl = `/organizations/${ORG_IDS.PLATFORM_TEAM}/agent/runs`;
  const start = (task: string, userId = USER_IDS.ADMIN) =>
    server.inject({
      method: 'POST', url: runsUrl,
      headers: { ...cookie(userId), 'content-type': 'application/json' }, payload: JSON.stringify({ task }),
    });
  const read = async (id: string) =>
    (await server.inject({ method: 'GET', url: `/agent/runs/${id}`, headers: cookie(USER_IDS.ADMIN) })).json();
  const finished = async (id: string) => {
    for (let i = 0; i < 100; i++) {
      const run = await read(id);
      if (run.status !== 'running') return run;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('run did not finish');
  };

  await t.test('disabled unless the server opts in', async () => {
    const res = await start('hello');
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.json().error, /disabled/);
    process.env.WAYPOINT_AGENTS_ENABLED = 'true';
  });

  await t.test('only AI organizations can launch an agent', async () => {
    const page = () => server.inject({ method: 'GET', url: `/organizations/${ORG_IDS.PLATFORM_TEAM}`, headers: cookie(USER_IDS.ADMIN) });
    assert.match((await start('hello')).json().error, /Only AI organizations/);
    assert.doesNotMatch((await page()).body, /id="agent" data-org=/);

    const edit = await server.inject({
      method: 'POST', url: `/organizations/${ORG_IDS.PLATFORM_TEAM}`,
      headers: { ...cookie(USER_IDS.ADMIN), 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'name=Platform+Team&isAi=1',
    });
    assert.strictEqual(edit.statusCode, 302);
    assert.match((await page()).body, /id="agent" data-org=/);

    const data = exportToJson();
    importFromJson(data);
    assert.strictEqual(getOrganizationById(ORG_IDS.PLATFORM_TEAM)!.isAi, true, 'flag survives export/import');
  });

  await t.test('only admins, and only with a JSON body', async () => {
    assert.strictEqual((await start('hello', USER_IDS.JANE_SMITH)).statusCode, 403);
    const form = await server.inject({
      method: 'POST', url: runsUrl,
      headers: { ...cookie(USER_IDS.ADMIN), 'content-type': 'application/x-www-form-urlencoded' }, payload: 'task=hello',
    });
    assert.strictEqual(form.statusCode, 415);
  });

  await t.test('runs with the organization context and without Waypoint settings', async () => {
    const res = await start('Summarise our goals');
    assert.strictEqual(res.statusCode, 201);
    const run = await finished(res.json().id);
    assert.strictEqual(run.status, 'succeeded');
    assert.match(run.output, /agent for the organization "Platform Team"/);
    assert.match(run.output, /membersrl/);
    assert.match(run.output, /Summarise our goals/);
    assert.match(run.output, /leaked:0/);
  });

  await t.test('one run per organization, which can be stopped', async () => {
    const { id } = (await start('WAIT')).json();
    assert.match((await start('another')).json().error, /already running/);
    await server.inject({
      method: 'POST', url: `/agent/runs/${id}/stop`,
      headers: { ...cookie(USER_IDS.ADMIN), 'content-type': 'application/json' }, payload: '{}',
    });
    assert.strictEqual((await finished(id)).status, 'stopped');
  });

  await t.test('refused where AI access is disabled', async () => {
    updateOrganization(ORG_IDS.PLATFORM_TEAM, { mcpDisabled: true });
    assert.match((await start('hello')).json().error, /AI access is disabled/);
  });

  await t.test('stream-json events become terminal text; other output passes through', () => {
    const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }, { type: 'tool_use', name: 'Read', input: { f: 1 } }] } };
    assert.strictEqual(formatOutputLine(JSON.stringify(event)), '● Hi\n● Read({"f":1})\n');
    assert.strictEqual(formatOutputLine('plain text'), 'plain text\n');
    const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'a\nb\nc\nd\ne\nf\ng' }] } };
    assert.strictEqual(formatOutputLine(JSON.stringify(result)), '  ⎿  a\n     b\n     c\n     d\n     e\n     … +2 lines\n');
  });

  await server.close();
  delete process.env.WAYPOINT_AGENTS_ENABLED;
  delete process.env.WAYPOINT_AGENT_COMMAND;
  delete process.env.WAYPOINT_AGENT_WORKDIR;
  rmSync(dir, { recursive: true, force: true });
  teardownTestDb();
});

test('Each organization runs its own agent, taking turns in a shared project folder', async () => {
  setupTestDb();
  const dir = mkdtempSync(join(tmpdir(), 'waypoint-agents-'));
  const script = (name: string) => {
    const file = join(dir, `${name}.cjs`);
    writeFileSync(file, `process.stdin.resume().on('end',()=>{console.log('${name} in '+process.cwd());setTimeout(()=>{},400);});`);
    return `${process.execPath} ${file}`;
  };
  process.env.WAYPOINT_AGENT_COMMAND = script('claude');
  process.env.WAYPOINT_AGY_COMMAND = script('agy');
  process.env.WAYPOINT_AGENT_PROJECTS = `Engineering Department=${dir}`;
  process.env.WAYPOINT_AGENTS_ENABLED = 'true';

  const logic = createOrganization({ parentId: ORG_IDS.ENGINEERING, name: 'Logic', isAi: true });
  const ui = createOrganization({ parentId: ORG_IDS.ENGINEERING, name: 'UI', isAi: true, agent: 'agy' });
  const admin = getUserById(USER_IDS.ADMIN)!;
  const run = (id: string) =>
    new Promise<string>((done) => startRun(id, 'go', admin, { onFinish: (r) => done(r.output) }));

  const first = run(logic.id);
  assert.throws(() => startRun(ui.id, 'go', admin), /project folder/);
  assert.match(await first, new RegExp(`claude in .*${dir.split('/').pop()}`));
  assert.match(await run(ui.id), /agy in /);

  for (const key of ['AGENT_COMMAND', 'AGY_COMMAND', 'AGENT_PROJECTS', 'AGENTS_ENABLED']) delete process.env[`WAYPOINT_${key}`];
  rmSync(dir, { recursive: true, force: true });
  teardownTestDb();
});
