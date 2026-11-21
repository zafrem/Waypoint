import { getDb } from './index.js';
import { createOrganization, getRootOrganizations } from '../models/organization.js';
import { createUser } from '../models/user.js';
import { createRoles, ROLE_IDS } from './seed.js';
import { Organization, User } from '../models/types.js';
import { DEFAULT_ADMIN_PASSWORD, DEFAULT_ADMIN_USERNAME, setUserPassword } from '../services/password.js';

export interface BootstrapInput {
  /** Login name of the admin: an email address, or omit for the default `admin`. */
  email?: string;
  /** Initial password. Omit for the default (`password`), which must be changed at first login. */
  password?: string;
  name?: string;
  orgName?: string;
}

export interface BootstrapResult {
  organization: Organization;
  admin: User;
  /** True when the admin has the default credentials and must change the password at first login. */
  usesDefaultPassword: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** True when no user exists yet, i.e. the instance still needs its first admin. */
export function needsBootstrap(): boolean {
  const row = getDb().prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
  return row.count === 0;
}

/**
 * First-run setup: default roles, a root organization, and the initial admin.
 * Does nothing (returns null) once any user exists, so it can never be used to add
 * an admin to a running instance.
 */
export function bootstrapAdmin(input: BootstrapInput): BootstrapResult | null {
  const email = input.email?.trim().toLowerCase() || DEFAULT_ADMIN_USERNAME;
  if (email !== DEFAULT_ADMIN_USERNAME && !EMAIL.test(email)) {
    throw new Error('The admin login must be a valid email address (or omitted for "admin").');
  }
  if (!needsBootstrap()) return null;

  const db = getDb();
  return db.transaction(() => {
    const noRoles = (db.prepare('SELECT COUNT(*) AS count FROM roles').get() as { count: number }).count === 0;
    if (noRoles) createRoles();

    const organization =
      getRootOrganizations()[0] ??
      createOrganization({ name: input.orgName?.trim() || 'My Organization', description: 'Root organization' });

    const admin = createUser({
      orgId: organization.id,
      roleId: ROLE_IDS.EXECUTIVE,
      name: input.name?.trim() || 'Administrator',
      email,
      jobFunction: 'System Administrator',
      isAdmin: true,
      isLeader: true,
    });
    const usesDefaultPassword = !input.password;
    if (usesDefaultPassword) {
      setUserPassword(admin.id, DEFAULT_ADMIN_PASSWORD, { mustChange: true, skipPolicy: true });
    } else {
      setUserPassword(admin.id, input.password!);
    }
    return { organization, admin, usesDefaultPassword };
  })();
}

/**
 * Create the first admin when the instance has no users. WAYPOINT_ADMIN_EMAIL / _PASSWORD / _NAME and
 * WAYPOINT_ORG_NAME override the defaults (admin / password, which must be changed at first login).
 */
export function bootstrapFromEnv(): BootstrapResult | null {
  if (!needsBootstrap()) return null;
  return bootstrapAdmin({
    email: process.env.WAYPOINT_ADMIN_EMAIL,
    password: process.env.WAYPOINT_ADMIN_PASSWORD,
    name: process.env.WAYPOINT_ADMIN_NAME,
    orgName: process.env.WAYPOINT_ORG_NAME,
  });
}
