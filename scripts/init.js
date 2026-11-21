#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { bootstrapAdmin } from '../dist/db/bootstrap.js';
import { getDb, closeDb } from '../dist/db/index.js';

// Usage: npm run init -- [--email you@example.com] [--password ...] [--name "Your Name"] [--org "Company"]
// With no options the admin is `admin` / `password` and must change the password at first login.
const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    password: { type: 'string' },
    name: { type: 'string' },
    org: { type: 'string' },
  },
});

try {
  getDb();
  const result = bootstrapAdmin({ email: values.email, password: values.password, name: values.name, orgName: values.org });
  if (!result) {
    console.error('This database already has users; init only works on an empty instance.');
    process.exit(1);
  }
  console.log(`Created organization "${result.organization.name}" and admin "${result.admin.email}".`);
  console.log(`Admin user id (for WAYPOINT_USER_ID): ${result.admin.id}`);
  if (result.usesDefaultPassword) {
    console.log('Login: admin / password. You must change the password at first login.');
  }
  console.log('Start with `npm start` and open http://localhost:3000');
} catch (error) {
  console.error('Error:', error.message);
  process.exit(1);
} finally {
  closeDb();
}
