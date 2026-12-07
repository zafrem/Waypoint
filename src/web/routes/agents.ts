import { FastifyInstance } from 'fastify';
import { getConfig } from '../../config/index.js';
import { getAllOrganizations } from '../../models/organization.js';
import { getOrganizationMcpStatus } from '../../services/mcpAccess.js';
import { getRun, listRuns, startRun, stopRun } from '../../services/agentRunner.js';
import { adminMiddleware } from '../middleware/admin.js';
import { jsonOnly } from './jsonOnly.js';

export async function agentsRoutes(server: FastifyInstance): Promise<void> {
  server.get('/agents', { preHandler: adminMiddleware }, async (request, reply) => {
    return reply.view('agents/index.ejs', {
      title: 'Agents - Waypoint',
      user: request.user,
      agentsEnabled: getConfig().agentsEnabled,
      organizations: getAllOrganizations().filter((o) => o.isAi && !getOrganizationMcpStatus(o).disabled),
    });
  });

  server.get<{ Params: { id: string } }>(
    '/organizations/:id/agent/runs',
    { preHandler: adminMiddleware },
    async (request) => ({
      runs: listRuns(request.params.id).map(({ output, ...run }) => run),
    })
  );

  server.post<{ Params: { id: string }; Body: { task?: unknown } }>(
    '/organizations/:id/agent/runs',
    { preHandler: [adminMiddleware, jsonOnly] },
    async (request, reply) => {
      try {
        const task = typeof request.body?.task === 'string' ? request.body.task : '';
        const run = startRun(request.params.id, task, request.user!);
        return reply.status(201).send({ id: run.id });
      } catch (error) {
        return reply.status(400).send({ error: error instanceof Error ? error.message : 'Could not start the agent' });
      }
    }
  );

  // Output is polled: pass the length already shown to receive only what is new.
  server.get<{ Params: { runId: string }; Querystring: { offset?: string } }>(
    '/agent/runs/:runId',
    { preHandler: adminMiddleware },
    async (request, reply) => {
      const run = getRun(request.params.runId);
      if (!run) return reply.status(404).send({ error: 'Run not found.' });
      const offset = Math.max(0, parseInt(request.query.offset ?? '0', 10) || 0);
      return { status: run.status, output: run.output.slice(offset), offset: run.output.length };
    }
  );

  server.post<{ Params: { runId: string } }>(
    '/agent/runs/:runId/stop',
    { preHandler: [adminMiddleware, jsonOnly] },
    async (request) => ({ stopped: stopRun(request.params.runId) })
  );
}
