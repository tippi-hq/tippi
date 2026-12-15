/**
 * A real engine process for the playbook crash test. It runs a two-step playbook whose steps
 * each send a note, and SIGKILLs itself once: after step 1's work, before its outcome commits.
 * Usage: playbook-process <dir>
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AgentStore } from '../../src/agents/agent-store.js';
import { loadRoles } from '../../src/agents/roles.js';
import { ChatStore } from '../../src/chat/chat-store.js';
import { ToolGrants } from '../../src/cli-agents/tool-grants.js';
import { systemClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/database.js';
import { InboxStore } from '../../src/inbox/inbox-store.js';
import { PlaybookStore } from '../../src/playbooks/playbook-store.js';
import { Playbooks } from '../../src/playbooks/playbooks.js';
import { PLAYBOOK_RUN_TASK, playbookRunHandlers } from '../../src/playbooks/run-task.js';
import {
  PLAYBOOK_STEP_TASK,
  type PlaybookDeps,
  playbookStepHandlers,
  StepInput,
} from '../../src/playbooks/step-task.js';
import { Scheduler } from '../../src/queue/scheduler.js';
import type { StageHandlers } from '../../src/tasks/runner.js';
import { toolCatalog } from '../../src/tools/catalog.js';
import { defineTool } from '../../src/tools/tool.js';
import { createHarness } from '../harness.js';
import { stepModel } from '../step-model.js';

const [dir = ''] = process.argv.slice(2);
const TENANT = 'local';
const marker = join(dir, 'crashed');

const db = await openDatabase({ kind: 'sqlite', path: join(dir, 'engine.db') });
const handlers = new Map<string, StageHandlers>();
const harness = await createHarness(db, (kind) => handlers.get(kind));
await harness.queue.releaseAllLeases();

const chat = new ChatStore(db, systemClock, harness.events);
const roles = fileURLToPath(new URL('../../../../roles', import.meta.url));
const agents = new AgentStore(db, systemClock, chat, () => loadRoles(roles));
const mock = stepModel((step) => appendFileSync(join(dir, 'model-calls.log'), `${step}\n`));
mock.toolSteps = [1, 2];
const deps: PlaybookDeps = {
  db,
  clock: systemClock,
  tasks: harness.tasks,
  agents,
  inbox: new InboxStore(db, systemClock, harness.events, harness.tasks),
  store: new PlaybookStore(db, systemClock, new Scheduler(db, harness.queue, systemClock)),
  models: {
    resolve: async (_tenant, alias) => ({
      alias,
      kind: 'anthropic',
      modelId: 'claude-haiku-5-5',
      model: mock.model,
    }),
    target: async (_tenant, alias) => ({ alias, kind: 'anthropic', modelId: 'claude-haiku-5-5' }),
  },
  tools: toolCatalog([
    defineTool({
      name: 'send_note',
      group: 'web',
      description: 'Send a note',
      input: z.object({ text: z.string() }),
      label: () => 'Send a note',
      external: { actionType: 'note.send' },
      run: async ({ text }) => {
        appendFileSync(join(dir, 'outside-world.log'), `${text}\n`);
        return { sent: true };
      },
    }),
  ]),
  grants: new ToolGrants(() => 'http://127.0.0.1:1'),
  home: dir,
};
const steps = playbookStepHandlers(deps);
handlers.set(PLAYBOOK_RUN_TASK, playbookRunHandlers(deps));
handlers.set(PLAYBOOK_STEP_TASK, {
  ...steps,
  work: async (context) => {
    const outcome = await steps.work(context);
    if (StepInput.parse(context.task.input).stepIndex === 0 && !existsSync(marker)) {
      writeFileSync(marker, 'after step 1');
      process.kill(process.pid, 'SIGKILL');
    }
    return outcome;
  },
});

const playbooks = new Playbooks(deps);
const existing = await db.kysely.selectFrom('playbook_runs').selectAll().executeTakeFirst();
let runId = existing?.task_id;
if (!runId) {
  const { agent } = await agents.hire(TENANT, {
    roleId: 'writer',
    authority: { 'note.send': 'do-quietly' },
    skipShadow: true,
  });
  const playbook = await playbooks.store.create(TENANT, {
    agentId: agent.id,
    title: 'Two notes',
    document: '1. Send the first note\n2. Send the second note',
    triggers: [],
  });
  runId = (await playbooks.runNow(TENANT, playbook.id)).task.id;
}
harness.start();
for (;;) {
  const task = await harness.tasks.get(TENANT, runId);
  const parked = task?.state === 'waiting' && task.waitingFor?.kind !== 'child';
  if (task && (task.state === 'done' || task.state === 'failed' || parked)) {
    const output = (await deps.store.run(TENANT, runId))?.output;
    process.stdout.write(JSON.stringify({ state: task.state, output }));
    await harness.stop();
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
