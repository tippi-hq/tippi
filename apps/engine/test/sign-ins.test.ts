import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AddModelSource, ModelSource, SignInKind } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectCliAgents } from '../src/cli-agents/cli-sign-in.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { newId } from '../src/ids.js';
import { SignIns } from '../src/models/sign-ins.js';

// Only this test's own CLIs: a real one in /opt/homebrew/bin would open the developer's browser.
vi.mock('../src/cli-agents/cli-agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli-agents/cli-agents.js')>()),
  which: async (binary: string) => {
    const path = join(process.env.HOME ?? '', '.local', 'bin', binary);
    return existsSync(path) ? path : undefined;
  },
  // It has tests of its own, and would find the developer's.
  openCodePath: async () => undefined,
}));

/** The answer to a path sent exactly as written, which `fetch` would tidy up or refuse. */
function statusOf(port: string, path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
}

/** Of these, only Windows signs in from the sandbox: see windows-cli-install.test.ts. */
const sandbox = {
  launchSignIn: async () => {
    throw new Error('Signed in from the sandbox');
  },
  forgetOpenCode: async () => undefined,
};

const PAGE = 'https://vendor.test/authorize?state=abc';

// The CLIs and installers are stood in for by scripts, which tippi never runs on Windows.
describe.skipIf(process.platform === 'win32')('signing in to a model source', () => {
  const original = { PATH: process.env.PATH, HOME: process.env.HOME };
  let home: string;
  let bin: string;
  let added: AddModelSource[];
  let signIns: SignIns;

  beforeEach(async () => {
    // A computer with none of the CLIs: installers put them in ~/.local/bin.
    home = await mkdtemp(join(tmpdir(), 'tippi-home-'));
    bin = join(home, '.local', 'bin');
    await mkdir(bin, { recursive: true });
    process.env.HOME = home;
    process.env.PATH = ['/usr/bin', '/bin'].join(delimiter);
    added = [];
  });

  afterEach(() => {
    signIns?.close();
    Object.assign(process.env, original);
  });

  /** Sign-ins that save sources to memory, and reach the network only through `fetchUrl`. */
  function create(fetchUrl: typeof fetch = offline): SignIns {
    const sources: ModelSource[] = [];
    signIns = new SignIns({
      tenantId: newId(),
      models: {
        listSources: async () => sources,
        addSource: async (_tenantId, input) => {
          added.push(input);
          const { kind } = input;
          const source = {
            id: newId(),
            kind,
            name: kind,
            baseUrl: null,
            hasSecret: false,
            createdAt: 0,
          };
          sources.push(source);
          return source;
        },
      },
      codex: new CodexInstall({ fetchUrl }),
      sandbox,
      fetchUrl,
    });
    return signIns;
  }

  const offline = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;

  /** A CLI that is signed in once `~/signed-in` exists, and signs in when `~/approve` does. */
  const cli = `#!/bin/sh
test "$1" = --version && echo "codex-cli 99.0.0" && exit
echo "$*" >> "$HOME/calls"
env > "$HOME/env"
case "$*" in
  *status*) test -f "$HOME/signed-in" ;;
  *)
    echo "If the browser didn't open, visit:"
    echo "${PAGE}"
    while ! test -f "$HOME/approve"; do sleep 0.05; done
    touch "$HOME/signed-in" ;;
esac
`;

  async function addCli(name: string, script = cli): Promise<void> {
    await writeFile(join(bin, name), script);
    await chmod(join(bin, name), 0o755);
  }

  const reaches = (kind: SignInKind, status: object) =>
    vi.waitFor(() => expect(signIns.status(kind)).toMatchObject(status), { timeout: 5_000 });

  it.each([
    ['claude-code', 'claude', 'https://claude.ai/install.sh', 'auth status\nauth login\n'],
    ['codex', 'codex', 'https://chatgpt.com/codex/install.sh', 'login status\nlogin\n'],
    ['antigravity', 'agy', 'https://antigravity.google/cli/install.sh', 'login --status\nlogin\n'],
  ] as const)(
    'installs a missing %s, waits for the browser, then adds the subscription',
    async (kind, binary, page, calls) => {
      const installer = `#!/bin/bash
cat > "$HOME/.local/bin/${binary}" <<'CLI'
${cli}
CLI
chmod +x "$HOME/.local/bin/${binary}"
`;
      const release = Promise.withResolvers<void>();
      const urls: string[] = [];
      create((async (url: string) => {
        urls.push(url);
        await release.promise;
        return new Response(installer);
      }) as typeof fetch);

      expect(await signIns.start(kind)).toEqual({ state: 'starting' });
      await reaches(kind, { state: 'installing', progress: null });
      release.resolve();
      await reaches(kind, { state: 'signing-in', url: PAGE });
      expect(added).toEqual([]);

      await writeFile(join(home, 'approve'), '');
      await reaches(kind, { state: 'ready' });
      expect(added).toEqual([{ kind }]);
      expect(urls).toEqual([page]);
      expect(await readFile(join(home, 'calls'), 'utf8')).toBe(calls);
    },
  );

  it.each([
    ['claude-code', 'claude', '$HOME/.claude/downloads/claude-9.9.9-linux-x64', 340],
    // By itself, mktemp ignores TMPDIR on a Mac.
    ['codex', 'codex', '$(mktemp -d "$TMPDIR/tmp.XXXXXX")/codex-package.tar.gz', 185],
    ['antigravity', 'agy', '$HOME/.cache/antigravity/staging/agy.tar.gz', 125],
  ] as const)('shows how far the download of a missing %s is', async (kind, binary, file, size) => {
    const half = `#!/bin/bash
file="${file}"
mkdir -p "$(dirname "$file")"
# What an earlier install left doesn't count.
truncate -s 900000000 "$file-old" && touch -t 202001010000 "$file-old"
truncate -s ${size * 500_000} "$file"
while ! test -f "$HOME/received"; do sleep 0.05; done
truncate -s ${size * 2_000_000} "$file"
while ! test -f "$HOME/unpacked"; do sleep 0.05; done
rm "$file" "$file-old"
rmdir "$(dirname "$file")"
cat > "$HOME/.local/bin/${binary}" <<'CLI'
${cli}
CLI
chmod +x "$HOME/.local/bin/${binary}"
`;
    create((async () => new Response(half)) as unknown as typeof fetch).start(kind);
    await reaches(kind, { state: 'installing', progress: 0.5 });
    await writeFile(join(home, 'received'), '');
    // Larger than expected, it stays short of the end until the install is over.
    await reaches(kind, { state: 'installing', progress: 0.95 });
    await writeFile(join(home, 'unpacked'), '');
    await reaches(kind, { state: 'signing-in' });
  });

  it('skips the install and the browser when the CLI is here and signed in, and adds it once', async () => {
    await addCli('agy');
    await writeFile(join(home, 'signed-in'), '');
    create();
    signIns.start('antigravity');
    await reaches('antigravity', { state: 'ready' });
    signIns.start('antigravity');
    await reaches('antigravity', { state: 'ready' });
    expect(added).toEqual([{ kind: 'antigravity' }]);
  });

  it('keeps tippi’s own settings, like its token, from the CLI', async () => {
    await addCli('codex');
    await writeFile(join(home, 'signed-in'), '');
    process.env.TIPPI_TOKEN = 'secret-token';
    try {
      create().start('codex');
      await reaches('codex', { state: 'ready' });
    } finally {
      delete process.env.TIPPI_TOKEN;
    }
    expect(await readFile(join(home, 'env'), 'utf8')).not.toContain('secret-token');
  });

  it('says so when the install fails, and a retry can still succeed', async () => {
    create();
    signIns.start('antigravity');
    await reaches('antigravity', {
      state: 'failed',
      error: 'Couldn’t install Antigravity. Check your internet connection and try again.',
    });
    await addCli('agy');
    await writeFile(join(home, 'signed-in'), '');
    signIns.start('antigravity');
    await reaches('antigravity', { state: 'ready' });
  });

  it('never runs an installer page that is not a script', async () => {
    create(
      (async () =>
        new Response('touch "$HOME/ran"; <html>Sign in to Wi-Fi</html>')) as typeof fetch,
    );
    signIns.start('claude-code');
    await reaches('claude-code', { state: 'failed' });
    await expect(readFile(join(home, 'ran'))).rejects.toThrow('ENOENT');
  });

  it('reports a sign-in the CLI gave up on', async () => {
    await addCli('claude', '#!/bin/sh\nexit 1\n');
    create().start('claude-code');
    await reaches('claude-code', {
      state: 'failed',
      error: 'Sign-in didn’t finish. Try again.',
    });
    expect(added).toEqual([]);
  });

  it.each([
    ['signs in', cli.replace('while', () => 'echo $$ > "$HOME/pid"; while')],
    ['checks who is signed in', '#!/bin/sh\necho $$ > "$HOME/pid"\nsleep 60\n'],
  ])('stops the CLI while it %s when the user cancels, and adds nothing', async (_, script) => {
    await addCli('claude', script);
    create().start('claude-code');
    const pid = await vi.waitFor(
      async () => {
        const written = Number(await readFile(join(home, 'pid'), 'utf8'));
        expect(written).toBeGreaterThan(0);
        return written;
      },
      { timeout: 5_000 },
    );

    signIns.cancel('claude-code');

    expect(signIns.status('claude-code')).toEqual({ state: 'idle' });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
    expect(added).toEqual([]);
  });

  it('kills a CLI that won’t stop when the user cancels', async () => {
    await addCli(
      'claude',
      '#!/bin/sh\ntrap "" TERM\necho $$ > "$HOME/pid"\nwhile :; do sleep 0.1; done\n',
    );
    create().start('claude-code');
    const pid = await vi.waitFor(async () => {
      const written = Number(await readFile(join(home, 'pid'), 'utf8'));
      expect(written).toBeGreaterThan(0);
      return written;
    }, 5_000);

    signIns.cancel('claude-code');

    const gone = () => expect(() => process.kill(pid, 0)).toThrow('ESRCH');
    try {
      await vi.waitFor(gone, 4_000);
    } finally {
      // Not left behind should this fail.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Gone, as it should be.
      }
    }
  });

  it('signs in to OpenRouter in the browser and keeps the key it makes', async () => {
    const exchanges: unknown[] = [];
    create((async (url: string, init: RequestInit) => {
      exchanges.push([url, JSON.parse(String(init.body))]);
      return Response.json({ key: 'sk-or-made-for-tippi' });
    }) as typeof fetch);
    // The first answer has the page: the web view on Linux wouldn't open it any later.
    const status = await signIns.start('openrouter');
    const page = new URL((status.state === 'signing-in' && status.url) || '');
    const callback = new URL(page.searchParams.get('callback_url') ?? '');

    // Something else on this machine that found the port.
    for (const path of ['/callback?code=stolen', '//[?code=stolen', `${callback.pathname}`]) {
      expect(await statusOf(callback.port, path)).toBe(400);
    }
    const answered = await fetch(`${callback}?code=the-code`);
    expect(await answered.text()).toContain('go back to tippi');

    await reaches('openrouter', { state: 'ready' });
    expect(added).toEqual([{ kind: 'openrouter', apiKey: 'sk-or-made-for-tippi' }]);
    expect(exchanges).toEqual([
      [
        'https://openrouter.ai/api/v1/auth/keys',
        {
          code: 'the-code',
          code_verifier: expect.stringMatching(/^[\w-]{43}$/),
          code_challenge_method: 'S256',
        },
      ],
    ]);
    await expect(fetch(callback)).rejects.toThrow();
  });

  it('tells CLIs that are signed in from those that are only installed', async () => {
    await addCli('claude', '#!/bin/sh\nexit 1\n');
    await addCli('agy', '#!/bin/sh\nexit 0\n');
    const found = await detectCliAgents(sandbox);
    expect(found.map(({ kind, ready }) => [kind, ready])).toEqual([
      ['claude-code', false],
      ['antigravity', true],
    ]);
  });
});
