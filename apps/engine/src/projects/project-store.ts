import {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  DEFAULT_PROJECT_ICON,
  ModelChain,
  type NewProject,
  type Project,
  ProjectIcon,
  type UpdateProject,
} from '@tippi/protocol';
import { sql } from 'kysely';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ProjectRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import { checkAddedFolder, type FolderRules } from './added-folders.js';
import { projectDir, withTilde } from './paths.js';
import { ProjectError } from './project-error.js';

export const DEFAULT_PROJECT = 'General';
/** Jobs that will still run, or could again. */
export const LIVE_JOBS = ['active', 'paused'];

export interface ProjectStoreDeps {
  db: Db;
  clock: Clock;
  events: EngineEvents;
  folders: FolderRules;
}

/** Projects: their settings, picks and added folders (TP-280). */
export class ProjectStore {
  constructor(private readonly deps: ProjectStoreDeps) {}

  /** The project new chats go to when none is named; made the first time it is needed. */
  async defaultProject(tenantId: string, tx?: Tx): Promise<string> {
    const db = tx?.db ?? this.deps.db.kysely;
    const find = () =>
      db
        .selectFrom('projects')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('is_default', '=', 1)
        .executeTakeFirst();
    const existing = await find();
    if (existing) return existing.id;
    const make = async (made: Tx) => {
      const id = newId();
      const inserted = await made.db
        .insertInto('projects')
        .values({ ...newRow(tenantId, id, DEFAULT_PROJECT, this.deps.clock.now()), is_default: 1 })
        // Another request made it first.
        .onConflict((conflict) => conflict.doNothing())
        .executeTakeFirst();
      if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 0) return;
      // Like any new project, it starts with every agent and connector account on.
      await this.#setAgents(made, tenantId, id, await this.#agentIds(made, tenantId));
      await this.#setConnectors(made, tenantId, id, await this.#connectorIds(made, tenantId));
    };
    await (tx ? make(tx) : transaction(this.deps.db, make));
    const made = await find();
    if (!made) throw new Error('The default project could not be made');
    return made.id;
  }

  async list(tenantId: string): Promise<Project[]> {
    await this.defaultProject(tenantId);
    const db = this.deps.db.kysely;
    const [rows, chats, jobs, agents, connectors, folders] = await Promise.all([
      db
        .selectFrom('projects')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at')
        .execute(),
      db
        .selectFrom('sessions')
        .select([
          'project_id',
          sql<number>`count(*)`.as('count'),
          sql<number>`max(updated_at)`.as('active_at'),
        ])
        .where('tenant_id', '=', tenantId)
        .groupBy('project_id')
        .execute(),
      db
        .selectFrom('scheduled_jobs')
        .select(['project_id', sql<number>`count(*)`.as('count')])
        .where('tenant_id', '=', tenantId)
        .where('status', 'in', LIVE_JOBS)
        .groupBy('project_id')
        .execute(),
      db
        .selectFrom('project_agents')
        .innerJoin('agents', 'agents.id', 'project_agents.agent_id')
        .select(['project_agents.project_id', 'project_agents.agent_id'])
        .where('project_agents.tenant_id', '=', tenantId)
        .where('agents.status', '!=', 'fired')
        .orderBy('agents.created_at')
        .execute(),
      db
        .selectFrom('project_connectors')
        .innerJoin('connectors', 'connectors.id', 'project_connectors.connector_id')
        .select(['project_connectors.project_id', 'project_connectors.connector_id'])
        .where('project_connectors.tenant_id', '=', tenantId)
        .orderBy('connectors.created_at')
        .execute(),
      db
        .selectFrom('project_folders')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at')
        .execute(),
    ]);
    return rows.map((row) => {
      const chat = chats.find((entry) => entry.project_id === row.id);
      return {
        id: row.id,
        name: row.name,
        icon: ProjectIcon.catch(DEFAULT_PROJECT_ICON).parse(row.icon),
        instructions: row.instructions,
        models: parseJson(ModelChain, row.models, 'projects.models'),
        isDefault: row.is_default === 1,
        archivedAt: row.archived_at === null ? null : Number(row.archived_at),
        autoArchive: row.auto_archive === 1,
        autoArchiveDays: Number(row.auto_archive_days),
        folder: withTilde(
          projectDir(this.deps.folders.projectsRoot, row.id),
          this.deps.folders.home,
        ),
        folders: folders
          .filter((folder) => folder.project_id === row.id)
          .map((folder) => ({
            id: folder.id,
            path: folder.path,
            createdAt: Number(folder.created_at),
          })),
        agentIds: agents.filter((on) => on.project_id === row.id).map((on) => on.agent_id),
        connectorIds: connectors
          .filter((on) => on.project_id === row.id)
          .map((on) => on.connector_id),
        chats: Number(chat?.count ?? 0),
        jobs: Number(jobs.find((entry) => entry.project_id === row.id)?.count ?? 0),
        activeAt: Math.max(Number(row.created_at), Number(chat?.active_at ?? 0)),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      };
    });
  }

  async get(tenantId: string, id: string): Promise<Project | undefined> {
    return (await this.list(tenantId)).find((project) => project.id === id);
  }

  /**
   * The project's row, or not-found. With `open`, an archived project is refused too, and in a
   * transaction the row is held until it ends: archiving or deleting the project waits for work
   * being started in it to commit, so it finds and stops that work.
   */
  async row(tenantId: string, id: string, tx?: Tx, open = false): Promise<ProjectRow> {
    // Shared: many chats start work in one project at once.
    return this.#read(tenantId, id, tx, open, open ? 'share' : undefined);
  }

  /**
   * With `hold`, the row is held until the transaction ends: shared by work starting in the
   * project, or alone by a change to it, as two shared holds each upgraded to change the row
   * would deadlock. SQLite runs one transaction at a time, which is the hold.
   */
  async #read(
    tenantId: string,
    id: string,
    tx: Tx | undefined,
    open: boolean,
    hold?: 'share' | 'change',
  ): Promise<ProjectRow> {
    let query = (tx?.db ?? this.deps.db.kysely)
      .selectFrom('projects')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id);
    if (hold && tx?.dialect === 'postgres') {
      query = hold === 'share' ? query.forShare() : query.forNoKeyUpdate();
    }
    const row = await query.executeTakeFirst();
    if (!row) throw new ProjectError('Project not found', 'not-found');
    if (open && row.archived_at !== null) {
      throw new ProjectError(`${row.name} is archived. Unarchive it to work in it.`, 'conflict');
    }
    return row;
  }

  /**
   * The open project new work goes to: the one named, else the default project, else (with that
   * archived) the oldest open one. Archiving always leaves one open.
   */
  async openProject(tenantId: string, id: string | undefined, tx?: Tx): Promise<ProjectRow> {
    if (id) return this.row(tenantId, id, tx, true);
    const fallback = await this.row(tenantId, await this.defaultProject(tenantId, tx), tx);
    const open =
      fallback.archived_at === null
        ? fallback
        : await (tx?.db ?? this.deps.db.kysely)
            .selectFrom('projects')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('archived_at', 'is', null)
            .orderBy('created_at')
            .executeTakeFirst();
    return this.row(tenantId, open?.id ?? fallback.id, tx, true);
  }

  /** The open project a new chat with the agent goes to; the agent must be switched on there. */
  async projectForChat(
    tenantId: string,
    id: string | undefined,
    agent: { id: string; name: string },
    tx?: Tx,
  ): Promise<string> {
    const project = await this.openProject(tenantId, id, tx);
    if (!(await this.agentOn(tenantId, project.id, agent.id, tx))) {
      throw new ProjectError(
        `${agent.name} is switched off in ${project.name}. Switch it on there first.`,
        'conflict',
      );
    }
    return project.id;
  }

  /**
   * New, with every agent and connector account switched on unless the picks say otherwise.
   * `alongside` runs in the same transaction, e.g. to post the card an agent made it with.
   */
  async create(
    tenantId: string,
    input: NewProject,
    alongside?: (tx: Tx, id: string) => Promise<void>,
  ): Promise<Project> {
    const folders = await Promise.all(
      (input.folders ?? []).map((path) => checkAddedFolder(path, this.deps.folders)),
    );
    // Made first, so a project the user names General can't take the default's name.
    await this.defaultProject(tenantId);
    const id = newId();
    await transaction(this.deps.db, async (tx) => {
      await this.#nameFree(tx, tenantId, input.name);
      const now = this.deps.clock.now();
      await tx.db
        .insertInto('projects')
        .values({
          ...newRow(tenantId, id, input.name, now),
          icon: input.icon ?? DEFAULT_PROJECT_ICON,
          instructions: input.instructions ?? '',
          models: JSON.stringify(input.models ?? []),
          auto_archive: input.autoArchive === false ? 0 : 1,
          auto_archive_days: input.autoArchiveDays ?? DEFAULT_AUTO_ARCHIVE_DAYS,
        })
        .execute();
      await this.#setAgents(
        tx,
        tenantId,
        id,
        input.agentIds ?? (await this.#agentIds(tx, tenantId)),
      );
      await this.#setConnectors(
        tx,
        tenantId,
        id,
        input.connectorIds ?? (await this.#connectorIds(tx, tenantId)),
      );
      for (const path of new Set(folders)) await this.#insertFolder(tx, tenantId, id, path);
      await alongside?.(tx, id);
    });
    return this.changed(tenantId, id);
  }

  async update(
    tenantId: string,
    id: string,
    change: UpdateProject,
    alongside?: (tx: Tx, before: ProjectRow) => Promise<void>,
  ): Promise<Project> {
    await transaction(this.deps.db, async (tx) => {
      const before = await this.#read(tenantId, id, tx, true, 'change');
      if (change.name !== undefined) await this.#nameFree(tx, tenantId, change.name, id);
      await tx.db
        .updateTable('projects')
        .set({
          name: change.name,
          icon: change.icon,
          instructions: change.instructions,
          models: change.models && JSON.stringify(change.models),
          auto_archive: change.autoArchive === undefined ? undefined : Number(change.autoArchive),
          auto_archive_days: change.autoArchiveDays,
          updated_at: this.deps.clock.now(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
      if (change.agentIds) await this.#setAgents(tx, tenantId, id, change.agentIds);
      if (change.connectorIds) await this.#setConnectors(tx, tenantId, id, change.connectorIds);
      await alongside?.(tx, before);
    });
    return this.changed(tenantId, id);
  }

  async addFolder(tenantId: string, id: string, path: string): Promise<Project> {
    const real = await checkAddedFolder(path, this.deps.folders);
    await transaction(this.deps.db, async (tx) => {
      await this.row(tenantId, id, tx, true);
      const existing = await tx.db
        .selectFrom('project_folders')
        .select('id')
        .where('project_id', '=', id)
        .where('path', '=', real)
        .executeTakeFirst();
      if (existing) throw new ProjectError(`${path} is already added`, 'conflict');
      await this.#insertFolder(tx, tenantId, id, real);
    });
    return this.changed(tenantId, id);
  }

  /** The folder itself is never touched. */
  async removeFolder(tenantId: string, id: string, folderId: string): Promise<Project> {
    await transaction(this.deps.db, async (tx) => {
      await this.row(tenantId, id, tx, true);
      const removed = await tx.db
        .deleteFrom('project_folders')
        .where('tenant_id', '=', tenantId)
        .where('project_id', '=', id)
        .where('id', '=', folderId)
        .executeTakeFirst();
      if (removed.numDeletedRows === 0n) throw new ProjectError('Folder not found', 'not-found');
    });
    return this.changed(tenantId, id);
  }

  /** A copy of the settings and picks, without chats, files or added folders. */
  async duplicate(tenantId: string, id: string, name: string): Promise<Project> {
    const source = await this.get(tenantId, id);
    if (!source) throw new ProjectError('Project not found', 'not-found');
    return this.create(tenantId, {
      name,
      icon: source.icon,
      instructions: source.instructions,
      models: source.models,
      agentIds: source.agentIds,
      connectorIds: source.connectorIds,
      autoArchive: source.autoArchive,
      autoArchiveDays: source.autoArchiveDays,
    });
  }

  async agentOn(tenantId: string, projectId: string, agentId: string, tx?: Tx): Promise<boolean> {
    const row = await (tx?.db ?? this.deps.db.kysely)
      .selectFrom('project_agents')
      .select('agent_id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Switch an agent on in a project, as hiring from it does. */
  async enableAgent(tx: Tx, tenantId: string, projectId: string, agentId: string): Promise<void> {
    await tx.db
      .insertInto('project_agents')
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        agent_id: agentId,
        created_at: this.deps.clock.now(),
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  /**
   * A new connector account is on where it was connected from, and in every project that had no
   * account of that app, so connecting the first account just works.
   */
  async enableConnector(
    tx: Tx,
    tenantId: string,
    connector: { id: string; key: string },
    projectId: string | undefined,
  ): Promise<void> {
    const projects = await tx.db
      .selectFrom('projects')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('project_connectors')
              .innerJoin('connectors', 'connectors.id', 'project_connectors.connector_id')
              .select('project_connectors.project_id')
              .whereRef('project_connectors.project_id', '=', 'projects.id')
              .where('connectors.key', '=', connector.key)
              .where('connectors.id', '!=', connector.id),
          ),
        ),
      )
      .execute();
    const ids = new Set(projects.map((project) => project.id));
    if (projectId) ids.add((await this.row(tenantId, projectId, tx)).id);
    const now = this.deps.clock.now();
    for (const id of ids) {
      await tx.db
        .insertInto('project_connectors')
        .values({
          tenant_id: tenantId,
          project_id: id,
          connector_id: connector.id,
          created_at: now,
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
  }

  /** Connector accounts switched on in a project. */
  async connectorIds(tenantId: string, projectId: string): Promise<string[]> {
    const rows = await this.deps.db.kysely
      .selectFrom('project_connectors')
      .select('connector_id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
      .execute();
    return rows.map((row) => row.connector_id);
  }

  /** Tell every app the project changed; returns it as it is now. */
  async changed(tenantId: string, id: string): Promise<Project> {
    const project = await this.get(tenantId, id);
    if (!project) throw new ProjectError('Project not found', 'not-found');
    this.deps.events.emit({ tenantId, event: { type: 'project', project } });
    return project;
  }

  async #nameFree(tx: Tx, tenantId: string, name: string, except?: string): Promise<void> {
    let query = tx.db
      .selectFrom('projects')
      .select('name')
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`lower(name) = lower(${name})`);
    if (except) query = query.where('id', '!=', except);
    const clash = await query.executeTakeFirst();
    if (clash) {
      throw new ProjectError(
        `You already have a project called ${clash.name}. Pick another name.`,
        'conflict',
      );
    }
  }

  async #agentIds(tx: Tx, tenantId: string): Promise<string[]> {
    const rows = await tx.db
      .selectFrom('agents')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('status', '!=', 'fired')
      .execute();
    return rows.map((row) => row.id);
  }

  async #connectorIds(tx: Tx, tenantId: string): Promise<string[]> {
    const rows = await tx.db
      .selectFrom('connectors')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute();
    return rows.map((row) => row.id);
  }

  async #setAgents(tx: Tx, tenantId: string, id: string, agentIds: string[]): Promise<void> {
    const known = new Set(await this.#agentIds(tx, tenantId));
    const unknown = agentIds.find((agentId) => !known.has(agentId));
    if (unknown) throw new ProjectError(`No agent ${unknown}`, 'invalid');
    await tx.db.deleteFrom('project_agents').where('project_id', '=', id).execute();
    for (const agentId of new Set(agentIds)) await this.enableAgent(tx, tenantId, id, agentId);
  }

  async #setConnectors(tx: Tx, tenantId: string, id: string, ids: string[]): Promise<void> {
    const known = new Set(await this.#connectorIds(tx, tenantId));
    const unknown = ids.find((connectorId) => !known.has(connectorId));
    if (unknown) throw new ProjectError(`No connector ${unknown}`, 'invalid');
    await tx.db.deleteFrom('project_connectors').where('project_id', '=', id).execute();
    const now = this.deps.clock.now();
    for (const connectorId of new Set(ids)) {
      await tx.db
        .insertInto('project_connectors')
        .values({ tenant_id: tenantId, project_id: id, connector_id: connectorId, created_at: now })
        .execute();
    }
  }

  async #insertFolder(tx: Tx, tenantId: string, id: string, path: string): Promise<void> {
    await tx.db
      .insertInto('project_folders')
      .values({
        id: newId(),
        tenant_id: tenantId,
        project_id: id,
        path,
        created_at: this.deps.clock.now(),
      })
      .execute();
  }
}

function newRow(tenantId: string, id: string, name: string, now: number): ProjectRow {
  return {
    id,
    tenant_id: tenantId,
    name,
    icon: DEFAULT_PROJECT_ICON,
    instructions: '',
    models: '[]',
    is_default: 0,
    archived_at: null,
    auto_archive: 1,
    auto_archive_days: DEFAULT_AUTO_ARCHIVE_DAYS,
    unarchived_at: null,
    created_at: now,
    updated_at: now,
  };
}
