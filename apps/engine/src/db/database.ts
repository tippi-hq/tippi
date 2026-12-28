import { Kysely, PostgresDialect, sql } from 'kysely';
import { type Migration, Migrator } from 'kysely/migration';
import pg from 'pg';
import * as foundations from './migrations/0001-foundations.js';
import * as agentsChatModels from './migrations/0002-agents-chat-models.js';
import * as workspaceFiles from './migrations/0003-workspace-files.js';
import * as inbox from './migrations/0004-inbox.js';
import * as memory from './migrations/0005-memory.js';
import * as connectors from './migrations/0006-connectors.js';
import * as playbooks from './migrations/0007-playbooks.js';
import * as agentLimits from './migrations/0008-agent-limits.js';
import * as proactivity from './migrations/0009-proactivity.js';
import * as team from './migrations/0010-team.js';
import * as removePlaybooksProactivity from './migrations/0011-remove-playbooks-proactivity.js';
import * as approvalsInChat from './migrations/0012-approvals-in-chat.js';
import * as removePauseAll from './migrations/0013-remove-pause-all.js';
import * as agentModelChains from './migrations/0014-agent-model-chains.js';
import * as scheduledJobs from './migrations/0015-scheduled-jobs.js';
import * as scheduledJobUndo from './migrations/0016-scheduled-job-undo-and-run-now.js';
import * as chatReadState from './migrations/0017-chat-read-state.js';
import * as replySteps from './migrations/0018-reply-steps.js';
import * as permissionModes from './migrations/0019-permission-modes.js';
import * as archivedChats from './migrations/0020-archived-chats.js';
import * as projects from './migrations/0021-projects.js';
import * as projectPermissions from './migrations/0022-project-permissions.js';
import * as approvalAlwaysIn from './migrations/0023-approval-always-in.js';
import * as autoArchive from './migrations/0024-auto-archive.js';
import * as chatArtifacts from './migrations/0025-chat-artifacts.js';
import * as defaultTools from './migrations/0026-default-tools.js';
import * as onePreferencesRow from './migrations/0027-one-preferences-row.js';
import * as phones from './migrations/0028-phones.js';
import * as messageSendId from './migrations/0029-message-send-id.js';
import * as phoneNews from './migrations/0030-phone-news.js';
import * as assignChats from './migrations/0031-assign-chats.js';
import * as messageNewsAt from './migrations/0032-message-news-at.js';
import type { Database } from './schema.js';
import { nodeSqliteDialect } from './sqlite.js';

export type DatabaseConfig =
  { kind: 'sqlite'; path: string } | { kind: 'postgres'; url: string; poolSize?: number };

export interface Db {
  readonly kind: DatabaseConfig['kind'];
  readonly kysely: Kysely<Database>;
  /** Postgres only: the URL, for the queue's dedicated LISTEN connection. */
  readonly url?: string;
  close(): Promise<void>;
}

// Migrations are listed in code rather than read from disk, so they ship inside the binary.
export const migrations: Record<string, Migration> = {
  '0001-foundations': foundations,
  '0002-agents-chat-models': agentsChatModels,
  '0003-workspace-files': workspaceFiles,
  '0004-inbox': inbox,
  '0005-memory': memory,
  '0008-agent-limits': agentLimits,
  '0009-proactivity': proactivity,
  '0010-team': team,
  '0006-connectors': connectors,
  '0007-playbooks': playbooks,
  '0011-remove-playbooks-proactivity': removePlaybooksProactivity,
  '0012-approvals-in-chat': approvalsInChat,
  '0013-remove-pause-all': removePauseAll,
  '0014-agent-model-chains': agentModelChains,
  '0015-scheduled-jobs': scheduledJobs,
  '0016-scheduled-job-undo-and-run-now': scheduledJobUndo,
  '0017-chat-read-state': chatReadState,
  '0018-reply-steps': replySteps,
  '0019-permission-modes': permissionModes,
  '0020-archived-chats': archivedChats,
  '0021-projects': projects,
  '0022-project-permissions': projectPermissions,
  '0023-approval-always-in': approvalAlwaysIn,
  '0024-auto-archive': autoArchive,
  '0025-chat-artifacts': chatArtifacts,
  '0026-default-tools': defaultTools,
  '0027-one-preferences-row': onePreferencesRow,
  '0028-phones': phones,
  '0029-message-send-id': messageSendId,
  '0030-phone-news': phoneNews,
  '0031-assign-chats': assignChats,
  '0032-message-news-at': messageNewsAt,
};

const INT8_OID = 20;

export async function openDatabase(config: DatabaseConfig): Promise<Db> {
  const kysely =
    config.kind === 'sqlite'
      ? new Kysely<Database>({ dialect: nodeSqliteDialect(config.path) })
      : new Kysely<Database>({
          dialect: new PostgresDialect({
            pool: new pg.Pool({
              connectionString: config.url,
              max: config.poolSize ?? 10,
              types: {
                // Epoch-ms timestamps are bigints; they fit safely in a JS number.
                getTypeParser: (oid, format) =>
                  oid === INT8_OID ? Number : pg.types.getTypeParser(oid, format),
              },
            }),
          }),
        });
  await migrate(kysely);
  return {
    kind: config.kind,
    kysely,
    ...(config.kind === 'postgres' ? { url: config.url } : {}),
    close: () => kysely.destroy(),
  };
}

async function migrate(kysely: Kysely<Database>): Promise<void> {
  // Read before migrating: the migrator holds SQLite's one connection while it asks for these.
  const known = { ...(await newerMigrations(kysely)), ...migrations };
  const migrator = new Migrator({
    db: kysely,
    provider: { getMigrations: async () => known },
    // Features land on parallel branches, each with its own numbered migration; none depends on
    // another's tables, so a database that ran a later number first still takes an earlier one.
    allowUnorderedMigrations: true,
  });
  const { error } = await migrator.migrateToLatest();
  if (error) throw new Error('Database migration failed', { cause: error });
}

/**
 * Migrations a newer engine ran on this database. An update that fails to start rolls back to
 * the engine before it, which must still open the database: migrations only add, so it runs on
 * and counts them as done.
 */
async function newerMigrations(kysely: Kysely<Database>): Promise<Record<string, Migration>> {
  const tables = await kysely.introspection.getTables({ withInternalKyselyTables: true });
  if (!tables.some((table) => table.name === 'kysely_migration')) return {};
  const { rows } = await sql<{ name: string }>`select name from kysely_migration`.execute(kysely);
  const unknown = rows.filter((row) => !(row.name in migrations));
  return Object.fromEntries(unknown.map((row) => [row.name, { up: async () => {} }]));
}
