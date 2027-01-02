import { FINAL_TASK_STATES } from '@tippi/protocol';
import type { Kysely } from 'kysely';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { Database } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { LIVE_JOBS } from '../projects/project-store.js';
import type { Job, NewJob } from '../queue/job.js';
import type { Queue } from '../queue/queue.js';
import type { JobContext } from '../queue/worker.js';
import type { ChatStore } from './chat-store.js';

const SWEEP = 'auto-archive';
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AutoArchiveDeps {
  db: Db;
  clock: Clock;
  queue: Queue;
  chat: Pick<ChatStore, 'lockSession' | 'archiveIn'>;
}

/**
 * Archives chats left without activity for their project's number of days (TP-246), hourly.
 * Never a pinned chat, or one with a live scheduled job, or work unfinished or waiting on the user.
 */
export class AutoArchive {
  constructor(private readonly deps: AutoArchiveDeps) {}

  /** A maintenance job that is a sweep, not the nightly snapshot cleanup. */
  static owns(job: Job): boolean {
    return job.kind === 'maintenance' && job.payload.work === SWEEP;
  }

  /** Sweep now, at start and when a project's setting changes; the sweep keeps the hourly one. */
  async soon(tenantId: string): Promise<void> {
    // Not deduplicated: a sweep under way may have read the setting before it changed.
    await transaction(this.deps.db, (tx) =>
      this.deps.queue.enqueue(tx, this.#job(tenantId, this.deps.clock.now(), null)),
    );
  }

  /** A queued sweep, which keeps one hourly sweep queued as it completes. */
  async run(tenantId: string, context: JobContext): Promise<void> {
    await this.sweep(tenantId);
    await context.complete((tx) =>
      this.deps.queue.enqueue(
        tx,
        this.#job(tenantId, this.deps.clock.now() + SWEEP_EVERY_MS, `${SWEEP}:${tenantId}`),
      ),
    );
  }

  async sweep(tenantId: string): Promise<void> {
    const projects = await this.#projects(this.deps.db.kysely, tenantId);
    for (const project of projects) {
      const idle = await idleChats(this.deps.db.kysely, tenantId, project).execute();
      for (const { id } of idle) {
        await transaction(this.deps.db, async (tx) => {
          // Checked again with the chat held, against the setting as it is now: a message may
          // have come in, or the setting changed, since.
          const held = await this.deps.chat.lockSession(tx, tenantId, id);
          if (!held || held.archivedAt !== null) return;
          const [current] = await this.#projects(tx.db, tenantId, project.id);
          if (!current) return;
          const still = await idleChats(tx.db, tenantId, current)
            .where('sessions.id', '=', id)
            .executeTakeFirst();
          if (still) await this.deps.chat.archiveIn(tx, tenantId, id);
        });
      }
    }
  }

  /** Open projects with auto-archive on, each with the time its chats must be idle since. */
  async #projects(db: Kysely<Database>, tenantId: string, id?: string): Promise<Swept[]> {
    let query = db
      .selectFrom('projects')
      .select(['id', 'auto_archive_days', 'unarchived_at'])
      .where('tenant_id', '=', tenantId)
      .where('archived_at', 'is', null)
      .where('auto_archive', '=', 1);
    if (id) query = query.where('id', '=', id);
    const now = this.deps.clock.now();
    return (await query.execute()).flatMap((row) => {
      const cutoff = now - Number(row.auto_archive_days) * DAY_MS;
      // Unarchived since, none of its chats has gone that long.
      if (row.unarchived_at !== null && Number(row.unarchived_at) >= cutoff) return [];
      return [{ id: row.id, cutoff }];
    });
  }

  #job(tenantId: string, runAt: number, dedupeKey: string | null): NewJob {
    return {
      tenantId,
      lane: 'system',
      kind: 'maintenance',
      runAt,
      dedupeKey,
      payload: { work: SWEEP },
    };
  }
}

interface Swept {
  id: string;
  /** Chats with no activity since, nor unarchived or unpinned since, are idle. */
  cutoff: number;
}

/**
 * Open chats in the project with no activity since its cutoff, nor unarchived or unpinned since,
 * that nothing keeps open: a pin, a scheduled job that will run again, work under way, or a
 * question for the user.
 */
function idleChats(db: Kysely<Database>, tenantId: string, { id: projectId, cutoff }: Swept) {
  return db
    .selectFrom('sessions')
    .select('sessions.id')
    .where('sessions.tenant_id', '=', tenantId)
    .where('sessions.project_id', '=', projectId)
    .where('sessions.archived_at', 'is', null)
    .where('sessions.pinned_at', 'is', null)
    .where('sessions.updated_at', '<', cutoff)
    .where((eb) =>
      eb.or([eb('sessions.unarchived_at', 'is', null), eb('sessions.unarchived_at', '<', cutoff)]),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('scheduled_jobs')
            .select('scheduled_jobs.id')
            .whereRef('scheduled_jobs.tenant_id', '=', 'sessions.tenant_id')
            .whereRef('scheduled_jobs.session_id', '=', 'sessions.id')
            .where('scheduled_jobs.status', 'in', LIVE_JOBS),
        ),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('tasks')
            .select('tasks.id')
            .whereRef('tasks.tenant_id', '=', 'sessions.tenant_id')
            .whereRef('tasks.session_id', '=', 'sessions.id')
            .where('tasks.state', 'not in', FINAL_TASK_STATES),
        ),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('approvals')
            .select('approvals.id')
            .whereRef('approvals.tenant_id', '=', 'sessions.tenant_id')
            .whereRef('approvals.session_id', '=', 'sessions.id')
            .where('approvals.status', '=', 'pending'),
        ),
      ),
    );
}
