import { SubscriptionSourceKind } from '@dotkin/protocol';
import type { CliAgentKind } from '../cli-agents/cli-agents.js';
import type { Clock } from '../clock.js';
import type { EngineConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { EngineEvents } from '../events.js';
import type { WorkspaceFiles } from '../workspaces/files.js';
import { DockerProvider } from './docker-provider.js';
import { HostApiProvider } from './host-api-provider.js';
import { SandboxManager } from './manager.js';

const IDLE_MS = 10 * 60 * 1000;

/** The Mac shell's sandbox host when the app started us; otherwise Docker, if it's running. */
export function createSandbox(
  config: EngineConfig,
  db: Db,
  events: EngineEvents,
  clock: Clock,
  files: WorkspaceFiles,
): SandboxManager {
  const { url, token, image } = config.sandbox;
  return new SandboxManager({
    provider: async () => {
      if (url && token) return new HostApiProvider(url, token);
      return (await DockerProvider.available()) ? new DockerProvider() : undefined;
    },
    config: { image, cpus: 4, memoryMiB: 4096, idleMs: IDLE_MS },
    events,
    clock,
    root: (workspaceId) => files.root(workspaceId),
    tenantOf: async (workspaceId) =>
      (
        await db.kysely
          .selectFrom('workspaces')
          .select('tenant_id')
          .where('id', '=', workspaceId)
          .executeTakeFirst()
      )?.tenant_id,
  });
}

/** Subscriptions the user has added, oldest first: the coding agents available to them. */
export async function subscriptionsOf(db: Db, tenantId: string): Promise<CliAgentKind[]> {
  const rows = await db.kysely
    .selectFrom('model_sources')
    .select('kind')
    .where('tenant_id', '=', tenantId)
    .orderBy('created_at')
    .execute();
  return rows.flatMap((row) => {
    const kind = SubscriptionSourceKind.safeParse(row.kind);
    return kind.success ? [kind.data] : [];
  });
}
