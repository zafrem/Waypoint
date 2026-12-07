/** The agents an organization can use. Their commands are server configuration, never web input. */
export const AGENTS = { claude: 'Claude Code', agy: 'Antigravity (agy)' } as const;
export type AgentName = keyof typeof AGENTS;

export function isAgentName(value: unknown): value is AgentName {
  return typeof value === 'string' && Object.hasOwn(AGENTS, value);
}

export interface Config {
  userId: string | undefined;
  dbPath: string;
  webEnabled: boolean;
  webHost: string;
  webPort: number;
  mcpEnabled: boolean;
  allowRemoteOrgManagement: boolean;
  agentsEnabled: boolean;
  agentCommands: Record<AgentName, string[]>;
  /** Organization name -> project folder its agents (and its units' agents) work in. */
  agentProjects: Map<string, string>;
  agentWorkdir: string;
  agentTimeoutMs: number;
  agentMaxConcurrent: number;
  webSessionSecret: string;
}

const words = (command: string) => command.split(/\s+/).filter(Boolean);

/** `Name=/path;Other=/path` */
function projects(value: string | undefined): Map<string, string> {
  const entries = (value ?? '')
    .split(';')
    .map((entry) => entry.split('='))
    .filter((parts) => parts.length >= 2)
    .map(([name, ...path]) => [name.trim().toLowerCase(), path.join('=').trim()] as const)
    .filter(([name, path]) => name && path);
  return new Map(entries);
}

export function getConfig(): Config {
  return {
    userId: process.env.WAYPOINT_USER_ID,
    dbPath: process.env.WAYPOINT_DB_PATH || './waypoint.db',
    webEnabled: process.env.WAYPOINT_WEB_ENABLED !== 'false',
    // Loopback by default: login is email-only, so do not expose it unless you front it with auth.
    webHost: process.env.WAYPOINT_WEB_HOST || '127.0.0.1',
    webPort: parseInt(process.env.WAYPOINT_WEB_PORT || '3000', 10),
    mcpEnabled: process.env.WAYPOINT_MCP_ENABLED !== 'false',
    // Running agents executes a program on this machine, so it is strictly opt-in.
    // Creating/deleting organizations from outside this machine. Environment only, so it cannot be
    // switched on from the web UI itself.
    allowRemoteOrgManagement: process.env.WAYPOINT_ALLOW_REMOTE_ORG_MANAGEMENT === 'true',
    agentsEnabled: process.env.WAYPOINT_AGENTS_ENABLED === 'true',
    agentCommands: {
      claude: words(process.env.WAYPOINT_AGENT_COMMAND || 'claude -p --output-format stream-json --verbose'),
      agy: words(process.env.WAYPOINT_AGY_COMMAND || 'agy --input-format text --output-format text'),
    },
    agentProjects: projects(process.env.WAYPOINT_AGENT_PROJECTS),
    agentWorkdir: process.env.WAYPOINT_AGENT_WORKDIR || './agent-workspaces',
    agentTimeoutMs: (parseInt(process.env.WAYPOINT_AGENT_TIMEOUT_SECONDS || '600', 10) || 600) * 1000,
    agentMaxConcurrent: parseInt(process.env.WAYPOINT_AGENT_MAX_CONCURRENT || '4', 10) || 4,
    webSessionSecret: process.env.WAYPOINT_SESSION_SECRET || 'change-me-in-production',
  };
}
