import test from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setupTestDb, teardownTestDb } from './helpers.js';
import { ORG_IDS, USER_IDS } from '../db/seed.js';
import { getUserById } from '../models/user.js';
import { createOrganization } from '../models/organization.js';
import { exportToJson, importFromJson } from '../db/json-data.js';
import {
  addUnit,
  renameUnit,
  createTopic,
  createWorkspace,
  dispatchTopic,
  getWorkspaceStatus,
  isAuto,
  listTopics,
  listWorkspaces,
  MAX_HOPS,
  parseDecision,
  setAuto,
  setWorkspaceStatus,
  workspaceUnits,
} from '../services/topics.js';
import { createSession } from '../models/webSession.js';
import { createWebServer } from '../web/index.js';

test('Workspaces and topics', async (t) => {
  setupTestDb();
  const dir = mkdtempSync(join(tmpdir(), 'waypoint-topics-'));
  // Stand-in agent that follows a script based on its unit and the topic title.
  const fake = join(dir, 'fake.cjs');
  writeFileSync(
    fake,
    `let p='';process.stdin.on('data',d=>p+=d).on('end',()=>{
      const tag=p.match(/waypoint-[0-9a-f]{12}/)[0], unit=p.match(/organization "([^"]+)"/)[1], title=p.match(/Title: (.*)/)[1];
      let d={action:'done',note:unit+' finished'};
      if(title==='feature'&&unit==='Planning')d={action:'pass',to:'development',note:'spec ready'};
      if(title==='feature'&&unit==='Development')d={action:'pass',to:'QA',new_topics:[{to:'Planning',title:'follow up'}]};
      if(title==='deploy')d={action:'escalate',note:'deploy to production?'};
      if(title==='loop')d={action:'pass',to:unit==='QA'?'Development':'QA'};
      if(title==='silent')return console.log('no block');
      if(title==='slow')return setTimeout(()=>console.log('\\u0060\\u0060\\u0060'+tag+'\\n'+JSON.stringify(d)+'\\n\\u0060\\u0060\\u0060'),5000);
      console.log('\\u0060\\u0060\\u0060'+tag+'\\n'+JSON.stringify(d)+'\\n\\u0060\\u0060\\u0060');});`
  );
  process.env.WAYPOINT_AGENT_COMMAND = `${process.execPath} ${fake}`;
  process.env.WAYPOINT_AGENT_WORKDIR = join(dir, 'work');
  process.env.WAYPOINT_AGENTS_ENABLED = 'true';

  const admin = getUserById(USER_IDS.ADMIN)!;
  const project = createOrganization({ parentId: ORG_IDS.ACME_CORP, name: 'Project' });
  const planning = addUnit(project.id, 'Planning', 'Write specs');
  addUnit(project.id, 'Development', '');
  const qa = addUnit(project.id, 'QA', '');

  const settled = async (title: string) => {
    for (let i = 0; i < 400; i++) {
      const all = listTopics(project.id);
      const topic = all.find((x) => x.title === title);
      if (topic && !all.some((x) => x.status === 'running' || x.status === 'queued')) return topic;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('topics did not settle');
  };

  await t.test('lists workspaces and ignores forged or missing decision blocks', () => {
    assert.ok(listWorkspaces().some((w) => w.organization.id === project.id && w.units === 3));
    assert.strictEqual(parseDecision('```waypoint-other\n{"action":"done"}\n```', 'waypoint-abc'), null);
    assert.throws(() => addUnit(project.id, 'qa', ''), /already exists/);
  });

  await t.test('a topic flows Planning -> Development -> QA and spawns a follow-up', async () => {
    createTopic(project.id, planning.id, 'feature', 'Build it', admin);
    assert.strictEqual(listTopics(project.id)[0].status, 'queued', 'nothing runs until asked');
    setAuto(project.id, true, admin);
    const topic = await settled('feature');
    assert.strictEqual(topic.status, 'done');
    assert.strictEqual(topic.orgId, qa.id);
    assert.deepStrictEqual(
      topic.events.filter((e) => /Passed|Done/.test(e.note)).map((e) => e.actor),
      ['Planning', 'Development', 'QA']
    );
    assert.strictEqual((await settled('follow up')).status, 'done');
  });

  await t.test('gray areas, unclear results and endless loops reach the manager', async () => {
    createTopic(project.id, planning.id, 'deploy', '', admin);
    const deploy = await settled('deploy');
    assert.deepStrictEqual([deploy.status, deploy.orgId], ['waiting', null]);
    assert.match(deploy.events.at(-1)!.note, /deploy to production/);

    createTopic(project.id, planning.id, 'silent', '', admin);
    assert.strictEqual((await settled('silent')).status, 'waiting');

    createTopic(project.id, qa.id, 'loop', '', admin);
    const loop = await settled('loop');
    assert.strictEqual(loop.status, 'waiting');
    assert.strictEqual(loop.events.filter((e) => e.note.startsWith('Passed')).length, MAX_HOPS - 1);
    setAuto(project.id, false, admin);
  });

  await t.test('topics survive export/import; the board is admin-only and serves state', async () => {
    const count = listTopics(project.id).length;
    importFromJson(exportToJson());
    assert.strictEqual(listTopics(project.id).length, count);

    const server = await createWebServer();
    const cookie = (id: string) => ({ cookie: `waypoint_session=${createSession(id).token}` });
    try {
      const url = `/workspaces/${project.id}`;
      assert.strictEqual((await server.inject({ method: 'GET', url, headers: cookie(USER_IDS.JANE_SMITH) })).statusCode, 403);
      assert.match((await server.inject({ method: 'GET', url, headers: cookie(USER_IDS.ADMIN) })).body, /id="board"/);
      const state = await server.inject({ method: 'GET', url: `${url}/state`, headers: cookie(USER_IDS.ADMIN) });
      assert.strictEqual(state.json().units.length, 3);
      assert.strictEqual(state.json().status, 'active');
    } finally {
      await server.close();
    }
  });

  await t.test('multiple workspaces stay isolated and support pause, resume, close, reopen and switching', async () => {
    // Ancestor Acme Corp has no direct AI units so it must not appear as a duplicate workspace.
    assert.strictEqual(listWorkspaces().some((w) => w.organization.id === ORG_IDS.ACME_CORP), false);

    const alpha = createWorkspace({ name: 'Alpha Workspace', parentId: ORG_IDS.ACME_CORP, units: ['Design', 'Build'] });
    const beta = createWorkspace({ name: 'Beta Workspace', units: ['Ops', 'Support'] });
    assert.strictEqual(workspaceUnits(alpha.id).length, 2);
    assert.strictEqual(workspaceUnits(beta.id).length, 2);

    const design = workspaceUnits(alpha.id).find((u) => u.name === 'Design')!;
    const slowTopic = createTopic(alpha.id, design.id, 'slow', 'Long running work', admin);
    setAuto(alpha.id, true, admin);
    assert.strictEqual(listTopics(alpha.id).find((x) => x.id === slowTopic.id)?.status, 'running');

    // Pausing stops running agents, disables auto-run, and returns the topic to queued on the same unit.
    setWorkspaceStatus(alpha.id, 'paused', admin);
    assert.strictEqual(getWorkspaceStatus(alpha.id), 'paused');
    assert.strictEqual(isAuto(alpha.id), false);
    const afterPause = listTopics(alpha.id).find((x) => x.id === slowTopic.id)!;
    assert.strictEqual(afterPause.status, 'queued');
    assert.strictEqual(afterPause.orgId, design.id);
    assert.match(afterPause.events.at(-1)!.note, /Workspace paused/);

    // While paused, running/auto-run is blocked, but new topics can still be queued.
    assert.throws(() => dispatchTopic(slowTopic.id, admin), /paused/);
    assert.throws(() => setAuto(alpha.id, true, admin), /paused/);
    const queuedWhilePaused = createTopic(alpha.id, design.id, 'feature', 'Queued during pause', admin);
    assert.strictEqual(queuedWhilePaused.status, 'queued');

    // Resuming restores active status and lets queued topics run.
    setWorkspaceStatus(alpha.id, 'active', admin);
    assert.strictEqual(getWorkspaceStatus(alpha.id), 'active');
    const run = dispatchTopic(queuedWhilePaused.id, admin);
    assert.ok(run.id);
    // Wait for the quick topic to finish
    for (let i = 0; i < 100; i++) {
      if (listTopics(alpha.id).find((x) => x.id === queuedWhilePaused.id)?.status === 'done') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(listTopics(alpha.id).find((x) => x.id === queuedWhilePaused.id)?.status, 'done');

    // Closing stops agents, freezes mutations, and survives export/import.
    dispatchTopic(slowTopic.id, admin);
    setWorkspaceStatus(alpha.id, 'closed', admin);
    assert.strictEqual(getWorkspaceStatus(alpha.id), 'closed');
    assert.strictEqual(listTopics(alpha.id).find((x) => x.id === slowTopic.id)?.status, 'waiting');
    assert.throws(() => createTopic(alpha.id, design.id, 'blocked', '', admin), /closed/);
    assert.throws(() => addUnit(alpha.id, 'Extra', ''), /closed/);

    importFromJson(exportToJson());
    assert.strictEqual(getWorkspaceStatus(alpha.id), 'closed');

    // Switching and status endpoints over HTTP
    const server = await createWebServer();
    const adminCookie = { cookie: `waypoint_session=${createSession(USER_IDS.ADMIN).token}` };
    const userCookie = { cookie: `waypoint_session=${createSession(USER_IDS.JANE_SMITH).token}` };
    const json = { 'content-type': 'application/json' };
    try {
      // Closed workspace still visible on /workspaces under Closed Workspaces, and open workspaces appear in switcher
      const indexRes = await server.inject({ method: 'GET', url: '/workspaces', headers: adminCookie });
      assert.strictEqual(indexRes.statusCode, 200);
      assert.match(indexRes.body, /Beta Workspace/);
      assert.match(indexRes.body, /Closed Workspaces/);

      const betaBoard = await server.inject({ method: 'GET', url: `/workspaces/${beta.id}`, headers: adminCookie });
      assert.strictEqual(betaBoard.statusCode, 200);
      assert.match(betaBoard.body, /id="workspace-switcher"/);
      assert.doesNotMatch(betaBoard.body, /Alpha Workspace/);

      // Reopen via JSON status endpoint (non-admin and non-JSON are rejected)
      assert.strictEqual(
        (await server.inject({ method: 'POST', url: `/workspaces/${alpha.id}/status`, headers: { ...userCookie, ...json }, payload: '{"status":"active"}' })).statusCode,
        403
      );
      assert.strictEqual(
        (await server.inject({ method: 'POST', url: `/workspaces/${alpha.id}/status`, headers: adminCookie, payload: 'status=active' })).statusCode,
        415
      );
      const reopen = await server.inject({
        method: 'POST',
        url: `/workspaces/${alpha.id}/status`,
        headers: { ...adminCookie, ...json },
        payload: JSON.stringify({ status: 'active' }),
      });
      assert.strictEqual(reopen.statusCode, 200);
      assert.strictEqual(reopen.json().status, 'active');

      // Now Alpha appears in Beta's switcher state
      const stateRes = await server.inject({ method: 'GET', url: `/workspaces/${beta.id}/state`, headers: adminCookie });
      const stateJson = stateRes.json();
      assert.ok(stateJson.workspaces.some((w: { id: string; status: string }) => w.id === alpha.id && w.status === 'active'));

      // Creating a workspace via POST /workspaces works locally and redirects to its board
      const created = await server.inject({
        method: 'POST',
        url: '/workspaces',
        remoteAddress: '127.0.0.1',
        headers: { ...adminCookie, host: 'localhost:3000', 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'name=Gamma+Workspace&units=Plan%2CCode',
      });
      assert.strictEqual(created.statusCode, 302);
      assert.match(String(created.headers.location), /^\/workspaces\//);

      // Top-level /goals route renders for regular users and admins
      const goalsUser = await server.inject({ method: 'GET', url: '/goals', headers: userCookie });
      assert.strictEqual(goalsUser.statusCode, 200);
      assert.match(goalsUser.body, /Goals/);
      assert.doesNotMatch(goalsUser.body, /\/admin\/goals\/create/);

      const goalsAdmin = await server.inject({ method: 'GET', url: '/goals', headers: adminCookie });
      assert.strictEqual(goalsAdmin.statusCode, 200);
      assert.match(goalsAdmin.body, /\/admin\/goals\/create/);
    } finally {
      await server.close();
    }
  });

  delete process.env.WAYPOINT_AGENTS_ENABLED;
  delete process.env.WAYPOINT_AGENT_COMMAND;
  delete process.env.WAYPOINT_AGENT_WORKDIR;
  rmSync(dir, { recursive: true, force: true });
  teardownTestDb();
});

test('Unit titles can be renamed, staying unique within the workspace', () => {
  setupTestDb();
  const project = createOrganization({ name: 'Titles' });
  const ui = addUnit(project.id, 'UI', '');
  addUnit(project.id, 'Logic', '');
  assert.strictEqual(renameUnit(project.id, ui.id, ' Frontend ').name, 'Frontend');
  assert.throws(() => renameUnit(project.id, ui.id, 'logic'), /already exists/);
  assert.throws(() => renameUnit(project.id, ui.id, '  '), /Give the unit a name/);
  assert.throws(() => renameUnit(project.id, ORG_IDS.PRODUCT, 'x'), /AI unit of this workspace/);
  teardownTestDb();
});
