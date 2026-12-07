import { FastifyReply, FastifyRequest } from 'fastify';

/** Require a JSON body so another site (or another app on localhost) cannot submit a form here. */
export async function jsonOnly(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (!String(request.headers['content-type'] ?? '').startsWith('application/json')) {
    return reply.status(415).send({ error: 'Send JSON.' });
  }
}
