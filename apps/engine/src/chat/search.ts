import type { SearchHit } from '@tippi/protocol';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';

const LIMIT = 30;
/** Messages looked through for the chats they are in: the newest matches win. */
const MESSAGE_POOL = 300;
const AROUND = 60;

/** A `like` pattern matching `text` anywhere, its own `%` and `_` taken literally (escape `!`). */
function containing(text: string): string {
  return `%${text.toLowerCase().replace(/[!%_]/g, (char) => `!${char}`)}%`;
}

/** `column` in lower case, every letter: SQLite's lower() folds only ASCII. */
function folded(db: Db, column: string) {
  return db.kind === 'sqlite' ? sql`fold(${sql.ref(column)})` : sql`lower(${sql.ref(column)})`;
}

/** The text around the first match, shortened at both ends. */
function snippetOf(content: string, query: string): string {
  const flat = content.replace(/\s+/g, ' ');
  const at = flat.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, at - AROUND);
  const end = Math.min(flat.length, Math.max(at, 0) + query.length + AROUND);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

/**
 * ⌘K: chats whose title or messages contain the words, in every project, archived projects too,
 * most recently active first. Archived chats are left out, as from the sidebar. Case is ignored.
 */
export async function searchChats(db: Db, tenantId: string, query: string): Promise<SearchHit[]> {
  const pattern = containing(query);
  const [titled, messages] = await Promise.all([
    db.kysely
      .selectFrom('sessions')
      .select(['id', 'project_id', 'title', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('archived_at', 'is', null)
      .where(sql<boolean>`${folded(db, 'title')} like ${pattern} escape '!'`)
      .orderBy('updated_at', 'desc')
      .limit(LIMIT)
      .execute(),
    db.kysely
      .selectFrom('messages')
      .innerJoin('sessions', 'sessions.id', 'messages.session_id')
      .select([
        'sessions.id',
        'sessions.project_id',
        'sessions.title',
        'sessions.updated_at',
        'messages.content',
      ])
      .where('messages.tenant_id', '=', tenantId)
      .where('sessions.archived_at', 'is', null)
      .where(sql<boolean>`${folded(db, 'messages.content')} like ${pattern} escape '!'`)
      .orderBy('messages.created_at', 'desc')
      .limit(MESSAGE_POOL)
      .execute(),
  ]);
  const hits = new Map<string, SearchHit>();
  for (const row of titled) {
    hits.set(row.id, {
      sessionId: row.id,
      projectId: row.project_id,
      title: row.title,
      snippet: null,
      updatedAt: Number(row.updated_at),
    });
  }
  for (const row of messages) {
    if (hits.has(row.id)) continue;
    hits.set(row.id, {
      sessionId: row.id,
      projectId: row.project_id,
      title: row.title,
      snippet: snippetOf(row.content, query),
      updatedAt: Number(row.updated_at),
    });
  }
  return [...hits.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LIMIT);
}
