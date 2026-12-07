import { randomBytes } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/index.js';
import {
  createOrganization,
  getAllOrganizations,
  getChildOrganizations,
  getOrganizationById,
  updateOrganization,
} from '../models/organization.js';
import { getUserById } from '../models/user.js';
import { Organization, User, WorkspaceStatus } from '../models/types.js';
import { isAgentName } from '../config/index.js';
import { AgentRun, listRuns, startRun, stopRun } from './agentRunner.js';
import { getOrganizationMcpStatus } from './mcpAccess.js';
import { createFromTemplate } from './orgTemplates.js';

/** queued: waiting for its unit. running: an agent has it. waiting: needs the manager. done: closed. */
export type TopicStatus = 'queued' | 'running' | 'waiting' | 'done';

export interface Topic {
  id: string;
  workspaceId: string;
  /** The unit that has the topic; null while it is with the manager. */
  orgId: string | null;
  title: string;
  body: string;
  status: TopicStatus;
  /** Agent-to-agent handoffs since a person last touched the topic. */
  hops: number;
  createdAt: string;
  updatedAt: string;
}

export interface TopicEvent {
  topicId: string;
  actor: string;
  note: string;
  createdAt: string;
}

export interface WorkspaceCounts {
  running: number;
  waiting: number;
  queued: number;
  done: number;
}

export interface WorkspaceSummary {
  organization: Organization;
  status: WorkspaceStatus;
  units: number;
  auto: boolean;
  counts: WorkspaceCounts;
}

export interface CreateWorkspaceInput {
  name?: string;
  parentId?: string | null;
  description?: string | null;
  units?: string[];
  templateId?: string | null;
}

/** After this many handoffs without a person, the topic goes to the manager. Stops agent loops. */
export const MAX_HOPS = 8;
const MAX_NEW_TOPICS_PER_RUN = 5;
const MAX_TEXT = 8_000;
const DEFAULT_WORKSPACE_UNITS = ['Planning', 'Development', 'QA'];

const COLUMNS = `id, workspace_id AS workspaceId, org_id AS orgId, title, body, status, hops,
  created_at AS createdAt, updated_at AS updatedAt`;

// In memory on purpose: automatic dispatch is always off after a restart.
const autoWorkspaces = new Map<string, string>(); // workspace id -> admin user id
const activeTopics = new Map<string, { runId: string; orgId: string; workspaceId: string }>();

function isEnabledAi(org: Organization): boolean {
  return org.isAi && !getOrganizationMcpStatus(org).disabled;
}

/** True if org has at least one direct enabled AI child unit. */
function hasDirectAiUnit(orgId: string, childrenByParent?: Map<string, Organization[]>): boolean {
  const children = childrenByParent ? (childrenByParent.get(orgId) ?? []) : getChildOrganizations(orgId);
  return children.some(isEnabledAi);
}

/**
 * The AI organizations owned by a workspace that are allowed to run.
 * Descends through non-AI intermediate folders, but stops at child organizations that are
 * themselves separate workspaces (have their own direct AI units) so multiple workspaces stay isolated.
 */
export function workspaceUnits(workspaceId: string): Organization[] {
  const root = getOrganizationById(workspaceId);
  if (!root) return [];

  const result: Organization[] = [];
  if (isEnabledAi(root)) result.push(root);

  const queue = getChildOrganizations(workspaceId);
  while (queue.length > 0) {
    const child = queue.shift()!;
    if (isEnabledAi(child)) {
      result.push(child);
      continue;
    }
    if (!child.isAi && !hasDirectAiUnit(child.id)) {
      queue.push(...getChildOrganizations(child.id));
    }
  }
  return result;
}

export function getWorkspaceStatus(workspaceId: string): WorkspaceStatus {
  return getOrganizationById(workspaceId)?.workspaceStatus ?? 'active';
}

function assertWorkspaceOpen(workspaceId: string, action: 'mutate' | 'run'): Organization {
  const org = getOrganizationById(workspaceId);
  if (!org) throw new Error('Workspace not found.');
  if (org.workspaceStatus === 'closed') {
    throw new Error('This workspace is closed. Reopen it first.');
  }
  if (action === 'run' && org.workspaceStatus === 'paused') {
    throw new Error('This workspace is paused. Resume it first.');
  }
  return org;
}

const STATUS_ORDER: Record<WorkspaceStatus, number> = { active: 0, paused: 1, closed: 2 };

/**
 * Organizations that can be opened as a workspace: those with at least one direct AI unit,
 * existing topics, or a non-active (paused/closed) workspace status.
 */
export function listWorkspaces(): WorkspaceSummary[] {
  const allOrgs = getAllOrganizations();
  const childrenByParent = new Map<string, Organization[]>();
  for (const org of allOrgs) {
    if (!org.parentId) continue;
    const list = childrenByParent.get(org.parentId) ?? [];
    list.push(org);
    childrenByParent.set(org.parentId, list);
  }

  const topicRows = getDb()
    .prepare('SELECT workspace_id, status, COUNT(*) AS n FROM topics GROUP BY workspace_id, status')
    .all() as Array<{ workspace_id: string; status: TopicStatus; n: number }>;

  const countsByWorkspace = new Map<string, WorkspaceCounts>();
  for (const row of topicRows) {
    const counts = countsByWorkspace.get(row.workspace_id) ?? { running: 0, waiting: 0, queued: 0, done: 0 };
    counts[row.status] = row.n;
    countsByWorkspace.set(row.workspace_id, counts);
  }

  return allOrgs
    .filter(
      (org) =>
        hasDirectAiUnit(org.id, childrenByParent) ||
        countsByWorkspace.has(org.id) ||
        org.workspaceStatus !== 'active'
    )
    .map((organization) => ({
      organization,
      status: organization.workspaceStatus,
      units: workspaceUnits(organization.id).filter((u) => u.id !== organization.id).length,
      auto: isAuto(organization.id),
      counts: countsByWorkspace.get(organization.id) ?? { running: 0, waiting: 0, queued: 0, done: 0 },
    }))
    .sort(
      (a, b) =>
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        a.organization.name.localeCompare(b.organization.name)
    );
}

/** Create a new workspace organization with its initial AI units (or from a saved template). */
export function createWorkspace(input: CreateWorkspaceInput): Organization {
  const parentId = input.parentId?.trim() || null;
  if (parentId && !getOrganizationById(parentId)) {
    throw new Error('Parent organization not found.');
  }

  const requestedUnits = (input.units ?? [])
    .map((u) => u.trim())
    .filter(Boolean)
    .filter((u, idx, arr) => arr.findIndex((x) => x.toLowerCase() === u.toLowerCase()) === idx);

  if (input.templateId?.trim()) {
    const created = createFromTemplate(input.templateId.trim(), parentId, input.name?.trim() || undefined);
    const existingUnits = workspaceUnits(created.id).filter((u) => u.id !== created.id);
    if (requestedUnits.length > 0) {
      for (const unitName of requestedUnits) {
        if (!existingUnits.some((u) => u.name.toLowerCase() === unitName.toLowerCase())) {
          addUnit(created.id, unitName, '');
        }
      }
    } else if (existingUnits.length === 0) {
      addUnit(created.id, 'Assistant', '');
    }
    return created;
  }

  const name = input.name?.trim() ?? '';
  if (!name) throw new Error('Give the workspace a name.');

  const workspace = createOrganization({
    name,
    parentId,
    description: input.description?.trim() || null,
    workspaceStatus: 'active',
  });

  const unitNames = requestedUnits.length > 0 ? requestedUnits : DEFAULT_WORKSPACE_UNITS;
  for (const unitName of unitNames) {
    createOrganization({
      parentId: workspace.id,
      name: unitName,
      isAi: true,
    });
  }

  return workspace;
}

/**
 * Transition a workspace between active, paused, and closed.
 * - Pausing disables auto-run, stops running agents, and returns in-flight topics to `queued`.
 * - Closing disables auto-run, stops running agents, and moves in-flight topics to `waiting` (read-only archive).
 * - Resuming / reopening sets status back to `active`.
 */
export function setWorkspaceStatus(
  workspaceId: string,
  status: WorkspaceStatus,
  actor: User
): Organization {
  const org = getOrganizationById(workspaceId);
  if (!org) throw new Error('Workspace not found.');
  if (status !== 'active' && status !== 'paused' && status !== 'closed') {
    throw new Error('Invalid workspace status.');
  }

  const updated = updateOrganization(workspaceId, { workspaceStatus: status })!;
  if (status === 'active') return updated;

  autoWorkspaces.delete(workspaceId);

  // Settle any active topic runs in this workspace before terminating their child processes,
  // so their async onFinish handlers see them removed from activeTopics and do not overwrite state.
  for (const [topicId, entry] of [...activeTopics.entries()]) {
    if (entry.workspaceId !== workspaceId) continue;
    activeTopics.delete(topicId);
    if (status === 'paused') {
      move(topicId, entry.orgId, 'queued');
      addEvent(topicId, actor.name, 'Workspace paused; returned to queue.');
    } else {
      move(topicId, null, 'waiting');
      addEvent(topicId, actor.name, 'Workspace closed; run stopped.');
    }
    stopRun(entry.runId);
  }

  // Also stop any ad-hoc agent runs currently active on this workspace's units.
  for (const u of workspaceUnits(workspaceId)) {
    for (const run of listRuns(u.id)) {
      if (run.status === 'running') stopRun(run.id);
    }
  }

  return updated;
}

export function getTopic(id: string): Topic | null {
  return (getDb().prepare(`SELECT ${COLUMNS} FROM topics WHERE id = ?`).get(id) as Topic | undefined) ?? null;
}

export function listTopics(workspaceId: string): Array<Topic & { events: TopicEvent[] }> {
  recoverInterrupted(workspaceId);
  const topics = getDb()
    .prepare(`SELECT ${COLUMNS} FROM topics WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 100`)
    .all(workspaceId) as Topic[];
  const events = getDb().prepare(
    'SELECT topic_id AS topicId, actor, note, created_at AS createdAt FROM topic_events WHERE topic_id = ? ORDER BY id'
  );
  return topics.map((t) => ({ ...t, events: events.all(t.id) as TopicEvent[] }));
}

function addEvent(topicId: string, actor: string, note: string): void {
  getDb()
    .prepare('INSERT INTO topic_events (topic_id, actor, note, created_at) VALUES (?, ?, ?, ?)')
    .run(topicId, actor, note.slice(0, MAX_TEXT), new Date().toISOString());
}

function move(topicId: string, orgId: string | null, status: TopicStatus, hops?: number): void {
  getDb()
    .prepare('UPDATE topics SET org_id = ?, status = ?, hops = COALESCE(?, hops), updated_at = ? WHERE id = ?')
    .run(orgId, status, hops ?? null, new Date().toISOString(), topicId);
}

/** Topics left "running" by a server restart go to the manager rather than being lost. */
function recoverInterrupted(workspaceId: string): void {
  const stuck = getDb()
    .prepare("SELECT id FROM topics WHERE workspace_id = ? AND status = 'running'")
    .all(workspaceId) as { id: string }[];
  for (const { id } of stuck) {
    if (activeTopics.has(id)) continue;
    move(id, null, 'waiting');
    addEvent(id, 'Waypoint', 'The agent run was interrupted.');
  }
}

function insertTopic(workspaceId: string, orgId: string | null, title: string, body: string, actor: string, hops: number): Topic {
  const id = uuidv4();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      'INSERT INTO topics (id, workspace_id, org_id, title, body, status, hops, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(id, workspaceId, orgId, title.slice(0, 200), body.slice(0, MAX_TEXT), orgId ? 'queued' : 'waiting', hops, now, now);
  addEvent(id, actor, 'Created the topic.');
  return getTopic(id)!;
}

function unit(workspaceId: string, orgId: string): Organization {
  const found = workspaceUnits(workspaceId).find((o) => o.id === orgId);
  if (!found) throw new Error('Choose an AI unit of this workspace.');
  return found;
}

export function createTopic(workspaceId: string, orgId: string, title: string, body: string, author: User): Topic {
  assertWorkspaceOpen(workspaceId, 'mutate');
  if (!title.trim()) throw new Error('Give the topic a title.');
  unit(workspaceId, orgId);
  const topic = insertTopic(workspaceId, orgId, title.trim(), body.trim(), author.name, 0);
  pump(workspaceId);
  return topic;
}

/** The manager answers a topic: send it (back) to a unit, or close it. */
export function replyToTopic(topicId: string, orgId: string | null, note: string, author: User): void {
  const topic = getTopic(topicId);
  if (!topic) throw new Error('Topic not found.');
  assertWorkspaceOpen(topic.workspaceId, 'mutate');
  if (topic.status === 'running') throw new Error('An agent is working on this topic. Stop it first.');
  if (orgId) {
    const target = unit(topic.workspaceId, orgId);
    move(topicId, orgId, 'queued', 0);
    addEvent(topicId, author.name, `Sent to ${target.name}. ${note.trim()}`.trim());
    pump(topic.workspaceId);
  } else {
    move(topicId, topic.orgId, 'done');
    addEvent(topicId, author.name, `Closed. ${note.trim()}`.trim());
  }
}

function taskText(topic: Topic, org: Organization, tag: string): string {
  const peers = workspaceUnits(topic.workspaceId).filter((o) => o.id !== org.id);
  const history = listTopics(topic.workspaceId).find((t) => t.id === topic.id)?.events ?? [];
  return [
    `You received a topic.\n\nTitle: ${topic.title}\n\n${topic.body}`,
    `History:\n${history.map((e) => `- ${e.actor}: ${e.note}`).join('\n')}`,
    `Other units:\n${peers.map((p) => `- ${p.name}${p.description ? `: ${p.description}` : ''}`).join('\n') || '- none'}`,
    `Do your unit's part. The working directory is shared by all units of this workspace.`,
    `Anything that deploys, spends money, deletes data, contacts people outside, or is otherwise hard to undo is a gray area: do not do it, escalate it to the manager.`,
    `Finish your answer with exactly one block in this form:\n\n\`\`\`${tag}\n{"action": "done", "note": "what you did"}\n\`\`\``,
    `"action" is one of: "done" (finished), "pass" (add "to": a unit name, to hand it on or send it back), "escalate" (the manager must decide; explain in "note").`,
    `You may also add "new_topics": [{"to": "unit name", "title": "...", "body": "..."}] to start further work.`,
  ].join('\n\n');
}

interface Decision {
  action?: unknown;
  to?: unknown;
  note?: unknown;
  new_topics?: unknown;
}

/** The last block tagged for this run. The tag is random, so quoted files or topic text cannot forge it. */
export function parseDecision(answer: string, tag: string): Decision | null {
  const blocks = [...answer.matchAll(new RegExp(`\`\`\`${tag}\\s*\\n([\\s\\S]*?)\`\`\``, 'g'))];
  if (!blocks.length) return null;
  try {
    const parsed = JSON.parse(blocks[blocks.length - 1][1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function settle(topicId: string, org: Organization, tag: string, run: AgentRun): void {
  // If pause/close already handled this topic, do not overwrite its state.
  if (!activeTopics.delete(topicId)) return;
  const topic = getTopic(topicId);
  if (!topic) return;
  const toManager = (note: string) => {
    move(topicId, null, 'waiting');
    addEvent(topicId, org.name, note);
  };

  const decision = run.status === 'succeeded' ? parseDecision(run.answer, tag) : null;
  if (!decision) {
    toManager(run.status === 'succeeded' ? 'Finished without saying what happens next.' : `The run ${run.status.replace('_', ' ')}.`);
    return;
  }

  const byName = (name: unknown) =>
    workspaceUnits(topic.workspaceId).find((o) => o.name.toLowerCase() === String(name ?? '').trim().toLowerCase());
  const note = String(decision.note ?? '').trim();
  const hops = topic.hops + 1;

  if (decision.action === 'done') {
    move(topicId, org.id, 'done', hops);
    addEvent(topicId, org.name, `Done. ${note}`.trim());
  } else if (decision.action === 'pass') {
    const target = byName(decision.to);
    if (!target) toManager(`Wanted to pass to unknown unit "${String(decision.to)}". ${note}`.trim());
    else if (hops >= MAX_HOPS) toManager(`Handoff limit reached; next would be ${target.name}. ${note}`.trim());
    else {
      move(topicId, target.id, 'queued', hops);
      addEvent(topicId, org.name, `Passed to ${target.name}. ${note}`.trim());
    }
  } else {
    toManager(`Needs your decision. ${note}`.trim());
  }

  const created = Array.isArray(decision.new_topics) ? decision.new_topics.slice(0, MAX_NEW_TOPICS_PER_RUN) : [];
  for (const item of created as Array<{ to?: unknown; title?: unknown; body?: unknown }>) {
    const title = String(item?.title ?? '').trim();
    if (!title) continue;
    const target = hops < MAX_HOPS ? byName(item.to) : undefined;
    // Without a valid recipient (or past the limit) the new topic waits for the manager.
    insertTopic(topic.workspaceId, target?.id ?? null, title, String(item.body ?? ''), org.name, hops);
  }
}

/** Hand a queued topic to its unit's agent. Throws if the agent cannot start now. */
export function dispatchTopic(topicId: string, viewer: User): AgentRun {
  const topic = getTopic(topicId);
  if (!topic || topic.status !== 'queued' || !topic.orgId) throw new Error('This topic is not queued for a unit.');
  assertWorkspaceOpen(topic.workspaceId, 'run');
  const org = unit(topic.workspaceId, topic.orgId);
  const tag = `waypoint-${randomBytes(6).toString('hex')}`;
  const run = startRun(org.id, taskText(topic, org, tag), viewer, {
    workdirKey: topic.workspaceId,
    label: `Topic: ${topic.title}`,
    onFinish: (finished) => {
      settle(topicId, org, tag, finished);
      // A freed project folder may unblock queued work in any auto-run workspace.
      for (const id of autoWorkspaces.keys()) pump(id);
    },
  });
  activeTopics.set(topicId, { runId: run.id, orgId: org.id, workspaceId: topic.workspaceId });
  move(topicId, org.id, 'running');
  addEvent(topicId, org.name, 'Started working.');
  return run;
}

export function isAuto(workspaceId: string): boolean {
  return autoWorkspaces.has(workspaceId);
}

export function setAuto(workspaceId: string, enabled: boolean, viewer: User): void {
  if (enabled) {
    assertWorkspaceOpen(workspaceId, 'run');
    autoWorkspaces.set(workspaceId, viewer.id);
    pump(workspaceId);
  } else {
    autoWorkspaces.delete(workspaceId);
  }
}

/** With auto mode on, start queued topics (oldest first) wherever a unit is free. */
function pump(workspaceId: string): void {
  if (getWorkspaceStatus(workspaceId) !== 'active') return;
  const userId = autoWorkspaces.get(workspaceId);
  if (!userId) return;
  const viewer = getUserById(userId);
  if (!viewer?.isAdmin) {
    autoWorkspaces.delete(workspaceId);
    return;
  }
  const queued = getDb()
    .prepare("SELECT id FROM topics WHERE workspace_id = ? AND status = 'queued' ORDER BY updated_at")
    .all(workspaceId) as { id: string }[];
  for (const { id } of queued) {
    try {
      dispatchTopic(id, viewer);
    } catch {
      // unit busy or concurrency limit: it stays queued until a run finishes
    }
  }
}

/** Rename a unit. Names stay unique within a workspace because agents hand topics over by name. */
export function renameUnit(workspaceId: string, orgId: string, name: string): Organization {
  const next = name.trim();
  if (!next) throw new Error('Give the unit a name.');
  const units = workspaceUnits(workspaceId);
  if (!units.some((o) => o.id === orgId)) throw new Error('Choose an AI unit of this workspace.');
  if (units.some((o) => o.id !== orgId && o.name.toLowerCase() === next.toLowerCase())) {
    throw new Error('A unit with that name already exists.');
  }
  return updateOrganization(orgId, { name: next })!;
}

/** Spin up a new AI unit directly under the workspace. */
export function addUnit(workspaceId: string, name: string, guidelines: string, agent?: string): Organization {
  assertWorkspaceOpen(workspaceId, 'mutate');
  if (!name.trim()) throw new Error('Give the unit a name.');
  const taken = workspaceUnits(workspaceId).some((o) => o.name.toLowerCase() === name.trim().toLowerCase());
  if (taken) throw new Error('A unit with that name already exists.');
  return createOrganization({
    parentId: workspaceId,
    name: name.trim(),
    aiGuidelines: guidelines.trim() || null,
    isAi: true,
    agent: isAgentName(agent) ? agent : null,
  });
}
