#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { getUserByEmail } from '../dist/models/user.js';
import { setUserPassword } from '../dist/services/password.js';
import { getDb, closeDb } from '../dist/db/index.js';

// Usage: npm run set-password -- --email admin --password "a long new password"
// Use this to give an existing admin a password (e.g. after importing data) or to recover access.
const { values } = parseArgs({ options: { email: { type: 'string' }, password: { type: 'string' } } });
if (!values.email || !values.password) {
  console.error('Usage: npm run set-password -- --email <login> --password <new password>');
  process.exit(1);
}

try {
  getDb();
  const user = getUserByEmail(values.email.trim().toLowerCase());
  if (!user) throw new Error(`No user with login "${values.email}".`);
  setUserPassword(user.id, values.password);
  console.log(`Password updated for ${user.email}.`);
} catch (error) {
  console.error('Error:', error.message);
  process.exit(1);
} finally {
  closeDb();
}
