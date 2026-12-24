import { existsSync } from 'node:fs';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Agent, ModelChoice, ServerEvent } from '@tippi/protocol';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { ChatStore, titleFrom } from '../src/chat/chat-store.js';
import { ChatNamer, titleFromAnswer } from '../src/chat/chat-title.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { transaction } from '../src/db/transaction.js';
import { EngineEvents } from '../src/events.js';
import { newId } from '../src/ids.js';
import { ProjectStore } from '../src/projects/project-store.js';
import { interpretWhen } from '../src/schedules/interpret.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { testProjects } from './projects-harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels, TEST_MODEL } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
const FIRST_MESSAGE = 'Can you plan the launch for next week?\nWe ship on Friday.';
const BROKEN: ModelChoice = { sourceId: TEST_MODEL.sourceId, modelId: 'broken-model' };
const HANGING: ModelChoice = { sourceId: TEST_MODEL.sourceId, modelId: 'hanging-model' };
const REMOVED: ModelChoice = { sourceId: newId(), modelId: 'gone' };
const CLAUDE_CODE: ModelChoice = { sourceId: newId(), modelId: 'haiku' };
const ANTIGRAVITY: ModelChoice = { sourceId: newId(), modelId: 'gemini' };

/** Stands in for `agy acp`: starts a name, then ends its turn on its token limit. */
const CUT_OFF_AGENT = `#!/usr/bin/env node
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let buffered = '';
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  const lines = buffered.split('\\n');
  buffered = lines.pop();
  for (const line of lines.filter(Boolean)) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === 'session/new') send({ id, result: { sessionId: 's1' } });
    if (method === 'session/prompt') {
      const content = { type: 'text', text: 'Launch' };
      const update = { sessionUpdate: 'agent_message_chunk', content };
      send({ method: 'session/update', params: { sessionId: 's1', update } });
      send({ id, result: { stopReason: 'max_tokens' } });
    }
  }
});
`;

/** Answers every question with `answer`. */
function answering(answer: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: answer }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: {
        inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      warnings: [],
    }),
  });
}

const broken = new MockLanguageModelV4({
  doGenerate: async () => {
    throw new Error('Provider unavailable');
  },
});

/** Answers nothing until aborted, and fails at once when asked already aborted, as fetch does. */
const hanging = new MockLanguageModelV4({
  doGenerate: (options) =>
    new Promise((_resolve, reject) => {
      const signal = options.abortSignal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason));
    }),
});

describe('titleFromAnswer', () => {
  it('reads the name out of what a model wraps it in', () => {
    expect(titleFromAnswer('Launch plan for Friday')).toBe('Launch plan for Friday');
    expect(titleFromAnswer('\n  "Launch plan for Friday."  \n')).toBe('Launch plan for Friday');
    expect(titleFromAnswer('"Launch plan for Friday".')).toBe('Launch plan for Friday');
    expect(titleFromAnswer('Title: **Launch plan**\nAnything after')).toBe('Launch plan');
    expect(titleFromAnswer("Here's a name for this chat:\n\nLaunch plan")).toBe('Launch plan');
    expect(titleFromAnswer('# `Launch plan`')).toBe('Launch plan');
    expect(titleFromAnswer(`${'word '.repeat(30)}`)).toHaveLength(60);
  });

  it('gives nothing for an empty answer, or one that names no chat', () => {
    expect(titleFromAnswer('')).toBeUndefined();
    expect(titleFromAnswer(' \n "" \n')).toBeUndefined();
    expect(titleFromAnswer('A name:')).toBeUndefined();
    expect(titleFromAnswer('New chat')).toBeUndefined();
  });
});

describe.each(DATABASE_KINDS)('chat titles (%s)', (kind) => {
  let db: Db;
  let chat: ChatStore;
  let agents: AgentStore;
  let projects: ProjectStore;
  let model: MockLanguageModelV4;
  let events: ServerEvent[];

  beforeEach(async () => {
    db = await freshDatabase(kind);
    const engineEvents = new EngineEvents();
    chat = new ChatStore(db, systemClock, engineEvents);
    projects = testProjects(db, { clock: systemClock, events: engineEvents });
    agents = new AgentStore(
      db,
      systemClock,
      chat,
      projects,
      () => loadRoles(ROLES_DIR),
      defaultModels,
    );
    model = answering('Launch plan for Friday');
    events = [];
    engineEvents.subscribe(({ event }) => events.push(event));
  });

  afterEach(async () => {
    await db.close();
  });

  const deps = () => {
    const models = mockModels(
      (choice) =>
        choice.modelId === BROKEN.modelId
          ? broken
          : choice.modelId === HANGING.modelId
            ? hanging
            : model,
      [REMOVED.sourceId],
      [CLAUDE_CODE.sourceId],
    );
    return {
      db,
      clock: systemClock,
      models: {
        ...models,
        target: async (tenantId: string, choice: ModelChoice) =>
          choice.sourceId === ANTIGRAVITY.sourceId
            ? { ...choice, kind: 'antigravity' as const }
            : models.target(tenantId, choice),
      },
      ...sandboxDeps(systemClock),
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      chat,
    };
  };

  /** An agent on `models`, its namer, and a chat named for now after its first message's line. */
  async function setup(models: ModelChoice[], title = titleFrom(FIRST_MESSAGE)) {
    const { agent, session: greeting } = await agents.hire(TENANT, {
      roleId: 'content-writer',
      models,
    });
    const session = await transaction(db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: greeting.projectId,
        agentId: agent.id,
        title,
      }),
    );
    const namer = new ChatNamer(deps());
    const name = () => namer.name(TENANT, agent, session.projectId, session.id, FIRST_MESSAGE);
    return { agent, session, namer, name };
  }

  const titleOf = async (id: string) => (await chat.getSession(TENANT, id))?.title;

  it("names a chat from its first message with the agent's model, and records the usage", async () => {
    const { agent, session, name } = await setup([TEST_MODEL]);
    await name();
    expect(await titleOf(session.id)).toBe('Launch plan for Friday');
    expect(events).toContainEqual({
      type: 'session',
      session: expect.objectContaining({ id: session.id, title: 'Launch plan for Friday' }),
    });
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain('We ship on Friday.');
    expect(await agents.usage(TENANT, agent.id)).toMatchObject({
      inputTokens: 50,
      outputTokens: 5,
    });
  });

  it('asks the backup model when the primary fails', async () => {
    const { session, name } = await setup([BROKEN, TEST_MODEL]);
    await name();
    expect(await titleOf(session.id)).toBe('Launch plan for Friday');
  });

  it('keeps the first line when no model answers', async () => {
    const { session, name } = await setup([BROKEN]);
    await expect(name()).resolves.toBeUndefined();
    expect(await titleOf(session.id)).toBe(titleFrom(FIRST_MESSAGE));
  });

  it('keeps the first line when the model answers with no name', async () => {
    model = answering('  \n');
    const { session, name } = await setup([TEST_MODEL]);
    await name();
    expect(await titleOf(session.id)).toBe(titleFrom(FIRST_MESSAGE));
  });

  it('never renames a chat whose name changed while the model thought', async () => {
    const { session, name } = await setup([TEST_MODEL], 'Named by the user');
    await name();
    expect(await titleOf(session.id)).toBe('Named by the user');
  });

  it('stops naming when the engine stops, and asks no backup after', async () => {
    const { session, namer, name } = await setup([HANGING, TEST_MODEL]);
    // The model is shared by both databases' runs: wait for this run's own call.
    const callsBefore = hanging.doGenerateCalls.length;
    let done = false;
    void name().then(() => {
      done = true;
    });
    await expect.poll(() => hanging.doGenerateCalls.length).toBeGreaterThan(callsBefore);
    await namer.stop();
    // Stopping waits for naming to end, before the engine closes the database under it.
    expect(done).toBe(true);
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(await titleOf(session.id)).toBe(titleFrom(FIRST_MESSAGE));
  });

  // These start a stand-in CLI that is a script, which tippi never runs on Windows.
  describe.skipIf(process.platform === 'win32')('with a subscription CLI', () => {
    let originalPath: string | undefined;
    let bin: string;

    beforeAll(async () => {
      bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
      // Streams the start of a name, says so, then hangs as a slow CLI does.
      const delta = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Launch' } };
      await writeFile(
        join(bin, 'claude'),
        [
          '#!/bin/sh',
          `echo '${JSON.stringify({ type: 'system', subtype: 'init' })}'`,
          `echo '${JSON.stringify({ type: 'stream_event', event: delta })}'`,
          'touch "$(dirname "$0")/answering"',
          'exec sleep 30',
          '',
        ].join('\n'),
      );
      await chmod(join(bin, 'claude'), 0o755);
      await writeFile(join(bin, 'agy'), CUT_OFF_AGENT);
      await chmod(join(bin, 'agy'), 0o755);
      originalPath = process.env.PATH;
      process.env.PATH = [bin, originalPath].join(delimiter);
    });

    afterAll(() => {
      process.env.PATH = originalPath;
    });

    it('takes no half-written name from a CLI stopped mid-answer', async () => {
      const { session, namer, name } = await setup([CLAUDE_CODE, TEST_MODEL]);
      const naming = name();
      await expect.poll(() => existsSync(join(bin, 'answering')), { timeout: 10_000 }).toBe(true);
      // Time for the half-written name to reach the engine.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await namer.stop();
      await naming;
      expect(await titleOf(session.id)).toBe(titleFrom(FIRST_MESSAGE));
      expect(model.doGenerateCalls).toHaveLength(0);
    });

    it('asks the backup when a CLI ends its turn before the answer is done', async () => {
      const { session, name } = await setup([ANTIGRAVITY, TEST_MODEL]);
      await name();
      expect(await titleOf(session.id)).toBe('Launch plan for Friday');
    });
  });

  describe("reading a job's time with the same models", () => {
    const interpret = async (agent: Agent) =>
      interpretWhen(
        deps(),
        TENANT,
        agent,
        await projects.defaultProject(TENANT),
        'every Monday at 10am',
        'UTC',
      );

    it('says why, when every model failed', async () => {
      const { agent } = await setup([BROKEN]);
      await expect(interpret(agent)).rejects.toThrow(
        `${agent.name}'s model could not read that: Provider unavailable`,
      );
    });

    it('says so, when no model is set up', async () => {
      const { agent } = await setup([REMOVED]);
      await expect(interpret(agent)).rejects.toThrow(
        `${agent.name} has no model to read that with.`,
      );
    });
  });
});
