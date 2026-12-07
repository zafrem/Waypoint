import { FastifyInstance } from 'fastify';
import {
  createOrganization,
  deleteOrganization,
  getAllOrganizations,
  getChildOrganizations,
  getOrganizationById,
  updateOrganization,
} from '../../models/organization.js';
import { Organization } from '../../models/types.js';
import { listWorkspaces } from '../../services/topics.js';
import { getUsersByOrgId } from '../../models/user.js';
import {
  formatStandardsText,
  getGoalsByOrgId,
  parseStandards,
  parseStandardsText,
} from '../../models/goal.js';
import { getOrganizationMcpStatus } from '../../services/mcpAccess.js';
import { canViewGoal } from '../../services/planAccess.js';
import { buildStandardsSkill } from '../../services/standardsSkill.js';
import { AGENTS, getConfig, isAgentName } from '../../config/index.js';
import { listRuns } from '../../services/agentRunner.js';
import { adminMiddleware } from '../middleware/admin.js';
import { canManageOrganizations, orgManagementMiddleware } from '../middleware/orgManagement.js';

function flattenHierarchy(organizations: Organization[]): Array<{ org: Organization; depth: number }> {
  const byParent = new Map<string | null, Organization[]>();
  for (const org of organizations) {
    const key = org.parentId && organizations.some((o) => o.id === org.parentId) ? org.parentId : null;
    const list = byParent.get(key) ?? [];
    list.push(org);
    byParent.set(key, list);
  }
  const result: Array<{ org: Organization; depth: number }> = [];
  const walk = (parentId: string | null, depth: number) => {
    const children = (byParent.get(parentId) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    for (const org of children) {
      result.push({ org, depth });
      walk(org.id, depth + 1);
    }
  };
  walk(null, 0);
  return result;
}

export async function organizationsRoutes(server: FastifyInstance): Promise<void> {
  server.get('/organizations', async (request, reply) => {
    const organizations = getAllOrganizations();
    const treeRows = flattenHierarchy(organizations);
    const mcpStatus = new Map(organizations.map((o) => [o.id, getOrganizationMcpStatus(o)]));
    const workspaceIds = new Set(listWorkspaces().map((w) => w.organization.id));

    return reply.view('organizations/index.ejs', {
      title: 'Organizations - Waypoint',
      user: request.user,
      organizations,
      treeRows,
      mcpStatus,
      workspaceIds,
      canManage: canManageOrganizations(request),
    });
  });

  const manage = { preHandler: [adminMiddleware, orgManagementMiddleware] };
  const newForm = (request: any, reply: any, values: Record<string, string>, error: string | null) =>
    reply.view('organizations/new.ejs', {
      title: 'New Organization - Waypoint',
      user: request.user,
      organizations: getAllOrganizations(),
      agents: AGENTS,
      values,
      error,
    });

  server.get<{ Querystring: { parentId?: string } }>('/organizations/new', manage, async (request, reply) =>
    newForm(request, reply, { parentId: request.query.parentId ?? '' }, null)
  );

  server.post<{ Body: Record<string, string> }>('/organizations', manage, async (request, reply) => {
    const { name = '', description = '', aiGuidelines = '', parentId = '', isAi, agent } = request.body;
    if (!name.trim()) return newForm(request, reply, request.body, 'Name is required.');
    if (parentId && !getOrganizationById(parentId)) {
      return newForm(request, reply, request.body, 'Parent organization not found.');
    }
    const organization = createOrganization({
      name: name.trim(),
      description: description.trim() || null,
      aiGuidelines: aiGuidelines.trim() || null,
      parentId: parentId || null,
      isAi: isAi === '1',
      agent: isAgentName(agent) ? agent : null,
    });
    return reply.redirect(`/organizations/${organization.id}`);
  });

  server.post<{ Params: { id: string } }>('/organizations/:id/delete', manage, async (request, reply) => {
    const { id } = request.params;
    try {
      if (listRuns(id).some((run) => run.status === 'running')) throw new Error('Stop its agent first.');
      if (!deleteOrganization(id)) throw new Error('Organization not found.');
      return reply.redirect('/organizations');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not delete the organization';
      return reply.redirect(`/organizations/${encodeURIComponent(id)}?error=${encodeURIComponent(message)}`);
    }
  });

  server.get<{
    Params: { id: string };
  }>('/organizations/:id/standards.yaml', async (request, reply) => {
    const organization = getOrganizationById(request.params.id);
    if (!organization) {
      return reply.status(404).view('layouts/error.ejs', {
        title: 'Not Found - Waypoint',
        user: request.user,
        message: 'Organization not found',
      });
    }
    return reply
      .header('content-type', 'text/yaml; charset=utf-8')
      .header('content-disposition', `attachment; filename="${organization.id}-standards.yaml"`)
      .send(formatStandardsText(organization.standards));
  });

  server.get<{
    Params: { id: string };
  }>('/organizations/:id/skill', async (request, reply) => {
    const skill = buildStandardsSkill(request.params.id, request.user);
    if (!skill) {
      return reply.status(404).view('layouts/error.ejs', {
        title: 'Not Found - Waypoint',
        user: request.user,
        message: 'Organization not found',
      });
    }
    return reply
      .header('content-type', 'text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="${skill.name}-SKILL.md"`)
      .send(skill.content);
  });

  server.get<{
    Params: { id: string };
  }>('/organizations/:id', async (request, reply) => {
    const { id } = request.params;
    const organization = getOrganizationById(id);

    if (!organization) {
      return reply.status(404).view('layouts/error.ejs', {
        title: 'Not Found - Waypoint',
        user: request.user,
        message: 'Organization not found',
      });
    }

    const users = getUsersByOrgId(id);
    const goals = getGoalsByOrgId(id).filter((g) => canViewGoal(request.user, g));
    const children = getChildOrganizations(id);
    const parentOrg = organization.parentId ? getOrganizationById(organization.parentId) : null;
    const isWorkspace = listWorkspaces().some((w) => w.organization.id === id);

    return reply.view('organizations/view.ejs', {
      title: `${organization.name} - Waypoint`,
      user: request.user,
      organization,
      parentOrg,
      children,
      isWorkspace,
      standards: parseStandards(organization.standards),
      users,
      goals,
      mcpStatus: getOrganizationMcpStatus(organization),
      agentsEnabled: getConfig().agentsEnabled,
      canManage: canManageOrganizations(request),
      error: (request.query as { error?: string }).error ?? null,
    });
  });

  server.get<{
    Params: { id: string };
  }>('/organizations/:id/edit', { preHandler: adminMiddleware }, async (request, reply) => {
    const { id } = request.params;
    const organization = getOrganizationById(id);

    if (!organization) {
      return reply.status(404).view('layouts/error.ejs', {
        title: 'Not Found - Waypoint',
        user: request.user,
        message: 'Organization not found',
      });
    }

    return reply.view('organizations/edit.ejs', {
      agents: AGENTS,
      title: `Edit ${organization.name} - Waypoint`,
      user: request.user,
      organization,
      standardsText: formatStandardsText(organization.standards),
      error: null,
    });
  });

  server.post<{
    Params: { id: string };
    Body: {
      name?: string;
      description?: string;
      aiGuidelines?: string;
      standards?: string;
      mcpDisabled?: string;
      isAi?: string;
      agent?: string;
    };
  }>('/organizations/:id', { preHandler: adminMiddleware }, async (request, reply) => {
    const { id } = request.params;
    const { name, description, aiGuidelines, standards, mcpDisabled, isAi, agent } = request.body;

    const organization = getOrganizationById(id);
    if (!organization) {
      return reply.status(404).view('layouts/error.ejs', {
        title: 'Not Found - Waypoint',
        user: request.user,
        message: 'Organization not found',
      });
    }

    try {
      const standardsArray = standards !== undefined ? parseStandardsText(standards) : undefined;
      updateOrganization(id, {
        name: name?.trim() || undefined,
        description: description?.trim() || undefined,
        aiGuidelines: aiGuidelines?.trim() || undefined,
        ...(standardsArray !== undefined ? { standards: standardsArray } : {}),
        mcpDisabled: mcpDisabled === '1',
        isAi: isAi === '1',
        ...(isAgentName(agent) ? { agent } : {}),
      });

      return reply.redirect(`/organizations/${id}?success=Organization updated`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to update organization';
      return reply.view('organizations/edit.ejs', {
      agents: AGENTS,
        title: `Edit ${organization.name} - Waypoint`,
        user: request.user,
        organization,
        standardsText: standards ?? formatStandardsText(organization.standards),
        error: message,
      });
    }
  });
}
