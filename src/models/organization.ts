import { getDb } from '../db/index.js';
import {
  Organization,
  OrganizationRow,
  Standard,
  WorkspaceStatus,
  toOrganization,
} from './types.js';
import { v4 as uuidv4 } from 'uuid';

export interface CreateOrganizationInput {
  id?: string;
  parentId?: string | null;
  name: string;
  description?: string | null;
  aiGuidelines?: string | null;
  standards?: Standard[] | null;
  mcpDisabled?: boolean;
  isAi?: boolean;
  agent?: string | null;
  workspaceStatus?: WorkspaceStatus;
}

export interface UpdateOrganizationInput {
  name?: string;
  description?: string | null;
  aiGuidelines?: string | null;
  standards?: Standard[] | null;
  mcpDisabled?: boolean;
  isAi?: boolean;
  agent?: string | null;
  workspaceStatus?: WorkspaceStatus;
}

export function createOrganization(input: CreateOrganizationInput): Organization {
  const db = getDb();
  const id = input.id || uuidv4();
  const now = new Date().toISOString();

  const stmt = db.prepare(`
    INSERT INTO organizations (id, parent_id, name, description, ai_guidelines, standards, mcp_disabled, is_ai, workspace_status, agent, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    input.parentId ?? null,
    input.name,
    input.description ?? null,
    input.aiGuidelines ?? null,
    input.standards?.length ? JSON.stringify(input.standards) : null,
    input.mcpDisabled ? 1 : 0,
    input.isAi ? 1 : 0,
    input.workspaceStatus ?? 'active',
    input.agent ?? null,
    now,
    now
  );

  return getOrganizationById(id)!;
}

export function getOrganizationById(id: string): Organization | null {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM organizations WHERE id = ?');
  const row = stmt.get(id) as OrganizationRow | undefined;
  return row ? toOrganization(row) : null;
}

export function getAllOrganizations(): Organization[] {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM organizations ORDER BY name');
  const rows = stmt.all() as OrganizationRow[];
  return rows.map(toOrganization);
}

export function getOrganizationByName(name: string): Organization | null {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM organizations WHERE name = ?');
  const row = stmt.get(name) as OrganizationRow | undefined;
  return row ? toOrganization(row) : null;
}

export function getChildOrganizations(parentId: string): Organization[] {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM organizations WHERE parent_id = ? ORDER BY name');
  const rows = stmt.all(parentId) as OrganizationRow[];
  return rows.map(toOrganization);
}

export function getRootOrganizations(): Organization[] {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM organizations WHERE parent_id IS NULL ORDER BY name');
  const rows = stmt.all() as OrganizationRow[];
  return rows.map(toOrganization);
}

export function getOrganizationPath(orgId: string): Organization[] {
  const path: Organization[] = [];
  let current = getOrganizationById(orgId);

  while (current) {
    path.unshift(current);
    current = current.parentId ? getOrganizationById(current.parentId) : null;
  }

  return path;
}

export function getAllDescendants(orgId: string): Organization[] {
  const descendants: Organization[] = [];
  const queue = getChildOrganizations(orgId);

  while (queue.length > 0) {
    const org = queue.shift()!;
    descendants.push(org);
    queue.push(...getChildOrganizations(org.id));
  }

  return descendants;
}

export function updateOrganization(
  id: string,
  input: UpdateOrganizationInput
): Organization | null {
  const db = getDb();
  const existing = getOrganizationById(id);
  if (!existing) return null;

  const updates: string[] = [];
  const values: (string | number | null)[] = [];

  if (input.name !== undefined) {
    updates.push('name = ?');
    values.push(input.name);
  }
  if (input.description !== undefined) {
    updates.push('description = ?');
    values.push(input.description);
  }
  if (input.aiGuidelines !== undefined) {
    updates.push('ai_guidelines = ?');
    values.push(input.aiGuidelines);
  }
  if (input.standards !== undefined) {
    updates.push('standards = ?');
    values.push(input.standards?.length ? JSON.stringify(input.standards) : null);
  }
  if (input.agent !== undefined) {
    updates.push('agent = ?');
    values.push(input.agent);
  }
  if (input.isAi !== undefined) {
    updates.push('is_ai = ?');
    values.push(input.isAi ? 1 : 0);
  }
  if (input.mcpDisabled !== undefined) {
    updates.push('mcp_disabled = ?');
    values.push(input.mcpDisabled ? 1 : 0);
  }
  if (input.workspaceStatus !== undefined) {
    updates.push('workspace_status = ?');
    values.push(input.workspaceStatus);
  }

  if (updates.length === 0) return existing;

  updates.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  const stmt = db.prepare(`UPDATE organizations SET ${updates.join(', ')} WHERE id = ?`);
  stmt.run(...values);

  return getOrganizationById(id);
}

/** Delete an empty organization. Throws if it still has sub-organizations, users or goals. */
export function deleteOrganization(id: string): boolean {
  const db = getDb();
  const count = (sql: string) => (db.prepare(sql).get(id) as { n: number }).n;
  const blockers = [
    [count('SELECT COUNT(*) AS n FROM organizations WHERE parent_id = ?'), 'sub-organization(s)'],
    [count('SELECT COUNT(*) AS n FROM users WHERE org_id = ?'), 'user(s)'],
    [count('SELECT COUNT(*) AS n FROM goals WHERE org_id = ?'), 'goal(s)'],
  ].filter(([n]) => n);
  if (blockers.length) {
    throw new Error(`Remove its ${blockers.map(([n, what]) => `${n} ${what}`).join(', ')} first.`);
  }
  const tx = db.transaction(() => {
    // Topics it was working on go back to the manager instead of being stranded.
    db.prepare("UPDATE topics SET org_id = NULL, status = 'waiting' WHERE org_id = ? AND status != 'done'").run(id);
    return db.prepare('DELETE FROM organizations WHERE id = ?').run(id).changes > 0;
  });
  return tx();
}
