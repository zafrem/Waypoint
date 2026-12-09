import { ChildProcess, spawn } from 'child_process';
import { existsSync, mkdirSync } from 'fs';
import { resolve } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { AgentName, getConfig, isAgentName } from '../config/index.js';
import { filterCurrentGoals, getGoalsByOrgIds } from '../models/goal.js';
import { getOrganizationById, getOrganizationPath } from '../models/organization.js';
import { User } from '../models/types.js';
import { getOrganizationMcpStatus } from './mcpAccess.js';
import { canViewGoal } from './planAccess.js';
import { buildStandardsSkill } from './standardsSkill.js';

export type AgentRunStatus = 'running' | 'succeeded' | 'failed' | 'stopped' | 'timed_out';

export interface AgentRun {
  id: string;
  orgId: string;
  startedBy: string;
  task: string;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  output: string;
  /** The agent's final answer: Claude's `result` event, or plain stdout for other commands. */
  answer: string;
}

export const MAX_TASK_LENGTH = 20_000;
const MAX_OUTPUT = 1_000_000;
const RUNS_KEPT_PER_ORG = 20;

// Runs live in memory only: they are lost when the server restarts.
const runs: AgentRun[] = [];
const processes = new Map<string, ChildProcess>();
const busyProjects = new Map<string, string>(); // run id -> project folder in use

export function agentFor(org: { agent: string | null }): AgentName {
  return isAgentName(org.agent) ? org.agent : 'claude';
}

/** The configured project folder of the organization or its nearest ancestor, if any. */
export function projectDirFor(orgId: string): string | null {
  const { agentProjects } = getConfig();
  for (const org of getOrganizationPath(orgId).reverse()) {
    const dir = agentProjects.get(org.name.toLowerCase());
    if (dir) return resolve(dir);
  }
  return null;
}

/** The organization's inherited guidelines, current goals and vocabulary, followed by the task. */
export function buildAgentPrompt(orgId: string, task: string, viewer: User): string {
  const path = getOrganizationPath(orgId);
  const org = path[path.length - 1];
  const parts = [`You are the agent for the organization "${org.name}" (${path.map((o) => o.name).join(' > ')}).`];

  const guidelines = path.filter((o) => o.aiGuidelines?.trim());
  if (guidelines.length) {
    parts.push('## Guidelines', ...guidelines.map((o) => `### ${o.name}\n${o.aiGuidelines!.trim()}`));
  }

  const goals = filterCurrentGoals(getGoalsByOrgIds(path.map((o) => o.id))).filter((g) => canViewGoal(viewer, g));
  if (goals.length) {
    parts.push('## Current goals', goals.map((g) => `- ${g.title}${g.description ? `: ${g.description}` : ''}`).join('\n'));
  }

  const skill = buildStandardsSkill(orgId, viewer);
  if (skill) parts.push(skill.content.replace(/^---\n[\s\S]*?\n---\n/, '').trim());

  parts.push('## Task', task);
  return parts.join('\n\n');
}

/** Claude Code style: "● " leads each message, continuation lines are indented under it. */
function bullet(text: string): string {
  if (!text) return '';
  return `● ${text.split('\n').join('\n  ')}\n`;
}

function toolArgument(input: any): string {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'prompt']) {
    if (typeof input[key] === 'string') return input[key].split('\n')[0].slice(0, 160);
  }
  return JSON.stringify(input).slice(0, 160);
}

const RESULT_LINES = 5;

/** A tool result hangs under its call as "  ⎿  ...", shortened like Claude Code does. */
function toolResult(content: unknown): string {
  const text = Array.isArray(content)
    ? content.map((part: any) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
    : typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const lines = text.replace(/\s+$/, '').split('\n');
  if (!lines[0]) return '';
  const shown = lines.slice(0, RESULT_LINES).map((line, i) => `${i === 0 ? '  ⎿  ' : '     '}${line.slice(0, 200)}`);
  if (lines.length > RESULT_LINES) shown.push(`     … +${lines.length - RESULT_LINES} lines`);
  return shown.join('\n') + '\n';
}

/** Turn one line of agent output into terminal text. Claude's stream-json events are summarised. */
export function formatOutputLine(line: string): string {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return line + '\n';
  }
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') return line + '\n';

  if (event.type === 'assistant') {
    return (event.message?.content ?? [])
      .map((block: any) => {
        if (block.type === 'text') return bullet(String(block.text ?? '').trim());
        if (block.type === 'tool_use') return bullet(`${block.name}(${toolArgument(block.input)})`);
        return '';
      })
      .join('');
  }
  if (event.type === 'user') {
    return (Array.isArray(event.message?.content) ? event.message.content : [])
      .filter((block: any) => block.type === 'tool_result')
      .map((block: any) => toolResult(block.content))
      .join('');
  }
  if (event.type === 'result') return event.is_error ? `error: ${event.result ?? event.subtype}\n` : '';
  return '';
}

function append(run: AgentRun, text: string): void {
  if (!text || run.output.length >= MAX_OUTPUT) return;
  run.output += text.slice(0, MAX_OUTPUT - run.output.length);
  if (run.output.length >= MAX_OUTPUT) run.output += '\n[output truncated]\n';
}

/** The child must not inherit Waypoint's own settings (session secret, admin password, ...). */
function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('WAYPOINT_')));
}

function kill(child: ChildProcess): void {
  try {
    // Negative pid: the whole process group, so tools started by the agent stop too.
    if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    // already gone
  }
}

process.on('exit', () => processes.forEach(kill));

export function listRuns(orgId: string): AgentRun[] {
  return runs.filter((r) => r.orgId === orgId).reverse();
}

export function getRun(id: string): AgentRun | null {
  return runs.find((r) => r.id === id) ?? null;
}

export function stopRun(id: string, status: AgentRunStatus = 'stopped'): boolean {
  const run = getRun(id);
  const child = processes.get(id);
  if (!run || !child || run.status !== 'running') return false;
  run.status = status;
  kill(child);
  return true;
}

/** Start the configured agent command for an organization. Throws with a user-facing message. */
export interface StartOptions {
  /** Directory name under the agent workdir. Defaults to the organization, so units can share one. */
  workdirKey?: string;
  /** Shown in the run history instead of the full task text. */
  label?: string;
  onFinish?: (run: AgentRun) => void;
}

export function startRun(orgId: string, task: string, viewer: User, options: StartOptions = {}): AgentRun {
  const config = getConfig();
  if (!config.agentsEnabled) throw new Error('Agents are disabled on this server.');
  const org = getOrganizationById(orgId);
  if (!org) throw new Error('Organization not found.');
  if (!org.isAi) throw new Error('Only AI organizations can launch an agent.');
  if (getOrganizationMcpStatus(org).disabled) throw new Error('AI access is disabled for this organization.');
  const text = task.trim();
  if (!text || text.length > MAX_TASK_LENGTH) {
    throw new Error(`Enter a task of at most ${MAX_TASK_LENGTH} characters.`);
  }
  if (runs.some((r) => r.orgId === orgId && r.status === 'running' && processes.has(r.id))) {
    throw new Error('An agent is already running for this organization.');
  }

  const activeCount = runs.filter((r) => r.status === 'running' && processes.has(r.id)).length;
  if (activeCount >= config.agentMaxConcurrent) {
    throw new Error(`At most ${config.agentMaxConcurrent} agents can run at once.`);
  }

  const project = projectDirFor(orgId);
  if (project && !existsSync(project)) throw new Error(`Project folder not found: ${project}`);
  // Agents in one project folder take turns, so they cannot overwrite each other's work.
  if (project && [...busyProjects.values()].includes(project)) {
    throw new Error('Another agent is working in this project folder. Try again when it finishes.');
  }

  const prompt = buildAgentPrompt(orgId, text, viewer);
  const cwd = project ?? resolve(config.agentWorkdir, (options.workdirKey ?? orgId).replace(/[^a-zA-Z0-9_-]/g, '_'));
  mkdirSync(cwd, { recursive: true });

  const run: AgentRun = {
    id: uuidv4(),
    orgId,
    startedBy: viewer.id,
    task: options.label ?? text,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    output: '',
    answer: '',
  };
  runs.push(run);
  const old = listRuns(orgId).slice(RUNS_KEPT_PER_ORG);
  for (const r of old) runs.splice(runs.indexOf(r), 1);

  // No shell: the command comes from server configuration and the prompt goes in on stdin.
  const [command, ...args] = config.agentCommands[agentFor(org)];
  const child = spawn(command, args, { cwd, env: childEnv(), detached: process.platform !== 'win32' });
  processes.set(run.id, child);
  if (project) busyProjects.set(run.id, project);
  const timer = setTimeout(() => stopRun(run.id, 'timed_out'), config.agentTimeoutMs);

  let pending = '';
  let plain = '';
  let result: string | null = null;
  const consume = (line: string) => {
    let event: any = null;
    try {
      event = JSON.parse(line);
    } catch {
      // not a stream-json event
    }
    if (event?.type === 'result' && typeof event.result === 'string') result = event.result;
    else if (typeof event?.type !== 'string' && plain.length < MAX_OUTPUT) plain += line + '\n';
    append(run, formatOutputLine(line));
  };
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    lines.forEach(consume);
    if (pending.length > MAX_OUTPUT) pending = '';
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => append(run, chunk));

  const finish = (status: AgentRunStatus) => {
    if (!processes.delete(run.id)) return;
    busyProjects.delete(run.id);
    clearTimeout(timer);
    if (pending) consume(pending);
    run.answer = result ?? plain;
    if (run.status === 'running') run.status = status;
    run.finishedAt = new Date().toISOString();
    try {
      options.onFinish?.(run);
    } catch (error) {
      console.error('Agent completion handler failed:', error);
    }
  };
  child.on('error', (error) => {
    append(run, `Could not start "${command}": ${error.message}\n`);
    finish('failed');
  });
  child.on('close', (code) => finish(code === 0 ? 'succeeded' : 'failed'));

  child.stdin!.on('error', () => {}); // the command may exit without reading the prompt
  child.stdin!.end(prompt);

  return run;
}
