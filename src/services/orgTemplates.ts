import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { formatStandardsText, parseStandardsText } from '../models/goal.js';
import {
  createOrganization,
  getChildOrganizations,
  getOrganizationById,
  updateOrganization,
} from '../models/organization.js';
import { Organization, Standard } from '../models/types.js';

export interface OrgTemplate {
  id: string;
  name: string;
  content: string;
  createdAt: string;
}

interface TemplateNode {
  name: string;
  description?: string | null;
  ai_guidelines?: string | null;
  standards?: Record<string, unknown> | null;
  ai_organization?: boolean;
  agent?: 'claude' | 'agy';
  mcp_disabled?: boolean;
  children?: TemplateNode[];
}

const MAX_ORGANIZATIONS = 200;

const nodeSchema: z.ZodType<TemplateNode> = z.lazy(() =>
  z.object({
    name: z.string().trim().min(1),
    description: z.string().nullish(),
    ai_guidelines: z.string().nullish(),
    standards: z.record(z.unknown()).nullish(),
    ai_organization: z.boolean().optional(),
    agent: z.enum(['claude', 'agy']).optional(),
    mcp_disabled: z.boolean().optional(),
    children: z.array(nodeSchema).optional(),
  })
);

const templateSchema = z.object({
  waypoint_template: z.literal(1),
  name: z.string().trim().min(1),
  organization: nodeSchema,
});

function standardsOf(node: TemplateNode): Standard[] {
  return node.standards ? parseStandardsText(stringifyYaml(node.standards)) : [];
}

/** Parse and fully check a template file, so that applying it cannot fail half way. */
export function parseTemplate(content: string): z.infer<typeof templateSchema> {
  let template: z.infer<typeof templateSchema>;
  try {
    template = templateSchema.parse(parseYaml(content));
  } catch {
    throw new Error('Not a valid Waypoint organization template.');
  }
  let count = 0;
  const check = (node: TemplateNode) => {
    if (++count > MAX_ORGANIZATIONS) throw new Error(`A template may hold at most ${MAX_ORGANIZATIONS} organizations.`);
    standardsOf(node);
    node.children?.forEach(check);
  };
  check(template.organization);
  return template;
}

function toNode(org: Organization, includeChildren: boolean): TemplateNode {
  const standards = formatStandardsText(org.standards);
  const children = includeChildren ? getChildOrganizations(org.id).map((c) => toNode(c, true)) : [];
  return {
    name: org.name,
    ...(org.description ? { description: org.description } : {}),
    ...(org.aiGuidelines ? { ai_guidelines: org.aiGuidelines } : {}),
    ...(standards ? { standards: parseYaml(standards) } : {}),
    ...(org.isAi ? { ai_organization: true } : {}),
    ...(org.agent === 'claude' || org.agent === 'agy' ? { agent: org.agent } : {}),
    ...(org.mcpDisabled ? { mcp_disabled: true } : {}),
    ...(children.length ? { children } : {}),
  };
}

export function listTemplates(): OrgTemplate[] {
  return getDb()
    .prepare('SELECT id, name, content, created_at AS createdAt FROM org_templates ORDER BY name')
    .all() as OrgTemplate[];
}

export function getTemplate(id: string): OrgTemplate | null {
  return listTemplates().find((t) => t.id === id) ?? null;
}

export function deleteTemplate(id: string): void {
  getDb().prepare('DELETE FROM org_templates WHERE id = ?').run(id);
}

/** Store a template file. Names are unique so that saving never silently replaces one. */
export function addTemplate(content: string): OrgTemplate {
  const { name } = parseTemplate(content);
  if (listTemplates().some((t) => t.name === name)) {
    throw new Error(`A template named "${name}" already exists.`);
  }
  const id = uuidv4();
  getDb()
    .prepare('INSERT INTO org_templates (id, name, content, created_at) VALUES (?, ?, ?, ?)')
    .run(id, name, content, new Date().toISOString());
  return getTemplate(id)!;
}

/** Save an organization's setup (not its users or goals) as a template. */
export function saveOrganizationAsTemplate(orgId: string, name: string, includeChildren: boolean): OrgTemplate {
  const org = getOrganizationById(orgId);
  if (!org) throw new Error('Organization not found.');
  if (!name.trim()) throw new Error('Give the template a name.');
  return addTemplate(
    stringifyYaml(
      { waypoint_template: 1, name: name.trim(), organization: toNode(org, includeChildren) },
      { lineWidth: 0 }
    )
  );
}

function createFromNode(node: TemplateNode, parentId: string | null, name = node.name): Organization {
  const org = createOrganization({
    parentId,
    name,
    description: node.description ?? null,
    aiGuidelines: node.ai_guidelines ?? null,
    standards: standardsOf(node),
    mcpDisabled: node.mcp_disabled,
    isAi: node.ai_organization,
    agent: node.agent ?? null,
  });
  node.children?.forEach((child) => createFromNode(child, org.id));
  return org;
}

/** Add the template's child organizations that are missing by name; existing ones are not touched. */
function addMissingChildren(node: TemplateNode, parentId: string): void {
  const existing = getChildOrganizations(parentId);
  for (const child of node.children ?? []) {
    const match = existing.find((o) => o.name === child.name);
    if (match) addMissingChildren(child, match.id);
    else createFromNode(child, parentId);
  }
}

/** Create a new organization (and its children) from a template. */
export function createFromTemplate(templateId: string, parentId: string | null, name?: string): Organization {
  const template = getTemplate(templateId);
  if (!template) throw new Error('Template not found.');
  if (parentId && !getOrganizationById(parentId)) throw new Error('Parent organization not found.');
  const { organization } = parseTemplate(template.content);
  return getDb().transaction(() => createFromNode(organization, parentId, name?.trim() || organization.name))();
}

/**
 * Load a template into an existing organization: guidelines, standards and the AI flag are replaced
 * (only where the template has a value for the first two), and missing child organizations are added.
 * The organization keeps its name, and a template can disable MCP access but never re-enable it.
 */
export function applyTemplate(templateId: string, orgId: string): Organization {
  const template = getTemplate(templateId);
  const target = getOrganizationById(orgId);
  if (!template) throw new Error('Template not found.');
  if (!target) throw new Error('Organization not found.');
  const { organization } = parseTemplate(template.content);

  getDb().transaction(() => {
    updateOrganization(orgId, {
      ...(organization.ai_guidelines ? { aiGuidelines: organization.ai_guidelines } : {}),
      ...(organization.standards ? { standards: standardsOf(organization) } : {}),
      isAi: !!organization.ai_organization,
      ...(organization.agent ? { agent: organization.agent } : {}),
      mcpDisabled: target.mcpDisabled || !!organization.mcp_disabled,
    });
    addMissingChildren(organization, orgId);
  })();
  return getOrganizationById(orgId)!;
}
