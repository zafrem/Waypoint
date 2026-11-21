import { FastifyInstance } from 'fastify';
import { getUserByEmail, getUserById } from '../../models/user.js';
import {
  clearLoginFailures,
  getPasswordHash,
  mustChangePassword,
  passwordPolicyError,
  setUserPassword,
  isLoginThrottled,
  recordLoginFailure,
  verifyPassword,
} from '../../services/password.js';
import { createSession, deleteSessionByToken, getValidSessionByToken } from '../../models/webSession.js';
import { setSessionCookie, clearSessionCookie, getSessionToken } from '../middleware/auth.js';

export async function authRoutes(server: FastifyInstance): Promise<void> {
  server.get('/auth/login', async (request, reply) => {
    const token = getSessionToken(request);
    if (token) {
      const session = getValidSessionByToken(token);
      if (session && getUserById(session.userId)) {
        // Already logged in with a valid session, redirect to dashboard
        return reply.redirect('/');
      }
      clearSessionCookie(reply);
    }

    return reply.view('auth/login.ejs', {
      title: 'Login - Waypoint',
      error: null,
    });
  });

  server.post<{
    Body: { email: string; password?: string };
  }>('/auth/login', async (request, reply) => {
    const { email, password } = request.body;
    const fail = (error: string) => reply.status(401).view('auth/login.ejs', { title: 'Login - Waypoint', error });

    if (!email || typeof email !== 'string') {
      return reply.view('auth/login.ejs', {
        title: 'Login - Waypoint',
        error: 'Please enter your email address',
      });
    }

    const normalized = email.trim().toLowerCase();
    const keys = [`email:${normalized}`, `ip:${request.ip}`];
    if (keys.some((k) => isLoginThrottled(k))) {
      return reply.status(429).view('auth/login.ejs', {
        title: 'Login - Waypoint',
        error: 'Too many failed attempts. Try again in a few minutes.',
      });
    }

    const user = getUserByEmail(normalized);
    const storedHash = user ? getPasswordHash(user.id) : null;
    const typed = typeof password === 'string' ? password : '';

    // Admins must have a password. Other users sign in by email alone until a password is set for them.
    const passwordRequired = !!user && (user.isAdmin || storedHash !== null);
    let ok = false;
    if (user) {
      if (passwordRequired) {
        ok = storedHash !== null && (await verifyPassword(typed, storedHash));
        if (storedHash === null) {
          console.error(`Admin ${user.email} has no password; run \`npm run set-password -- --email ${user.email}\`.`);
        }
      } else {
        ok = true;
      }
    } else {
      await verifyPassword(typed, null); // keep timing similar for unknown emails
    }

    if (!ok || !user) {
      keys.forEach((k) => recordLoginFailure(k));
      return fail('Invalid email or password.');
    }

    clearLoginFailures(keys[0]);
    const { token } = createSession(user.id);
    setSessionCookie(reply, token);

    return reply.redirect('/');
  });

  server.get('/auth/logout', async (request, reply) => {
    const token = getSessionToken(request);
    if (token) {
      deleteSessionByToken(token);
      clearSessionCookie(reply);
    }

    return reply.redirect('/auth/login');
  });

  server.post('/auth/logout', async (request, reply) => {
    const token = getSessionToken(request);
    if (token) {
      deleteSessionByToken(token);
      clearSessionCookie(reply);
    }

    return reply.redirect('/auth/login');
  });

  // Change password (also the forced first-login step for the default admin credentials)
  const sessionUser = (request: Parameters<typeof getSessionToken>[0]) => {
    const token = getSessionToken(request);
    const session = token ? getValidSessionByToken(token) : null;
    return session ? getUserById(session.userId) : null;
  };

  server.get('/auth/change-password', async (request, reply) => {
    const user = sessionUser(request);
    if (!user) return reply.redirect('/auth/login');
    return reply.view('auth/change-password.ejs', {
      title: 'Change Password - Waypoint',
      error: null,
      forced: mustChangePassword(user.id),
    });
  });

  server.post<{
    Body: { currentPassword?: string; newPassword?: string; confirmPassword?: string };
  }>('/auth/change-password', async (request, reply) => {
    const user = sessionUser(request);
    if (!user) return reply.redirect('/auth/login');
    const forced = mustChangePassword(user.id);
    const { currentPassword = '', newPassword = '', confirmPassword = '' } = request.body ?? {};
    const fail = (error: string) =>
      reply.status(400).view('auth/change-password.ejs', { title: 'Change Password - Waypoint', error, forced });

    const key = `pw:${user.id}`;
    if (isLoginThrottled(key)) return fail('Too many failed attempts. Try again in a few minutes.');

    const stored = getPasswordHash(user.id);
    if (stored !== null && !(await verifyPassword(currentPassword, stored))) {
      recordLoginFailure(key);
      return fail('Current password is incorrect.');
    }
    if (newPassword !== confirmPassword) return fail('The new passwords do not match.');
    if (newPassword === currentPassword) return fail('The new password must differ from the current one.');
    const problem = passwordPolicyError(newPassword);
    if (problem) return fail(problem);

    clearLoginFailures(key);
    setUserPassword(user.id, newPassword);
    return reply.redirect('/');
  });
}
