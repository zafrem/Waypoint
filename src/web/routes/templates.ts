import { FastifyInstance, FastifyReply } from 'fastify';
import { getAllOrganizations } from '../../models/organization.js';
import {
  addTemplate,
  applyTemplate,
  createFromTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  saveOrganizationAsTemplate,
} from '../../services/orgTemplates.js';
import { adminMiddleware } from '../middleware/admin.js';
import { orgManagementMiddleware } from '../middleware/orgManagement.js';

const message = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong');
const back = (reply: FastifyReply, kind: 'success' | 'error', text: string) =>
  reply.redirect(`/templates?${kind}=${encodeURIComponent(text)}`);

export async function templatesRoutes(server: FastifyInstance): Promise<void> {
  const admin = { preHandler: adminMiddleware };

  server.get<{ Querystring: { success?: string; error?: string } }>('/templates', admin, async (request, reply) => {
    return reply.view('templates/index.ejs', {
      title: 'Templates - Waypoint',
      user: request.user,
      templates: listTemplates(),
      organizations: getAllOrganizations(),
      success: request.query.success ?? null,
      error: request.query.error ?? null,
    });
  });

  server.post<{ Params: { id: string }; Body: { name?: string; includeChildren?: string } }>(
    '/organizations/:id/template',
    admin,
    async (request, reply) => {
      try {
        const { name = '', includeChildren } = request.body;
        const saved = saveOrganizationAsTemplate(request.params.id, name, includeChildren === '1');
        return back(reply, 'success', `Saved template "${saved.name}".`);
      } catch (error) {
        return back(reply, 'error', message(error));
      }
    }
  );

  server.post<{ Body: { content?: unknown } }>('/templates/upload', admin, async (request, reply) => {
    try {
      const content = request.body?.content;
      if (typeof content !== 'string') throw new Error('Choose a template file.');
      return reply.send({ name: addTemplate(content).name });
    } catch (error) {
      return reply.status(400).send({ error: message(error) });
    }
  });

  server.get<{ Params: { id: string } }>('/templates/:id/download', admin, async (request, reply) => {
    const template = getTemplate(request.params.id);
    if (!template) return back(reply, 'error', 'Template not found.');
    const file = template.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'template';
    return reply
      .header('content-type', 'text/yaml; charset=utf-8')
      .header('content-disposition', `attachment; filename="${file}.waypoint.yaml"`)
      .send(template.content);
  });

  server.post<{ Params: { id: string }; Body: { name?: string; parentId?: string; targetId?: string } }>(
    '/templates/:id/apply',
    { preHandler: [adminMiddleware, orgManagementMiddleware] },
    async (request, reply) => {
      try {
        const { name, parentId, targetId } = request.body;
        const org = targetId
          ? applyTemplate(request.params.id, targetId)
          : createFromTemplate(request.params.id, parentId || null, name);
        return reply.redirect(`/organizations/${org.id}`);
      } catch (error) {
        return back(reply, 'error', message(error));
      }
    }
  );

  server.post<{ Params: { id: string } }>('/templates/:id/delete', admin, async (request, reply) => {
    deleteTemplate(request.params.id);
    return back(reply, 'success', 'Template deleted.');
  });
}
