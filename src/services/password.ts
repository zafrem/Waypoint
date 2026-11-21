import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'crypto';
import { getDb } from '../db/index.js';

export const MIN_PASSWORD_LENGTH = 10;

const KEY_LENGTH = 64;
const PARAMS = { N: 16384, r: 8, p: 1 };

/** `scrypt$<salt b64>$<hash b64>`; parameters are fixed, so the format only needs salt and hash. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LENGTH, PARAMS);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const [scheme, saltB64, hashB64] = (stored ?? '').split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return Promise.resolve(false);
  const expected = Buffer.from(hashB64, 'base64');
  return new Promise((resolve) => {
    scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, PARAMS, (err, derived) => {
      resolve(!err && derived.length === expected.length && timingSafeEqual(derived, expected));
    });
  });
}

/** Credentials of the account created on first run. The password must be changed at first login. */
export const DEFAULT_ADMIN_USERNAME = 'admin';
export const DEFAULT_ADMIN_PASSWORD = 'password';

export function getPasswordHash(userId: string): string | null {
  const row = getDb().prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as
    | { password_hash: string | null }
    | undefined;
  return row?.password_hash ?? null;
}

export function hasPassword(userId: string): boolean {
  return getPasswordHash(userId) !== null;
}

export function mustChangePassword(userId: string): boolean {
  const row = getDb().prepare('SELECT must_change_password AS m FROM users WHERE id = ?').get(userId) as
    | { m: number }
    | undefined;
  return row?.m === 1;
}

/** Why a new password is unacceptable, or null when it is fine. */
export function passwordPolicyError(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password === DEFAULT_ADMIN_PASSWORD) return 'Choose a password other than the default.';
  return null;
}

export interface SetPasswordOptions {
  /** Force the user to choose a new password at next login (used for the default credentials). */
  mustChange?: boolean;
  /** Skip the length/default checks (only for the built-in default password). */
  skipPolicy?: boolean;
}

/** Throws if the password breaks the policy or the user does not exist. */
export function setUserPassword(userId: string, password: string, options: SetPasswordOptions = {}): void {
  if (!options.skipPolicy) {
    const problem = passwordPolicyError(password);
    if (problem) throw new Error(problem);
  }
  const result = getDb()
    .prepare('UPDATE users SET password_hash = ?, must_change_password = ?, updated_at = ? WHERE id = ?')
    .run(hashPassword(password), options.mustChange ? 1 : 0, new Date().toISOString(), userId);
  if (result.changes === 0) throw new Error('User not found.');
}

// Failed-login throttle (in memory): 5 failures per key per 15 minutes.
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; resetAt: number }>();

export function isLoginThrottled(key: string, now = Date.now()): boolean {
  const entry = failures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= now) {
    failures.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

export function recordLoginFailure(key: string, now = Date.now()): void {
  const entry = failures.get(key);
  if (!entry || entry.resetAt <= now) failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
  else entry.count += 1;
}

export function clearLoginFailures(key: string): void {
  failures.delete(key);
}

/** Forget all recorded failures (used by tests). */
export function resetLoginThrottle(): void {
  failures.clear();
}
