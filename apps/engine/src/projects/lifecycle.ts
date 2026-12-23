import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FINAL_TASK_STATES, type Project, type Session } from '@tippi/protocol';
import type { Browsers } from '../browser/browsers.js';
import type { ChatStore } from '../chat/chat-store.js';
import { STOP_WAIT_MS } from '../chat/delete-chat.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { forgetChats } from '../preferences.js';
import type { Sandbox } from '../sandbox/sandbox.js';
import { fireKey, StoredLastRun } from '../schedules/job-store.js';
import type { Scheduler } from '../schedules/scheduler.js';
import type { Snapshots } from '../snapshots/snapshots.js';
import type { TaskRunner } from '../tasks/runner.js';
import type { Artifacts } from './artifacts.js';
import type { ProjectFiles } from './files.js';
import { ProjectError } from './project-error.js';
import type { ProjectStore } from './project-store.js';

export interface LifecycleDeps {
  db: Db;
  clock: Clock;
  events: EngineEvents;
  projects: ProjectStore;
  chat: Pick<
    ChatStore,
    'createSession' | 'getSession' | 'insertMessage' | 'lockSession' | 'moveSession'
  >;
  scheduler: Pick<Scheduler, 'pauseProject' | 'resumeProject'>;
  runner: Pick<TaskRunner, 'kill' | 'ended'>;
  sandbox: Pick<Sandbox, 'stop'>;
  files: Pick<ProjectFiles, 'moveChat' | 'removeProject'>;
  artifacts: Pick<Artifacts, 'exclusive'>;
  snapshots: Pick<Snapshots, 'forget'>;
  /** The project's browser stops with its work; its profile, with its logins, goes with it. */
  browsers: Pick<Browsers, 'stop' | 'removeProfile'>;
  /** tippi's data folder, where each project keeps its scratch space. */
  tippiHome: string;
}

/** Archive, unarchive, delete, and move chats between projects (TP-280). */
export class ProjectLifecycle {
  constructor(private readonly deps: LifecycleDeps) {}

  /**
   * Read-only from now on: chats can be read but not continued, its scheduled jobs pause and its
   * running work stops. One project always stays open, for new chats to go to.
   */
  async archive(tenantId: string, id: string): Promise<Project> {
    await transaction(this.deps.db, async (tx) => {
      const row = await this.deps.projects.row(tenantId, id, tx);
      if (row.archived_at !== null) return;
      await this.#keepOneOpen(tx, tenantId, row, 'Archive');
      await this.#close(tx, tenantId, id);
    });
    await this.#stopWork(tenantId, id);
    return this.deps.projects.changed(tenantId, id);
  }

  /** Open again, with the jobs archiving paused running again. */
  async unarchive(tenantId: string, id: string): Promise<Project> {
    await transaction(this.deps.db, async (tx) => {
      const row = await this.deps.projects.row(tenantId, id, tx);
      if (row.archived_at === null) return;
      await this.#setArchived(tx, tenantId, id, null);
      await this.deps.scheduler.resumeProject(tx, tenantId, id);
    });
    return this.deps.projects.changed(tenantId, id);
  }

  /**
   * Delete a project at once: its chats and their tasks, its folder, memory, scheduled jobs and
   * snapshots. Folders it added are never touched. Its running work is stopped first.
   */
  async delete(tenantId: string, id: string): Promise<void> {
    // Archived first, so no work starts in it while its work stops and its rows go. A delete
    // that fails after that leaves it archived, to delete again.
    await transaction(this.deps.db, async (tx) => {
      const row = await this.deps.projects.row(tenantId, id, tx);
      if (row.is_default === 1) {
        throw new ProjectError('The default project can be renamed but not deleted', 'conflict');
      }
      if (row.archived_at !== null) return;
      await this.#keepOneOpen(tx, tenantId, row, 'Delete');
      await this.#close(tx, tenantId, id);
    });
    await this.#stopWork(tenantId, id);
    const stores = await transaction(this.deps.db, (tx) => this.#deleteRows(tx, tenantId, id));
    await this.deps.files.removeProject(id);
    await this.deps.browsers.removeProfile(id);
    await rm(join(this.deps.tippiHome, 'scratch', id), { recursive: true, force: true });
    await this.deps.snapshots
      .forget([id, ...stores])
      // Left over, a store is removed by the nightly cleanup, as its project is gone.
      .catch((error: unknown) => log.warn('project.snapshots_left', { error: String(error) }));
    this.deps.events.emit({ tenantId, event: { type: 'project.deleted', projectId: id } });
  }

  /**
   * Move a chat, with its files, to another project, once its reply has finished. What agents
   * learned in it and its scheduled jobs stay; each job posts to a new chat in the old project.
   */
  moveChat(tenantId: string, sessionId: string, to: string): Promise<void> {
    return this.deps.artifacts.exclusive(sessionId, () => this.#moveChat(tenantId, sessionId, to));
  }

  async #moveChat(tenantId: string, sessionId: string, to: string): Promise<void> {
    const session = await this.deps.chat.getSession(tenantId, sessionId);
    if (!session) throw new ProjectError('Chat not found', 'not-found');
    const from = session.projectId;
    if (from === to) return;
    let moved: { undo: () => Promise<void> } | undefined;
    try {
      await transaction(this.deps.db, async (tx) => {
        // Held while its files move: a message sent or a file attached meanwhile waits, then
        // goes to the new project.
        const held = await this.deps.chat.lockSession(tx, tenantId, sessionId);
        if (held?.projectId !== from) {
          throw new ProjectError('This chat changed meanwhile. Try moving it again.', 'conflict');
        }
        // Both stay open until the chat is in: archiving or deleting either waits for the move.
        // Held in ID order, as archiving holds every project, so the two can't deadlock.
        for (const id of [from, to].sort()) await this.deps.projects.row(tenantId, id, tx, true);
        const target = await this.deps.projects.row(tenantId, to, tx);
        if (!(await this.deps.projects.agentOn(tenantId, to, held.agentId, tx))) {
          throw new ProjectError(
            `This chat's agent is switched off in ${target.name}. Switch it on there first.`,
            'conflict',
          );
        }
        const tasks = tx.db
          .selectFrom('tasks')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('session_id', '=', sessionId);
        if (await tasks.where('state', 'not in', FINAL_TASK_STATES).executeTakeFirst()) {
          throw new ProjectError('Wait for the reply to finish, then move the chat.', 'conflict');
        }
        const runs = await tx.db
          .selectFrom('scheduled_jobs')
          .select('last_run')
          .where('tenant_id', '=', tenantId)
          .where('session_id', '=', sessionId)
          .execute();
        const retrying = runs.some(
          ({ last_run }) =>
            last_run !== null &&
            parseJson(StoredLastRun, last_run, 'scheduled_jobs.last_run').state === 'retrying',
        );
        // Its next try writes into the run's reply here, from the job's chat in the old project.
        if (retrying) {
          throw new ProjectError(
            'A scheduled run in this chat is waiting to try again. Move it once that run is over.',
            'conflict',
          );
        }
        moved = await this.deps.files.moveChat(tx, tenantId, from, to, sessionId);
        await this.#moveRows(tx, tenantId, held, to);
      });
    } catch (error) {
      // The files go back, so they stay with the chat's rows.
      await moved
        ?.undo()
        .catch((undoError: unknown) =>
          log.warn('project.move_undo_failed', { sessionId, error: String(undoError) }),
        );
      throw error;
    }
  }

  /** The folder itself is never touched; commands still running with it writable are stopped. */
  async removeFolder(tenantId: string, id: string, folderId: string): Promise<Project> {
    const project = await this.deps.projects.removeFolder(tenantId, id, folderId);
    await this.deps.sandbox.stop(id);
    return project;
  }

  async #moveRows(tx: Tx, tenantId: string, session: Session, to: string): Promise<void> {
    const from = session.projectId;
    await tx.db
      .updateTable('artifact_versions')
      .set({ project_id: to })
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', session.id)
      .execute();
    await this.deps.chat.moveSession(tx, tenantId, session.id, to);
    const jobs = await this.#leaveJobsBehind(tx, tenantId, session.id, from, to);
    await this.deps.chat.insertMessage(tx, {
      tenantId,
      sessionId: session.id,
      author: 'agent',
      agentId: session.agentId,
      taskId: null,
      replyTo: null,
      content: '',
      attachments: [],
      status: 'complete',
      parts: [{ type: 'chat-moved', from, to, jobsStayed: jobs }],
      quiet: true,
    });
  }

  /**
   * The chat's live jobs stay in its old project, each posting to a new chat there. Finished and
   * deleted ones are only its history, so they go with it: one deleted and then brought back by
   * Undo runs where its chat is.
   */
  async #leaveJobsBehind(tx: Tx, tenantId: string, sessionId: string, from: string, to: string) {
    const now = this.deps.clock.now();
    await tx.db
      .updateTable('scheduled_jobs')
      .set({ project_id: to, updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('status', 'in', ['finished', 'deleted'])
      .execute();
    const jobs = await tx.db
      .selectFrom('scheduled_jobs')
      .select(['id', 'agent_id', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('status', 'in', ['active', 'paused'])
      .execute();
    for (const job of jobs) {
      const chat = await this.deps.chat.createSession(tx, {
        tenantId,
        projectId: from,
        agentId: job.agent_id,
        title: job.name,
      });
      await tx.db
        .updateTable('scheduled_jobs')
        .set({ session_id: chat.id, updated_at: now })
        .where('id', '=', job.id)
        .execute();
    }
    return jobs.length;
  }

  /** Every row the project owns. Returns its chats' and added folders' IDs, whose snapshots go too. */
  async #deleteRows(tx: Tx, tenantId: string, id: string): Promise<string[]> {
    const sessions = tx.db
      .selectFrom('sessions')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id);
    const tasks = tx.db
      .selectFrom('tasks')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id);
    // Tasks before their jobs, the order a worker's commit takes them in, so the two can't
    // deadlock. Every task here was stopped, and an ended task's commit locks no other task.
    if (tx.dialect === 'postgres') await tasks.forUpdate().execute();
    const jobIds = (
      await tx.db
        .selectFrom('scheduled_jobs')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('project_id', '=', id)
        .execute()
    ).map((job) => job.id);
    if (jobIds.length > 0) {
      await tx.db.deleteFrom('jobs').where('dedupe_key', 'in', jobIds.map(fireKey)).execute();
    }
    const chats = await sessions.execute();
    await tx.db.deleteFrom('jobs').where('task_id', 'in', tasks).execute();
    await tx.db.deleteFrom('task_events').where('task_id', 'in', tasks).execute();
    await tx.db.deleteFrom('side_effects').where('task_id', 'in', tasks).execute();
    await tx.db.deleteFrom('approvals').where('session_id', 'in', sessions).execute();
    await tx.db.deleteFrom('chat_permissions').where('session_id', 'in', sessions).execute();
    await tx.db.deleteFrom('messages').where('session_id', 'in', sessions).execute();
    await tx.db
      .deleteFrom('tasks')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id)
      .execute();
    const memories = tx.db
      .selectFrom('memories')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id);
    await tx.db.deleteFrom('memory_vectors').where('memory_id', 'in', memories).execute();
    for (const table of [
      'sessions',
      'scheduled_jobs',
      'memories',
      'artifact_versions',
      'announcements',
      'project_agents',
      'project_connectors',
      'project_permissions',
    ] as const) {
      await tx.db
        .deleteFrom(table)
        .where('tenant_id', '=', tenantId)
        .where('project_id', '=', id)
        .execute();
    }
    const folders = await tx.db
      .selectFrom('project_folders')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id)
      .execute();
    await tx.db
      .deleteFrom('project_folders')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id)
      .execute();
    await tx.db
      .deleteFrom('projects')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    const chatIds = chats.map((chat) => chat.id);
    await forgetChats(tx, this.deps.clock.now(), tenantId, chatIds, id);
    return [...chatIds, ...folders.map((folder) => folder.id)];
  }

  /** One project always stays open, for new chats to go to. */
  async #keepOneOpen(
    tx: Tx,
    tenantId: string,
    row: { id: string; name: string; archived_at: number | null },
    action: 'Archive' | 'Delete',
  ): Promise<void> {
    if (row.archived_at !== null) return;
    // Every project of the tenant held, in one order: two archives at once can't each count the
    // other as the one left open. SQLite runs one transaction at a time, which is the hold.
    let projects = tx.db
      .selectFrom('projects')
      .select(['id', 'archived_at'])
      .where('tenant_id', '=', tenantId)
      .orderBy('id');
    if (tx.dialect === 'postgres') projects = projects.forUpdate();
    const open = (await projects.execute()).filter((project) => project.archived_at === null);
    if (!open.some((project) => project.id !== row.id)) {
      throw new ProjectError(
        `${row.name} is your only open project. ${action} it once you have another.`,
        'conflict',
      );
    }
  }

  /**
   * Its unfinished tasks, and what its commands left running, such as dev servers. Work starting
   * in the project holds its row (see ProjectStore.row), so closing it waited for that work to
   * commit, and it is found here. Stopped work has ended before going on, so nothing it does
   * lands in what is deleted next; work that ignores being stopped can't hold this up for good.
   */
  async #stopWork(tenantId: string, id: string): Promise<void> {
    const running = await this.deps.db.kysely
      .selectFrom('tasks')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', id)
      .where('state', 'not in', FINAL_TASK_STATES)
      .execute();
    const killed: string[] = [];
    for (const task of running) killed.push(...(await this.deps.runner.kill(tenantId, task.id)));
    await this.deps.sandbox.stop(id);
    await this.deps.browsers.stop(id);
    const ended = await Promise.race([
      this.deps.runner.ended(killed).then(() => true),
      sleep(STOP_WAIT_MS, false, { ref: false }),
    ]);
    if (!ended) log.warn('project.stop_timed_out', { projectId: id });
  }

  /** Archived, with its scheduled jobs paused: nothing new starts in it. */
  async #close(tx: Tx, tenantId: string, id: string): Promise<void> {
    await this.#setArchived(tx, tenantId, id, this.deps.clock.now());
    await this.deps.scheduler.pauseProject(tx, tenantId, id);
  }

  async #setArchived(tx: Tx, tenantId: string, id: string, at: number | null): Promise<void> {
    const now = this.deps.clock.now();
    await tx.db
      .updateTable('projects')
      // Unarchived, its chats count their days for auto-archive from now, or the first sweep
      // would archive what the user came back for.
      .set({ archived_at: at, unarchived_at: at === null ? now : undefined, updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }
}
