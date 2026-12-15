import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Access, Authority, Budget, ModelAliasName, type RoleSummary } from '@dotkin/protocol';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/** Frontmatter of a role file (`roles/<id>/role.md`). The Markdown body is the job description. */
export const RoleFrontmatter = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  name: z.string().min(1),
  summary: z.string().min(1),
  icon: z.string().default('user'),
  /** One of the polished launch roles, listed first. */
  lead: z.boolean().default(false),
  model: z
    .object({ preferred: ModelAliasName, fallback: ModelAliasName.optional() })
    .default({ preferred: 'smart' }),
  access: Access.default({ connectors: [], tools: [] }),
  authority: Authority.default({}),
  budget: Budget.default({}),
  /** What the agent says and offers when first hired (J1 step 4). */
  greeting: z.string().min(1),
  /** Standing goals the agent proposes during its shadow week (PRO-1). */
  standingGoals: z.array(z.string()).default([]),
  /** Requests it accepts from other agents, for the capability directory (MA-2). */
  accepts: z.array(z.object({ kind: z.enum(['ask', 'assign']), what: z.string() })).default([]),
});

export type Role = z.infer<typeof RoleFrontmatter> & { jobDescription: string };

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

/** Parse one role file. Role files are data: validated, never executed. */
export function parseRole(text: string, source: string): Role {
  const match = FRONTMATTER.exec(text.replace(/\r\n/g, '\n'));
  if (!match?.[1] || match[2] === undefined) {
    throw new Error(`${source}: a role file starts with a --- frontmatter block`);
  }
  const frontmatter = RoleFrontmatter.safeParse(parseYaml(match[1]));
  if (!frontmatter.success) {
    throw new Error(
      `${source}: ${frontmatter.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  const jobDescription = match[2].trim();
  if (!jobDescription) throw new Error(`${source}: the job description (file body) is empty`);
  return { ...frontmatter.data, jobDescription };
}

/** All roles in a directory of `<id>/role.md` files. */
export async function loadRoles(dir: string): Promise<Role[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const roles: Role[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, 'role.md');
    const role = parseRole(await readFile(file, 'utf8'), file);
    if (role.id !== entry.name) throw new Error(`${file}: id must match its folder name`);
    roles.push(role);
  }
  return roles.sort((a, b) => Number(b.lead) - Number(a.lead) || a.name.localeCompare(b.name));
}

export function roleSummary(role: Role): RoleSummary {
  return {
    id: role.id,
    version: role.version,
    name: role.name,
    summary: role.summary,
    icon: role.icon,
    lead: role.lead,
  };
}
