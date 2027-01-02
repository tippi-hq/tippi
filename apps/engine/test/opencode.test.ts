import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ModelSource } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAcpPrompt } from '../src/cli-agents/acp-run.js';
import { DEFAULT_MODEL, launchSpec, openCodePath } from '../src/cli-agents/cli-agents.js';
import { detectCliAgents } from '../src/cli-agents/cli-sign-in.js';
import { openPage } from '../src/cli-agents/open-page.js';
import {
  openCodeModels,
  signOutOfOpenCode,
  startingOpenCodeModel,
} from '../src/cli-agents/opencode.js';
import { newId } from '../src/ids.js';
import { SignIns } from '../src/models/sign-ins.js';
import { prepareOpenCodeHome } from '../src/sandbox/opencode-home.js';
import { offlineCodex } from './codex-harness.js';
import { testSandbox } from './sandbox-harness.js';

// A real one would open the developer's browser.
vi.mock('../src/cli-agents/open-page.js', () => ({ openPage: vi.fn(async () => undefined) }));

/** Homebrew's own would be found, whatever the test's PATH and home folder are. */
const HOMEBREW = ['/opt/homebrew/bin/opencode', '/usr/local/bin/opencode'].some(existsSync);

const FAKE = new URL('./fixtures/fake-opencode.mjs', import.meta.url);

// The stand-in is a script, and tippi doesn't use OpenCode on Windows yet.
describe.skipIf(process.platform === 'win32')('OpenCode', () => {
  const original = { PATH: process.env.PATH, HOME: process.env.HOME };
  let home: string;
  let installed: string;
  let box: ReturnType<typeof testSandbox>;

  /** Answers for OpenCode's public lists, which name the models. */
  const lists = (answer: (url: string) => Response) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => answer(url)),
    );

  beforeEach(async () => {
    lists(() => new Response('', { status: 503 }));
    box = testSandbox({ now: () => 0 });
    home = join(box.dir, 'home');
    installed = join(home, '.opencode', 'bin');
    await mkdir(installed, { recursive: true });
    process.env.HOME = home;
    // Without the developer's own CLIs, but with the Node the stand-in runs on.
    process.env.PATH = [installed, join(process.execPath, '..'), '/usr/bin', '/bin'].join(
      delimiter,
    );
  });
  afterEach(() => {
    Object.assign(process.env, original);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function install(folder = installed, edit = (script: string) => script) {
    const path = join(folder, 'opencode');
    await copyFile(FAKE, path);
    await writeFile(path, edit(await readFile(path, 'utf8')));
    await chmod(path, 0o755);
    return path;
  }
  const data = () => join(box.dir, 'tippi-home', 'opencode', 'data');
  async function signedIn() {
    await mkdir(data(), { recursive: true });
    await writeFile(join(data(), 'signed-in'), '');
  }
  const calls = async () => (await readFile(join(home, 'calls'), 'utf8')).trim().split('\n');

  it('asks its version without giving it tippi’s own settings, such as the engine’s token', async () => {
    vi.stubEnv('TIPPI_TOKEN', 'secret');
    const path = await install(installed, (script) =>
      script.replace("'opencode 2.7.0'", "process.env.TIPPI_TOKEN ?? 'opencode 2.7.0'"),
    );
    expect(await openCodePath()).toBe(path);
  });

  it('offers only its own services’ models, by name, and starts on one that is recommended', async () => {
    await install();
    await signedIn();
    lists((url) =>
      Response.json({
        data: url.includes('/go/')
          ? [
              { id: 'beam-contributor', name: 'Beam', go: { training: true, featured: true } },
              { id: 'glm', name: 'GLM', go: { training: false, featured: false } },
              { id: 'kimi', name: 'Kimi K3', go: { training: false, featured: true } },
            ]
          : [{ id: 'big-pickle', name: 'Big Pickle' }, { unreadable: true }],
      }),
    );
    const go = { service: 'Go', trainsOnPrompts: false };
    const zen = (trainsOnPrompts: boolean) => ({ service: 'Zen', trainsOnPrompts });
    expect(await openCodeModels(box.sandbox)).toEqual([
      { id: 'opencode-go/kimi', name: 'Kimi K3', ...go },
      { id: 'opencode-go/glm', name: 'GLM', ...go },
      { id: 'opencode-go/beam-contributor', name: 'Beam', service: 'Go', trainsOnPrompts: true },
      { id: 'opencode/a-paid-one', name: 'a-paid-one', ...zen(false) },
      {
        id: 'opencode/deepseek-v4.1-flash-free',
        name: 'deepseek-v4.1-flash-free',
        ...zen(false),
      },
      { id: 'opencode/hy4-flash-free', name: 'hy4-flash-free', ...zen(false) },
      { id: 'opencode/big-pickle', name: 'Big Pickle', ...zen(true) },
      // Nothing says it doesn't, and it is free.
      { id: 'opencode/crux-free', name: 'crux-free', ...zen(true) },
    ]);
  });

  it('without the public lists, still never starts on a model that trains on prompts', async () => {
    await install();
    await signedIn();
    const models = await openCodeModels(box.sandbox);
    expect(models.map(({ name }) => name)).toEqual([
      'glm',
      'kimi',
      'beam-contributor',
      'a-paid-one',
      'deepseek-v4.1-flash-free',
      'hy4-flash-free',
      'big-pickle',
      'crux-free',
    ]);
  });

  it('starts on a free model when every one of Go’s trains on prompts, whatever its name', async () => {
    await install();
    await signedIn();
    const go = { training: true, featured: true };
    lists(() => Response.json({ data: ['glm', 'kimi'].map((id) => ({ id, name: id, go })) }));
    const [first] = await openCodeModels(box.sandbox);
    expect(first?.id).toBe('opencode/deepseek-v4.1-flash-free');
  });

  it('starts on another free model, not one that costs credits, once the usual one is gone', async () => {
    const left = ['opencode/a-paid-one', 'opencode/crux-free', 'opencode/hy4-flash-free'];
    expect(await startingOpenCodeModel(left)).toBe('opencode/hy4-flash-free');
  });

  describe('in a run', () => {
    const reply = async (modelId: string, resume?: string) => {
      const prompt = [{ type: 'text' as const, text: 'Say hello' }];
      const cwd = box.sandbox.root('p1');
      await mkdir(cwd, { recursive: true });
      const result = await runAcpPrompt({
        kind: 'opencode',
        modelId,
        cwd,
        root: cwd,
        prompt,
        ...(resume ? { resume: { sessionId: resume, prompt } } : {}),
        sandbox: box.sandbox.forCli('p1'),
        ownTools: true,
        mcpServers: [],
        codex: offlineCodex(),
        signal: AbortSignal.timeout(10_000),
        onText: () => {},
        onStep: () => {},
      });
      return result.text;
    };

    it('answers with the agent’s model, in a new session and a resumed one', async () => {
      await install();
      await signedIn();
      expect(await reply('opencode-go/kimi')).toBe('opencode-go/kimi in new');
      expect(await reply('opencode-go/kimi', 'earlier')).toBe('opencode-go/kimi in earlier');
    });

    it('fails on a model it no longer has, so a backup answers and not another model', async () => {
      await install();
      await expect(reply('opencode-go/gone')).rejects.toThrow('model not found: opencode-go/gone');
    });

    it('gives a job that names no model the subscription’s first, or a free one', async () => {
      await install();
      expect(await reply('default')).toBe('opencode/deepseek-v4.1-flash-free in new');
      await signedIn();
      expect(await reply('default')).toBe('opencode-go/glm in new');
      // Any of them may be closed to the user's workspace, but hardly one OpenCode recommends.
      const go = { training: false, featured: true };
      const data = ['one-they-lack', 'kimi'].map((id) => ({ id, name: id, go }));
      lists(() => Response.json({ data }));
      expect(await reply('default')).toBe('opencode-go/kimi in new');
    });
  });

  it('takes the user’s settings and its own tools only where the agent may run commands', async () => {
    await install();
    const settings = join(home, '.config', 'opencode');
    await mkdir(settings, { recursive: true });
    const server = {
      type: 'http' as const,
      name: 'tippi',
      url: 'http://127.0.0.1:1/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer grant' }],
    };
    const launch = (ownTools: boolean) =>
      launchSpec('opencode', 'default', [server], async () => '', ownTools);
    const rules = (env: Record<string, string>) =>
      JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '').permissions;

    const free = await launch(true);
    expect(free.env.OPENCODE_CONFIG_DIR).toBe(await realpath(settings));
    expect(free.env).not.toHaveProperty('OPENCODE_CONFIG_PROJECT_DISABLE');
    expect(rules(free.env)).toEqual([{ action: '*', resource: '*', effect: 'allow' }]);

    const bounded = await launch(false);
    expect(bounded.env).not.toHaveProperty('OPENCODE_CONFIG_DIR');
    expect(bounded.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1');
    expect(rules(bounded.env)).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'tippi_*', resource: '*', effect: 'allow' },
    ]);
    // A call can wait a day for an approval.
    expect(JSON.parse(bounded.env.OPENCODE_CONFIG_CONTENT ?? '').mcp.servers.tippi).toMatchObject({
      url: server.url,
      headers: { Authorization: 'Bearer grant' },
      timeout: { execution: 24 * 60 * 60 * 1000 },
    });
  });

  it('passes over an OpenCode too old for tippi, for the one its installer left', async () => {
    const old = await mkdtemp(join(tmpdir(), 'tippi-old-'));
    await install(old, (script) => script.replace('opencode 2.7.0', '1.18.4'));
    process.env.PATH = [old, original.PATH].join(delimiter);
    expect(await openCodePath()).not.toBe(join(old, 'opencode'));
    await install();
    expect(await openCodePath()).toBe(join(installed, 'opencode'));
  });

  it.skipIf(HOMEBREW)(
    'is installed if missing, signed in to in the browser, and then added',
    async () => {
      const sources: ModelSource[] = [];
      const urls: string[] = [];
      const script = await readFile(FAKE, 'utf8');
      const signIns = new SignIns({
        tenantId: newId(),
        models: {
          listSources: async () => sources,
          addSource: async (_tenantId, { kind }) => {
            const source = { id: newId(), kind, name: kind, baseUrl: null, hasSecret: false };
            sources.push({ ...source, createdAt: 0 });
            return { ...source, createdAt: 0 };
          },
        },
        codex: offlineCodex(),
        sandbox: box.sandbox,
        fetchUrl: (async (url: string) => {
          urls.push(url);
          const to = '"$HOME/.opencode/bin/opencode"';
          return new Response(
            `#!/usr/bin/env bash\ncat > ${to} <<'CLI'\n${script}\nCLI\nchmod +x ${to}\n`,
          );
        }) as typeof fetch,
      });
      // Without one of the developer's own, but with the Node the stand-in runs on.
      process.env.PATH = [join(process.execPath, '..'), '/usr/bin', '/bin'].join(delimiter);
      const page = 'https://vendor.test/device?user_code=ABCD&client_id=opencode-cli';
      try {
        await signIns.start('opencode');
        const reaches = (status: object) =>
          vi.waitFor(() => expect(signIns.status('opencode')).toMatchObject(status), 10_000);
        await reaches({ state: 'signing-in', url: page });
        expect(urls).toEqual(['https://opencode.ai/v2/install']);
        // Without a terminal, OpenCode only prints the address.
        expect(openPage).toHaveBeenCalledWith(page);
        expect(sources).toEqual([]);

        await writeFile(join(home, 'approve'), '');
        await reaches({ state: 'ready' });
        expect(sources.map(({ kind }) => kind)).toEqual(['opencode']);
      } finally {
        signIns.close();
      }
    },
  );

  it('counts as signed in by its own account, and not by a key in the environment', async () => {
    await install();
    const found = async () =>
      (await detectCliAgents(box.sandbox)).find(({ kind }) => kind === 'opencode');
    expect(await found()).toMatchObject({ ready: false, models: [] });
    await signedIn();
    expect(await found()).toMatchObject({ ready: true });
    // OpenCode keeps a sign-in its vendor ended, and says so.
    await writeFile(join(home, 'expired'), '');
    expect(await found()).toMatchObject({ ready: false });
  });

  it('is still found, with the other subscriptions, when it can’t list its models', async () => {
    await install();
    await signedIn();
    await writeFile(join(home, 'offline'), '');
    expect(await detectCliAgents(box.sandbox)).toContainEqual(
      expect.objectContaining({ kind: 'opencode', ready: true, models: [DEFAULT_MODEL] }),
    );
  });

  it('never leaves a run half a shell while another one starts', async () => {
    const tippiHome = join(box.dir, 'tippi-home');
    const { TIPPI_OPENCODE_SHELL: shell = '' } = await prepareOpenCodeHome(tippiHome);
    const whole = await readFile(shell, 'utf8');
    let starting = true;
    const starts = (async () => {
      for (let i = 0; i < 200; i++) await prepareOpenCodeHome(tippiHome);
      starting = false;
    })();
    const seen = new Set<string>();
    while (starting) seen.add(await readFile(shell, 'utf8'));
    await starts;
    expect([...seen]).toEqual([whole]);
  });

  it.each([
    ['signs out', false],
    ['is offline', true],
  ])('leaves no sign-in or history behind when it %s', async (_, offline) => {
    await install();
    await signedIn();
    // One that ended is removed from OpenCode's list too.
    await writeFile(join(home, 'expired'), '');
    if (offline) await writeFile(join(home, 'offline'), '');
    await signOutOfOpenCode(box.sandbox);
    expect((await calls()).at(-1)).toBe('auth logout opencode cred_1 --standalone');
    expect(existsSync(join(box.dir, 'tippi-home', 'opencode'))).toBe(false);
  });
});
