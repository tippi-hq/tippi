import { type Kysely, sql } from 'kysely';
import { z } from 'zod';
import { parseJson } from '../json.js';

const DEFAULTS = ['memory', 'web', 'files', 'shell', 'coding'];

/** The tools each role came with before this. An agent hired without a role had none. */
const HIRED_WITH: Record<string, string[]> = {
  bookkeeper: ['memory', 'files'],
  'chief-of-staff': ['memory', 'web'],
  'code-reviewer': ['memory', 'files', 'shell', 'coding'],
  'content-writer': ['memory', 'web', 'files'],
  'executive-assistant': ['memory', 'web'],
  'inbox-manager': ['memory'],
  'on-call-engineer': ['memory', 'web', 'files', 'shell'],
  'qa-tester': ['memory', 'files', 'shell', 'coding'],
  recruiter: ['memory', 'web', 'files'],
  researcher: ['memory', 'web', 'files'],
  'sales-rep': ['memory', 'web'],
  'seo-analyst': ['memory', 'web'],
  'software-engineer': ['memory', 'files', 'shell', 'coding'],
  'support-agent': ['memory', 'web', 'files'],
  // Roles since renamed: agents hired from them keep the old id.
  'coding-agent': ['memory', 'files', 'shell', 'coding'],
  'finance-watcher': ['memory', 'files'],
  'inbox-intern': ['memory', 'web'],
  writer: ['memory', 'web', 'files'],
};
/** Groups some roles once listed, which no longer grant anything. */
const RETIRED = ['browser', 'playbooks'];

const StoredAccess = z.looseObject({ tools: z.array(z.string()).default([]) });

/**
 * Every agent has every tool by default (TP-313). Agents already hired get them too, unless the
 * user changed their tools: a tool someone switched off stays off.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const agents = await sql<{ id: string; role_id: string | null; access: string }>`
    select id, role_id, access from agents`.execute(db);
  for (const agent of agents.rows) {
    const access = parseJson(StoredAccess, agent.access, 'agents.access');
    const hiredWith = agent.role_id === null ? [] : HIRED_WITH[agent.role_id];
    const current = access.tools.filter((tool) => !RETIRED.includes(tool));
    if (!hiredWith || !sameTools(current, hiredWith)) continue;
    const tools = [...new Set([...DEFAULTS, ...access.tools])];
    await sql`update agents set access = ${JSON.stringify({ ...access, tools })}
      where id = ${agent.id}`.execute(db);
  }
}

function sameTools(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((tool) => b.includes(tool));
}
