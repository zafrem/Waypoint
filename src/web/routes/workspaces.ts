import { FastifyInstance, FastifyReply } from 'fastify';
import { AGENTS, getConfig } from '../../config/index.js';
import { agentFor, projectDirFor } from '../../services/agentRunner.js';
import { getAllOrganizations, getOrganizationById } from '../../models/organization.js';
import { WorkspaceStatus } from '../../models/types.js';
import { listTemplates } from '../../services/orgTemplates.js';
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
  replyToTopic,
  setAuto,
  setWorkspaceStatus,
  workspaceUnits,
} from '../../services/topics.js';
import { adminMiddleware } from '../middleware/admin.js';
import { canManageOrganizations, orgManagementMiddleware } from '../middleware/orgManagement.js';
import { jsonOnly } from './jsonOnly.js';

type Body = Record<string, unknown>;
const text = (value: unknown) => (typeof value === 'string' ? value : '');

function attempt(reply: FastifyReply, action: () => unknown) {
  try {
    const result = action();
    return reply.send(result && typeof result === 'object' ? { ok: true, ...result } : { ok: true });
  } catch (error) {
    return reply.status(400).send({ error: error instanceof Error ? error.message : 'Something went wrong' });
  }
}

function serializeWorkspaces() {
  return listWorkspaces().map((w) => ({
    id: w.organization.id,
    name: w.organization.name,
    status: w.status,
    units: w.units,
    auto: w.auto,
    counts: w.counts,
  }));
}

export async function workspacesRoutes(server: FastifyInstance): Promise<void> {
  const read = { preHandler: adminMiddleware };
  const write = { preHandler: [adminMiddleware, jsonOnly] };

  server.get<{ Querystring: { error?: string; success?: string } }>('/workspaces', read, async (request, reply) =>
    reply.view('workspaces/index.ejs', {
      title: 'Workspaces - Waypoint',
      user: request.user,
      workspaces: listWorkspaces(),
      organizations: getAllOrganizations(),
      templates: listTemplates(),
      canManage: canManageOrganizations(request),
      agentsEnabled: getConfig().agentsEnabled,
      error: request.query.error ?? null,
      success: request.query.success ?? null,
    })
  );

  server.post<{
    Body: { name?: string; parentId?: string; description?: string; units?: string; templateId?: string };
  }>('/workspaces', { preHandler: [adminMiddleware, orgManagementMiddleware] }, async (request, reply) => {
    try {
      const { name, parentId, description, units, templateId } = request.body ?? {};
      const unitList = (units ?? '')
        .split(/[,\n]/)
        .map((u) => u.trim())
        .filter(Boolean);
      const workspace = createWorkspace({
        name,
        parentId: parentId || null,
        description: description || null,
        units: unitList,
        templateId: templateId || null,
      });
      return reply.redirect(`/workspaces/${workspace.id}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not create workspace';
      return reply.redirect(`/workspaces?error=${encodeURIComponent(message)}`);
    }
  });

  server.get<{ Params: { id: string } }>('/workspaces/:id', read, async (request, reply) => {
    const organization = getOrganizationById(request.params.id);
    if (!organization) return reply.redirect('/workspaces');
    return reply.view('workspaces/board.ejs', {
      title: `${organization.name} - Waypoint`,
      user: request.user,
      organization,
      status: organization.workspaceStatus,
      workspaces: listWorkspaces(),
      agents: AGENTS,
      projectDir: projectDirFor(organization.id),
      agentsEnabled: getConfig().agentsEnabled,
      canManage: canManageOrganizations(request),
    });
  });

  server.get<{ Params: { id: string } }>('/workspaces/:id/state', read, async (request) => ({
    status: getWorkspaceStatus(request.params.id),
    units: workspaceUnits(request.params.id).map((o) => ({ id: o.id, name: o.name, agent: AGENTS[agentFor(o)] })),
    topics: listTopics(request.params.id),
    auto: isAuto(request.params.id),
    workspaces: serializeWorkspaces(),
  }));

  server.post<{ Params: { id: string }; Body: Body }>('/workspaces/:id/status', write, async (request, reply) =>
    attempt(reply, () => {
      const status = text(request.body.status) as WorkspaceStatus;
      const updated = setWorkspaceStatus(request.params.id, status, request.user!);
      return { status: updated.workspaceStatus };
    })
  );

  server.post<{ Params: { id: string }; Body: Body }>('/workspaces/:id/topics', write, async (request, reply) =>
    attempt(reply, () =>
      createTopic(request.params.id, text(request.body.to), text(request.body.title), text(request.body.body), request.user!)
    )
  );

  server.post<{ Params: { id: string }; Body: Body }>('/workspaces/:id/units', { preHandler: [...write.preHandler, orgManagementMiddleware] }, async (request, reply) =>
    attempt(reply, () => addUnit(request.params.id, text(request.body.name), text(request.body.guidelines), text(request.body.agent)))
  );

  server.post<{ Params: { id: string; unitId: string }; Body: Body }>(
    '/workspaces/:id/units/:unitId/rename',
    write,
    async (request, reply) =>
      attempt(reply, () => {
        renameUnit(request.params.id, request.params.unitId, text(request.body.name));
      })
  );

  server.post<{ Params: { id: string }; Body: Body }>('/workspaces/:id/auto', write, async (request, reply) =>
    attempt(reply, () => setAuto(request.params.id, request.body.enabled === true, request.user!))
  );

  server.post<{ Params: { id: string } }>('/topics/:id/run', write, async (request, reply) =>
    attempt(reply, () => dispatchTopic(request.params.id, request.user!))
  );

  server.post<{ Params: { id: string }; Body: Body }>('/topics/:id/reply', write, async (request, reply) =>
    attempt(reply, () => replyToTopic(request.params.id, text(request.body.to) || null, text(request.body.note), request.user!))
  );
}
