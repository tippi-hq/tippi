import type { Playbook, PlaybookRun, PlaybookTrigger, Trigger } from '@dotkin/protocol';
import { z } from 'zod';
import { type Tx, transaction } from '../db/transaction.js';
import { log } from '../log.js';
import type { Job } from '../queue/job.js';
import type { JobContext } from '../queue/worker.js';
import { type StoredTask, toTaskDto } from '../tasks/task-store.js';
import { ConnectorEvent, PlaybookError, type PlaybookStore } from './playbook-store.js';
import { PLAYBOOK_RUN_TASK } from './run-task.js';
import type { PlaybookDeps } from './step-task.js';

const ScheduledRun = z.object({ playbookId: z.string(), scheduleId: z.string() });

/** Whether an event trigger of the playbook matches the event. */
function matchesEvent(
  triggers: readonly PlaybookTrigger[],
  event: Pick<ConnectorEvent, 'connector' | 'event'>,
): boolean {
  return triggers.some(
    (trigger) =>
      trigger.kind === 'event' &&
      trigger.connector === event.connector &&
      trigger.event === event.event,
  );
}

/** Starts playbook runs: on request, on schedule and on connector events (PB-3, PB-4). */
export class Playbooks {
  readonly store: PlaybookStore;

  constructor(private readonly deps: PlaybookDeps) {
    this.store = deps.store;
  }

  /** "Run now" (PB-4). Works whether or not the playbook's triggers are on. */
  async runNow(tenantId: string, playbookId: string): Promise<PlaybookRun> {
    return transaction(this.deps.db, async (tx) => {
      const playbook = await this.deps.store.get(tenantId, playbookId, tx);
      if (!playbook) throw new PlaybookError('Playbook not found', 'not-found');
      const task = await this.#start(tx, tenantId, playbook, { kind: 'user' }, null);
      if (!task)
        throw new PlaybookError('Its agent is paused or no longer on the team', 'conflict');
      return { playbookId, task: toTaskDto(task), output: null };
    });
  }

  /**
   * The entry point for connector events: starts a run of every switched-on playbook with a
   * matching event trigger. Returns the runs' task IDs.
   */
  async onConnectorEvent(tenantId: string, input: ConnectorEvent): Promise<string[]> {
    const event = ConnectorEvent.parse(input);
    const playbooks = (await this.deps.store.list(tenantId)).filter(
      (playbook) => playbook.enabled && matchesEvent(playbook.triggers, event),
    );
    const started: string[] = [];
    for (const playbook of playbooks) {
      const task = await transaction(this.deps.db, (tx) =>
        this.#start(
          tx,
          tenantId,
          playbook,
          { kind: 'event', ref: `${event.connector}:${event.event}` },
          event,
        ),
      );
      if (task) started.push(task.id);
    }
    return started;
  }

  /**
   * The system job a playbook's schedule fires. The run starts in the transaction that completes
   * the job, so each fire starts exactly one run.
   */
  readonly onScheduledJob = async (job: Job, context: JobContext): Promise<void> => {
    const { playbookId, scheduleId } = ScheduledRun.parse(job.payload);
    await context.complete(async (tx) => {
      const playbook = await this.deps.store.get(job.tenantId, playbookId, tx);
      // Deleted or switched off since the schedule fired.
      if (!playbook?.enabled) return;
      await this.#start(tx, job.tenantId, playbook, { kind: 'schedule', ref: scheduleId }, null);
    });
  };

  /** Create the run's task and record it. Nothing starts for an agent that isn't active. */
  async #start(
    tx: Tx,
    tenantId: string,
    playbook: Playbook,
    trigger: Trigger,
    event: ConnectorEvent | null,
  ): Promise<StoredTask | undefined> {
    const agent = await this.deps.agents.get(tenantId, playbook.agentId, tx);
    if (agent?.status !== 'active') {
      log.info('playbook.skipped', { playbookId: playbook.id, trigger: trigger.kind });
      return undefined;
    }
    const task = await this.deps.tasks.create(tx, {
      tenantId,
      kind: PLAYBOOK_RUN_TASK,
      input: { playbookId: playbook.id },
      goal: `Run the playbook "${playbook.title}"`,
      doneWhen: 'Every step is done and every checkpoint approved',
      trigger,
      owner: 'user',
      scope: { tools: agent.access.tools, connectors: agent.access.connectors },
      budget: agent.budget,
      agentId: agent.id,
      workspaceId: agent.workspaceId,
    });
    await this.deps.store.addRun(tx, tenantId, task.id, playbook, event);
    return task;
  }
}
