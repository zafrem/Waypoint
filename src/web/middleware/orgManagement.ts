import { FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../../config/index.js';

const LOOPBACK_ADDRESS = /^(127\.|::1$|::ffff:127\.)/;
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/**
 * True only for a browser on this machine talking to it directly. A proxy on the same host also
 * connects from loopback, so forwarding headers or a public Host name count as external.
 */
export function isLocalRequest(request: FastifyRequest): boolean {
  const { headers } = request;
  return (
    LOOPBACK_ADDRESS.test(request.ip) &&
    LOOPBACK_HOST.test(headers.host ?? '') &&
    !headers['x-forwarded-for'] &&
    !headers['x-real-ip'] &&
    !headers.forwarded
  );
}

export function canManageOrganizations(request: FastifyRequest): boolean {
  return isLocalRequest(request) || getConfig().allowRemoteOrgManagement;
}

const MESSAGE =
  'Creating and deleting organizations is disabled for remote access. Use this server locally, or start it with WAYPOINT_ALLOW_REMOTE_ORG_MANAGEMENT=true.';

/** Use after adminMiddleware on every route that creates or removes organizations. */
export async function orgManagementMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (canManageOrganizations(request)) return;
  reply.status(403);
  if (String(request.headers['content-type'] ?? '').startsWith('application/json')) {
    return reply.send({ error: MESSAGE });
  }
  return reply.view('layouts/error.ejs', { title: 'Access Denied - Waypoint', user: request.user, message: MESSAGE });
}
