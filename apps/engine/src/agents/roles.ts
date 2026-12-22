import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Access, RoleCategory, type RoleSummary } from '@tippi/protocol';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/** Frontmatter of a role file (`roles/<id>/role.md`). The Markdown body is the job description. */
export const RoleFrontmatter = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  name: z.string().min(1),
  /** The name a hired agent starts with, for the user to change. */
  agentName: z.string().min(1).max(80),
  category: RoleCategory,
  summary: z.string().min(1),
  /** A suggested first hire: listed first in its category and picked in the first run. */
  lead: z.boolean().default(false),
  /** Only connectors differ by role: every agent is hired with the same tools. */
  access: Access.pick({ connectors: true }).default({ connectors: [] }),
  /** What the agent says and offers when first hired (J1 step 4). */
  greeting: z.string().min(1),
  /** Requests it accepts from other agents, for the capability directory (MA-2). */
  accepts: z.array(z.object({ kind: z.enum(['ask', 'assign']), what: z.string() })).default([]),
});

/** An illustration in the folder's `avatar.svg`. It is shown as an image, so it never runs. */
const Avatar = z
  .string()
  .max(16_384)
  .regex(/^<svg[\s>]/, 'avatar.svg must be an SVG document');

export type Role = z.infer<typeof RoleFrontmatter> & { jobDescription: string; avatar: string };

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

/** Parse one role file. Role files are data: validated, never executed. */
export function parseRole(text: string, avatar: string, source: string): Role {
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
  const svg = Avatar.safeParse(avatar.trim());
  if (!svg.success)
    throw new Error(`${source}: ${svg.error.issues[0]?.message ?? 'invalid avatar.svg'}`);
  return { ...frontmatter.data, jobDescription, avatar: svg.data };
}

/** All roles in a directory of `<id>/role.md` files, each with its `<id>/avatar.svg`. */
export async function loadRoles(dir: string): Promise<Role[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const roles: Role[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, 'role.md');
    const avatar = await readFile(join(dir, entry.name, 'avatar.svg'), 'utf8');
    const role = parseRole(await readFile(file, 'utf8'), avatar, file);
    if (role.id !== entry.name) throw new Error(`${file}: id must match its folder name`);
    roles.push(role);
  }
  const order = (role: Role) => RoleCategory.options.indexOf(role.category);
  return roles.sort(
    (a, b) =>
      order(a) - order(b) || Number(b.lead) - Number(a.lead) || a.name.localeCompare(b.name),
  );
}

export function roleSummary(role: Role): RoleSummary {
  return {
    id: role.id,
    version: role.version,
    name: role.name,
    agentName: role.agentName,
    category: role.category,
    summary: role.summary,
    avatar: role.avatar,
    lead: role.lead,
    jobDescription: role.jobDescription,
  };
}
