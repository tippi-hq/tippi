/**
 * A real engine process for the crash tests: a chat agent asks to send a note, the user approves,
 * and the process SIGKILLs itself once the note is sent but before the model sees the result,
 * the first time only. Prints the task's state and the chat's last message once it settles.
 * Usage: approval-process <dir>
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { AgentStore } from '../../src/agents/agent-store.js';
import { loadRoles } from '../../src/agents/roles.js';
import { Approvals, approvalDecided } from '../../src/chat/approvals.js';
import { ChatStore } from '../../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../../src/chat/chat-task.js';
import { CodexInstall } from '../../src/cli-agents/codex-install.js';
import { ToolGrants } from '../../src/cli-agents/tool-grants.js';
import { systemClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/database.js';
import { Artifacts } from '../../src/projects/artifacts.js';
import { ProjectFiles } from '../../src/projects/files.js';
import type { StageHandlers } from '../../src/tasks/runner.js';
import { toolCatalog } from '../../src/tools/catalog.js';
import { defineTool } from '../../src/tools/tool.js';
import { createHarness } from '../harness.js';
import { testProjects } from '../projects-harness.js';
import { sandboxDeps } from '../sandbox-harness.js';
import { defaultModels, mockModels } from '../test-models.js';

const [dir = ''] = process.argv.slice(2);
const TENANT = 'local';
const outside = join(dir, 'outside-world.log');
const marker = join(dir, 'crashed');
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/** Sends a note, then says what the tool returned. */
const model = new MockLanguageModelV4({
  doStream: async ({ prompt }) => {
    const results = prompt.filter((message) => message.role === 'tool').at(-1);
    if (!results) {
      return {
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'tool-call' as const,
              toolCallId: 'c1',
              toolName: 'send_note',
              input: '{"to":"sam"}',
            },
            {
              type: 'finish' as const,
              finishReason: { unified: 'tool-calls' as const, raw: undefined },
              usage,
            },
          ],
        }),
      };
    }
    const outputs = results.content.map((part) => ('output' in part ? part.output : part));
    return {
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: `Saw ${JSON.stringify(outputs)}` },
          { type: 'text-end' as const, id: 't' },
          {
            type: 'finish' as const,
            finishReason: { unified: 'stop' as const, raw: undefined },
            usage,
          },
        ],
      }),
    };
  },
});

const sendNote = defineTool({
  name: 'send_note',
  group: 'web',
  description: 'Send a note',
  input: z.object({ to: z.string() }),
  label: ({ to }) => `Send a note to ${to}`,
  external: { actionType: 'note.send' },
  run: async ({ to }) => {
    appendFileSync(outside, `${to}\n`);
    return { sentTo: to };
  },
});

const db = await openDatabase({ kind: 'sqlite', path: join(dir, 'engine.db') });
let handlers: StageHandlers | undefined;
let approvals: Approvals | undefined;
const harness = await createHarness(db, (kind) => (kind === CHAT_TASK ? handlers : undefined), {
  approval: (tx, task, reason) =>
    approvals ? approvalDecided(approvals)(tx, task, reason) : Promise.resolve(false),
});
approvals = new Approvals(db, systemClock, harness.events, harness.tasks);
const chat = new ChatStore(db, systemClock, harness.events);
const rolesDir = fileURLToPath(new URL('../../../../roles', import.meta.url));
const projects = testProjects(db, { clock: systemClock, events: harness.events });
const agents = new AgentStore(
  db,
  systemClock,
  chat,
  projects,
  () => loadRoles(rolesDir),
  defaultModels,
);
const deps = {
  db,
  clock: systemClock,
  events: harness.events,
  tasks: harness.tasks,
  runner: harness.runner,
  chat,
  agents,
  projects,
  models: mockModels(() => model),
  tools: toolCatalog([sendNote]),
  grants: new ToolGrants(() => 'http://127.0.0.1:1'),
  codex: new CodexInstall(join(dir, 'codex')),
  ...sandboxDeps(systemClock),
  namer: { name: async () => {}, stop: async () => {} },
  files: new ProjectFiles(dir),
  artifacts: new Artifacts(db, systemClock, new ProjectFiles(dir)),
  jobs: { get: async () => undefined },
  approvals,
};
handlers = chatHandlers(deps);

// Done is recorded once the note went out, before its result is committed for the model.
harness.events.subscribe(({ event }) => {
  if (event.type === 'approval' && event.approval.status === 'done' && !existsSync(marker)) {
    writeFileSync(marker, 'after-approved-effect');
    process.kill(process.pid, 'SIGKILL');
  }
});

// The local engine is the only process on its database: leases from before a crash are stale.
await harness.queue.releaseAllLeases();
const existing = await db.kysely.selectFrom('sessions').select('id').executeTakeFirst();
const sessionId =
  existing?.id ??
  (
    await (async () => {
      const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
      await new ChatService(deps).send(TENANT, session.id, {
        content: 'Tell Sam',
        attachments: [],
      });
      return session;
    })()
  ).id;
harness.start();
for (;;) {
  const pending = (await approvals.ofSession(TENANT, sessionId)).find(
    (approval) => approval.status === 'pending',
  );
  if (pending) await approvals.decide(TENANT, pending.id, { decision: 'approve' });
  const task = await db.kysely
    .selectFrom('tasks')
    .select(['state'])
    .where('kind', '=', CHAT_TASK)
    .executeTakeFirst();
  if (task && (task.state === 'done' || task.state === 'failed')) {
    const last = (await chat.listMessages(TENANT, sessionId)).at(-1);
    process.stdout.write(JSON.stringify({ state: task.state, reply: last?.content }));
    await harness.stop();
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
