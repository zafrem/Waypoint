import { getDb, closeDb } from './db/index.js';
import { startMcpServer } from './mcp/index.js';
import { startWebServer } from './web/index.js';
import { bootstrapFromEnv } from './db/bootstrap.js';
import { getConfig } from './config/index.js';

async function main(): Promise<void> {
  const config = getConfig();

  // Initialize database
  getDb();

  // First run: create the initial admin (default login admin / password, changed at first login)
  const created = config.webEnabled ? bootstrapFromEnv() : null;
  if (created) {
    console.error(`Created initial admin "${created.admin.email}" in "${created.organization.name}" (user id ${created.admin.id}).`);
    if (created.usesDefaultPassword) {
      console.error('Default login is admin / password. You will be required to change the password at first login.');
      if (config.webHost !== '127.0.0.1') {
        console.error('WARNING: the web UI is network-reachable while the default password is active. Sign in and change it now.');
      }
    }
  }
  if (config.webEnabled && config.webSessionSecret === 'change-me-in-production' && config.webHost !== '127.0.0.1') {
    console.error('WARNING: WAYPOINT_SESSION_SECRET is the default value. Set a long random secret.');
  }

  // Start web server (if enabled) — writes to stderr so stdout remains clean for MCP stdio JSON-RPC
  if (config.webEnabled) {
    await startWebServer();
  }

  // Without the MCP server nothing else handles these, and running agents would outlive us:
  // exiting through process.exit lets their 'exit' handler stop them.
  if (!config.mcpEnabled) {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        closeDb();
        process.exit(0);
      });
    }
  }

  // Start MCP server (stdio); disabled in web-only deployments such as the Docker image
  if (config.mcpEnabled) {
    await startMcpServer();
  } else if (!config.webEnabled) {
    throw new Error('Both the web UI and the MCP server are disabled; nothing to run.');
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  closeDb();
  process.exit(1);
});
