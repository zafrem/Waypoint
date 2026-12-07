<p align="center">
  <img src="images/Logo.png" alt="Waypoint Logo" width="200">
</p>

# Waypoint

Define the organization's goals hierarchically and inject them into AI assistants through Model Context Protocol (MCP) to ensure that individual work aligns with the organization's direction. It can also run AI agents for parts of that organization and pass work between them.

## What it does

- **Goal context over MCP:** goals, AI guidelines, execution plans and gray areas, inherited down the organization tree.
- **Shared vocabulary:** terminology and coding standards in Fideslang-style YAML, exportable as a [Claude Code skill](#use-as-a-skill-no-mcp-needed).
- **[Workspaces](#workspaces-and-topics):** AI units (for example Planning, Development, QA) with live terminals, passing topics to each other and to you.
- **[Agents per organization](#organization-agents):** Claude Code or Antigravity (`agy`), opt-in on the server.
- **[Templates](#organization-templates):** save an organization setup and reuse or share it.

## The Purpose Behind the Development

"I've been experimenting with 'Vibe coding' lately, and it’s fascinating how the same task can yield such different results depending on who's doing it. It made me wonder: even within the same organization, does everyone actually need different context to execute the same request? But surely, the organization's goals should be aligned, right? That train of thought led me to build this tool. I'm still testing its effectiveness, but the concept started there."

## Same Question, Different Answers

The same question gets a different, better-fitting answer depending on who asks, because each person's assistant receives their own team's goals and guidelines along with the company's.

> **"We're launching a new reporting dashboard next month. What should our plan be?"**

| Who | What the assistant steers toward | Driven by (seed data) |
|-----|----------------------------------|-----------------------|
| No context | Define scope, build an MVP, test, launch, iterate | Nothing, so the answer is generic |
| **Mike Williams**, Platform Team lead | Infrastructure as code on managed services, multi-region availability and cost estimate, monitoring and alerts before launch, backward-compatible APIs | Goal *Infrastructure as Code*; guidelines "default to managed services", "consider multi-region availability", "always consider monitoring and observability" |
| **David Lee**, Product Team lead | Feature flag with gradual rollout, web and mobile parity, a user-facing success metric, fit into the weekly release cadence | Goals *Feature Velocity*, *Code Quality*; guidelines "suggest feature flags for gradual rollouts", "consider mobile and web parity" |
| **Amanda White**, Enterprise Sales lead | Position it for multi-year strategic accounts, map it to Fortune 500 executive priorities, prepare security and procurement material before demos | Goals *Strategic Accounts*, *Expansion Revenue*; guidelines "map to executive priorities", "consider procurement and security requirements" |

These answers are illustrative: they are written by hand to show how the context steers a response, not captured from a model. The goals and guidelines are the real sample data created by `npm run seed`. Everyone also receives the company-wide guidelines, such as "always prioritize customer impact" and "maintain security and compliance in all technical decisions". To see exactly what an assistant receives, run the server as each user (`WAYPOINT_USER_ID=user-platform-lead`, `user-product-team-lead`, `user-enterprise-lead`) and read `waypoint://context/current_user`.

## Installation

Source and releases: **https://github.com/zafrem/Waypoint** (Node.js 20+ required for a source install).

### Option A: from source

```bash
git clone https://github.com/zafrem/Waypoint.git   # or download a release from /releases
cd Waypoint
npm install            # required first: the build needs the TypeScript compiler
npm run build

# Start (the first run creates the initial admin automatically)
npm start
```

Open http://localhost:3000 and sign in with the default admin: **`admin` / `password`**. You are required to set a new password (at least 10 characters) before you can do anything else. Then add organizations, users and goals from the admin pages.

The initial admin is only created while the database has no users. To choose the login and password up front, run `npm run init -- --email you@example.com --password "a long password" --name "Your Name" --org "Your Company"` before the first start (or set `WAYPOINT_ADMIN_EMAIL` / `WAYPOINT_ADMIN_PASSWORD`); a password you choose yourself is not forced to change. The MCP server runs as a user id, printed in the startup log; set it as `WAYPOINT_USER_ID`.

Forgot an admin password, or imported data without one? Run `npm run set-password -- --email admin --password "new long password"` on the server.

> `npm run seed` loads the **Acme Corp demo data** (including the admin `admin@acme.com` / `password`) and **wipes the database**. Use it to try Waypoint out, never on a real instance.

To run it in the background instead (web UI only), use `./waypoint.sh start`, then `stop`, `restart`, `status` or `logs`. It builds first, reads `.env`, and keeps its PID and log in `.waypoint/`.

### Option B: Docker

```bash
curl -O https://raw.githubusercontent.com/zafrem/Waypoint/main/docker-compose.yml
export WAYPOINT_SESSION_SECRET=$(openssl rand -hex 32)
docker compose up -d
```

> **The latest published image is `0.1.1`.** It predates password login, workspaces, agents and templates described here (it signs users in by email only). Until a newer release is tagged, use a source install for those, or build the image yourself with `docker build -t waypoint .`.

The image is [`zafrem/waypoint`](https://hub.docker.com/r/zafrem/waypoint) (built by the release workflow on each `v*` tag); data lives in the `waypoint-data` volume. The initial admin is created on first start: log in as `admin` / `password` and change the password when asked (or set `WAYPOINT_ADMIN_EMAIL` and `WAYPOINT_ADMIN_PASSWORD` beforehand). Because the container listens on all interfaces, sign in and change the default password right after starting it. The container runs the web UI only. To attach an MCP client to it, run the stdio server inside the container:

```json
{
  "mcpServers": {
    "waypoint": {
      "command": "docker",
      "args": ["exec", "-i", "-e", "WAYPOINT_MCP_ENABLED=true", "-e", "WAYPOINT_WEB_ENABLED=false",
               "-e", "WAYPOINT_USER_ID=<user id>", "waypoint", "node", "dist/index.js"]
    }
  }
}
```

### Security notes

- **Creating and deleting organizations works only from the server machine** (`http://localhost:...`). This includes loading templates, adding AI units and importing data. To allow it remotely, set `WAYPOINT_ALLOW_REMOTE_ORG_MANAGEMENT=true`. Docker sees all browser traffic as remote, so set it there if you need these actions. If you run a reverse proxy on the same machine, make sure it sends `X-Forwarded-For`, or its visitors look local. An organization can be deleted only once it has no sub-organizations, users or goals.
- **Admins sign in with a password; other users sign in by email alone** until an admin sets a password for them (`npm run set-password`). Anyone who can reach the UI and knows a non-admin's email can sign in as that user, so keep the UI on `127.0.0.1` (the default; `WAYPOINT_WEB_HOST`, and the Docker image uses `0.0.0.0`) or behind a VPN or authenticating proxy.
- The default `admin` / `password` is only valid until the first login changes it; nothing else is reachable until then. Do not leave a fresh network-exposed instance sitting with the default password.
- Passwords are stored as salted scrypt hashes. Failed logins are throttled (5 per email and per IP per 15 minutes, in memory).
- Set `WAYPOINT_SESSION_SECRET` to a long random value.
- Exports (`/settings/export`) contain all data; treat them as sensitive.

## Configuration

Create a `.env` file based on `.env.example`:

```bash
# User ID for the current session (required)
WAYPOINT_USER_ID=user-jane-smith

# Database file path (optional, defaults to ./waypoint.db)
WAYPOINT_DB_PATH=./waypoint.db

# First run only: create the initial admin when the database has no users
WAYPOINT_ADMIN_EMAIL=you@example.com

# Agents (off by default); see "Organization agents"
WAYPOINT_AGENTS_ENABLED=false
WAYPOINT_AGENT_PROJECTS=

# Web UI host/port (defaults 127.0.0.1 / 3000), session secret, and MCP on/off
WAYPOINT_WEB_HOST=127.0.0.1
WAYPOINT_SESSION_SECRET=<long random string>
WAYPOINT_MCP_ENABLED=true
```

See `.env.example` for every variable.

## Usage

### Starting the Server

```bash
WAYPOINT_USER_ID=user-jane-smith npm start
```

### Using with Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "waypoint": {
      "command": "node",
      "args": ["/path/to/Waypoint/dist/index.js"],
      "env": {
        "WAYPOINT_USER_ID": "user-jane-smith"
      }
    }
  }
}
```

### Using with Google Gemini

For Gemini clients that support MCP (like Gemini Developer API or compatible tools), use the standard server configuration:

```json
{
  "mcpServers": {
    "waypoint": {
      "command": "node",
      "args": ["/path/to/Waypoint/dist/index.js"],
      "env": {
        "WAYPOINT_USER_ID": "user-jane-smith"
      }
    }
  }
}
```

### Testing with MCP Inspector

```bash
WAYPOINT_USER_ID=user-jane-smith npx @modelcontextprotocol/inspector node dist/index.js
```

## Screenshots

The web UI, shown with the seeded sample data. The workspace board uses a scripted demo agent.

| | |
|---|---|
| <img src="images/waypoint_workspace_board.jpg" alt="Workspace board"><br><b>Workspace board</b><br>A topic travels from Planning to Development to QA, then waits for your decision; each unit has its own terminal. | <img src="images/waypoint_workspaces.jpg" alt="Workspaces"><br><b>Workspaces</b><br>Open, pause or close workspaces, or create one with its AI units. |
| <img src="images/waypoint_templates.jpg" alt="Templates"><br><b>Templates</b><br>Create organizations from saved setups, or load and save them as YAML files. | <img src="images/waypoint_app_settings.jpg" alt="App settings"><br><b>App settings</b><br>Server configuration, data export and import, and custom settings. |
| <img src="images/waypoint_dashboard.jpg" alt="Dashboard"><br><b>Dashboard</b><br>Totals and the expandable organization hierarchy, with each team’s leader and goal counts. | <img src="images/waypoint_organizations.jpg" alt="Organizations"><br><b>Organizations</b><br>Every organization in the tree, with its description and quick links to view or edit. |
| <img src="images/waypoint_users.jpg" alt="Users"><br><b>Users</b><br>All users with their organization and system role. | <img src="images/waypoint_admin_dashboard.jpg" alt="Admin dashboard"><br><b>Admin dashboard</b><br>Quick actions to add or import personnel and to create and manage goals. |
| <img src="images/waypoint_preferences.jpg" alt="User preferences"><br><b>User preferences</b><br>Theme, default goal visibility, locale, timezone and notifications. | |

## MCP Resources & Tools

### Resource

| URI | Description |
|-----|-------------|
| `waypoint://context/current_user` | Returns user context with goals and AI guidelines |

### Tools

| Tool | Description |
|------|-------------|
| `get_parent_goals` | Get goals from parent organizations for strategic context |
| `search_collaborator_goals` | Search goals across accessible organizations |
| `submit_question` | Submit a question about a goal from another team |
| `semantic_search` | Search goals across the organization for a topic, limited by your role and goal visibility (requires the `vector:search` permission) |
| `get_goal_plans` | Everyone's execution plans and the gray areas for a goal you work on |
| `update_my_plan` | Write or update your own execution plan for a goal you work on |
| `raise_gray_area` | Flag something unclear in a goal or a teammate's plan |
| `resolve_gray_area` | Record how a gray area was clarified |
| `lookup_standards` | Look up standard term definitions, variable/metadata field names (e.g. `membersrl`), and common functions |

## Terminology and Coding Standards

Organizations and goals can define shared **terminology, standard variable/metadata field names, and common functions** so every team and AI assistant follows the exact same conventions:

- Enter standards as YAML in the [Fideslang](https://ethyca.github.io/fideslang/) style: a top-level key per type, each holding a list of entries with `fides_key` (the identifier), `name`, `description`, and an optional `parent_key`:
  - Supported types: `term`, `variable`, `metadata`, `function`, `document`, `ui_element`, `template`.
  - Example:
    ```yaml
    term:
      - fides_key: membersrl
        name: Member Serial
        description: Unique identifier for a customer, consisting of 8 to 16 digits.
    function:
      - fides_key: isValidMemberSrl(membersrl)
        name: Validate Member Serial
        description: Returns true if membersrl is an 8-16 digit string.
    ```
- **Inherited down the hierarchy:** Standards defined on a parent organization (such as `Acme Corp`) or parent goals automatically flow into every child team's `waypoint://context/current_user` context and can be queried via the `lookup_standards` MCP tool.

### Use as a skill (no MCP needed)

The same vocabulary can be exported as a [Claude Code skill](https://docs.claude.com/en/docs/claude-code/skills) (`SKILL.md`: a glossary plus the Fideslang YAML source), so assistants load it without the MCP server:

- Web: **Download Skill** on an organization's page (`/organizations/<id>/skill`).
- CLI: `npm run export:skill -- "<organization name or id>" [skills dir]` writes `.claude/skills/<org>-terminology/SKILL.md`.

Standards are inherited from the organization's parents plus its current goals, so a team's skill includes company-wide terms.

### Saving, loading, and sharing data

Admins can use **Settings → Save & Share Data** to download all data as one JSON file (`/settings/export`) or upload such a file to restore it (`/settings/import`). Import replaces all current data and signs everyone out. Exports carry no passwords; existing passwords are kept for users matched by email, and the import is rejected unless the file contains an admin that already has a password. The CLI equivalents are `npm run export` and `npm run import`. To share only an organization's terminology, use **Export YAML** (Fideslang YAML, pasteable into another instance's organization edit page) or **Download Skill** on its page.

### Organization agents

For organizations marked as **AI organization** (a checkbox on the edit page, off by default and not inherited by child organizations), admins can launch an agent from the organization's page and follow its output in a terminal-style view. The agent receives the organization's inherited guidelines, current goals and vocabulary, followed by your task.

```bash
WAYPOINT_AGENTS_ENABLED=true npm start
```

- By default this runs [Claude Code](https://docs.claude.com/en/docs/claude-code) in print mode (`claude -p`), which must be installed and signed in on the server. Change it with `WAYPOINT_AGENT_COMMAND`; any program that reads a prompt from stdin works. The Docker image does not include an agent CLI.
- Each organization runs one agent at a time, in its own directory under `agent-workspaces/` (units running topics share their workspace's directory), with a 10 minute time limit (`WAYPOINT_AGENT_TIMEOUT_SECONDS`).
- **Each organization has its own agent**: choose Claude Code or Antigravity (`agy`) on its edit page. Their commands are set with `WAYPOINT_AGENT_COMMAND` and `WAYPOINT_AGY_COMMAND`.
- To work on a real project, set `WAYPOINT_AGENT_PROJECTS="Waypoint=/path/to/Waypoint"`. The organization of that name and its units then run in that folder, one agent at a time. To let them edit files, add `--permission-mode acceptEdits` to the Claude command and `--mode accept-edits` to the agy command.
- The **Agents** page opens several AI organizations side by side, each with its own task and output (at most 4 running at once, `WAYPOINT_AGENT_MAX_CONCURRENT`).
- The view is output only: you cannot type into a running agent or answer its permission prompts.
- **This runs a program with the server user's permissions and credentials.** The working directory is not a sandbox, and your own Claude Code permission settings apply. Enable it only on a machine you control. Run history is kept in memory and is lost on restart.

### Organization templates

Save an organization's guidelines, standards, AI flag and (optionally) sub-organizations with **Save as Template** on its page. On the **Templates** page, admins can create a new organization from a template, load it into an existing one, save it to a YAML file, or load a file from elsewhere. Users and goals are not included. Loading into an existing organization replaces its guidelines and standards (where the template has them) and AI flag, adds missing sub-organizations, and never re-enables disabled MCP access. Template guidelines are given to AI assistants, so review files from others before using them.

### Workspaces and topics

A workspace is any organization with AI organizations below it, for example a project with **Planning**, **Development** and **QA** units. Create one under **Workspaces** (name it and list its units, or start from a template). You are the manager, each unit has its own live terminal, and work moves between them as **topics**. Topics run only when agents are [enabled](#organization-agents).

- **Pause** stops running agents and puts their topics back in the queue; **Close** turns the workspace into a read-only archive until reopened.
- **Rename** a unit from its terminal's title bar. Names are unique within a workspace because agents hand topics over by name.

- Send a topic to a unit, then **Run now**, or turn on **Auto-run queued topics** (off by default and after every restart).
- When an agent finishes, it marks the topic done, passes it to another unit (or back), or escalates it to you. It can also open further topics. Failed or unclear runs come to you.
- Agents are told to escalate deployments, spending, deletion and other hard-to-undo actions. This is an instruction, not a technical barrier: the real limit is what permissions the agent command has.
- After 8 handoffs without you, a topic stops and waits for you.
- You can add an AI unit (for example DevOps) from the board. Units of a workspace share one working directory. In a configured project folder they take turns; otherwise two of them can edit the same files at once.
- By default `claude -p` cannot edit files without permission. To let development units change code, set for example `WAYPOINT_AGENT_COMMAND="claude -p --output-format stream-json --verbose --permission-mode acceptEdits"`.

## Quarterly and Annual Goals

A goal can be tagged with a period, so annual and quarterly OKRs live side by side:

- **Annual** goals use a year as the period (`2026`). **Quarterly** goals use `2026-Q3`.
- A quarterly goal can optionally support an annual goal ("Supports annual goal: ..."). Leave it empty for quarterly work that does not map to an annual goal.
- Goals with no period are ongoing and always shown.
- By default the MCP context and tools only include the **current year's and current quarter's** goals (plus any annual goal a current quarterly goal supports), so past quarters do not crowd the context. `get_parent_goals` and `search_collaborator_goals` accept `include_past_periods: true` to look further back.

Set the period in the admin UI under **Goals** (create or edit); the goals list can be filtered by period.

## Execution Plans and Gray Areas

Leaders define only the **objective** (title, description, key results). The people doing the work write the **execution plans**:

- A goal has **participants**, each with a role (`driver`, `contributor` or `reviewer`). The goal owner is a driver automatically. The owner or an admin adds and removes participants on the goal page (`/goals/<id>`).
- Each participant writes **their own plan** for the goal, on the goal page or with `update_my_plan`. Nobody edits someone else's plan.
- Anyone working on the goal can flag a **gray area**: something unclear in the goal or in a teammate's plan. Anyone on the goal can mark it resolved with a note on how it was clarified, so ambiguities are cleared up together rather than guessed at.
- **Plans are visible only to the people working on that goal** (plus admins). To everyone else the goal shows just the objective, and the MCP tools answer "not found" exactly as they would for a goal that does not exist. For goals you work on, the `current_user` context includes your plan, your teammates' plans and the open gray areas.

## Disabling MCP Access

Admins can switch off the MCP side (the `waypoint://context/current_user` resource, the `ask_with_context` prompt and all tools) for a single user or for a whole organization. Web login is not affected.

- Tick **Disable MCP access** on a user's or an organization's edit page (admins only).
- Disabling an organization also disables every user in it and in all of its sub-organizations. Disabling Engineering Department also covers the Platform, Product and QA teams.
- For a disabled user the MCP server simply does nothing: it lists no resource, no prompt and no tools, and any direct call fails as if it didn't exist. No notice or explanation is shown, and `ask_with_context` passes the question through without any context.
- The check runs on every request, so changing the flag takes effect without restarting the server.
- The user and organization lists show an **MCP off** badge, or **MCP off (inherited)** when it comes from a parent organization.
- The flag is included in `npm run export` / `npm run import`. Existing databases get the new columns automatically on the next start.

## Available Scripts

| Script | Description |
|--------|-------------|
| `npm install` | Install dependencies (run this first, and again whenever `package.json` changes) |
| `npm run build` | Compile TypeScript to JavaScript |
| `npm run start` | Start the MCP server |
| `npm run dev` | Build and start in one command |
| `npm run seed` | Wipe the database and load example data |
| `npm run init` | Create the first admin on an empty database |
| `npm run set-password` | Set or reset a user's password |
| `npm run export` / `import` | Back up or restore all data as JSON |
| `npm run export:skill` | Write an organization's vocabulary as a Claude Code skill |
| `npm test` | Build and run the tests |
| `./waypoint.sh start` | Run the web UI in the background (also `stop`, `restart`, `status`, `logs`) |

## Sample Users

After running `npm run seed`, the following users are available:

| User ID | Name | Organization |
|---------|------|--------------|
| `user-jane-smith` | Jane Smith | Platform Team |
| `user-ceo` | Alex Johnson | Acme Corp |
| `user-vp-engineering` | Sarah Chen | Engineering Department |
| `user-platform-lead` | Mike Williams | Platform Team |
| `user-product-team-lead` | David Lee | Product Team |
| `user-enterprise-lead` | Amanda White | Enterprise Sales Team |

## Documentation

- [Architecture](docs/architecture/README.md)
- [Example Hierarchy](docs/architecture/example-hierarchy.md)

