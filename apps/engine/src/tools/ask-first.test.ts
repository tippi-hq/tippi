import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { narrowScope } from '../tasks/limits.js';
import { commandAnswers, commandNames, powershellNames } from './shell.js';
import { coverage, defineTool, modelInput, splitFlag } from './tool.js';

const base = {
  group: 'web',
  description: 'A tool',
  label: () => 'Using it',
  run: async () => null,
};
const internal = defineTool({ ...base, name: 'read', input: z.object({ path: z.string() }) });
const flaggable = defineTool({
  ...base,
  name: 'write',
  input: z.object({ path: z.string() }),
  askFirst: { covers: () => [{ key: 'write', label: 'Writing files' }] },
});
const remote = (properties: Record<string, unknown>) =>
  defineTool({
    ...base,
    name: 'GMAIL_SEND_EMAIL',
    input: z.record(z.string(), z.unknown()),
    inputSchema: { type: 'object', properties },
    external: { actionType: 'email.send' },
  });

describe('the ask_first flag', () => {
  it('is offered on gated tools only', () => {
    const shape = (input: ReturnType<typeof modelInput>) =>
      'zod' in input ? z.toJSONSchema(input.zod) : input.json;
    expect(shape(modelInput(internal)).properties).not.toHaveProperty('ask_first');
    expect(shape(modelInput(flaggable)).properties).toHaveProperty('ask_first');
    // A tool that asks every time has nothing to flag.
    const always = defineTool({ ...flaggable, askFirst: { covers: () => [], once: true } });
    expect(shape(modelInput(always)).properties).not.toHaveProperty('ask_first');
    expect(shape(modelInput(remote({ to: {} }))).properties).toMatchObject({
      to: {},
      ask_first: { type: 'boolean' },
    });
  });

  it('comes off the input before the tool sees it, and asks unless missing or false', () => {
    expect(splitFlag(flaggable, { path: 'a', ask_first: true })).toEqual({
      askFirst: true,
      input: { path: 'a' },
    });
    expect(splitFlag(flaggable, { path: 'a', ask_first: 'yes' }).askFirst).toBe(true);
    expect(splitFlag(flaggable, { path: 'a', ask_first: false }).askFirst).toBe(false);
    expect(splitFlag(internal, { path: 'a', ask_first: true })).toEqual({
      askFirst: false,
      input: { path: 'a', ask_first: true },
    });
  });

  it('leaves a remote tool its own ask_first input', () => {
    const own = remote({ ask_first: { type: 'string' } });
    expect(modelInput(own)).toEqual({ json: own.inputSchema });
    expect(splitFlag(own, { ask_first: 'x' })).toEqual({
      askFirst: false,
      input: { ask_first: 'x' },
    });
  });

  it('covers the tool itself when it names nothing narrower', () => {
    expect(coverage(remote({}), {})).toEqual([{ key: 'GMAIL_SEND_EMAIL', label: 'Using it' }]);
    const empty = defineTool({
      ...base,
      name: 'x',
      input: z.object({}),
      askFirst: { covers: () => [] },
    });
    expect(coverage(empty, {})).toEqual([{ key: 'x', label: 'Using it' }]);
  });
});

describe('commandNames', () => {
  it.each([
    ['rm -rf build', ['rm']],
    ['cd app && rm -rf build | tee log', ['rm', 'tee']],
    ['NODE_ENV=prod /usr/bin/npm run deploy; git push', ['npm', 'git']],
    ['(cd web && make)', ['make']],
    ['git commit -m "wip; rm temp"', ['git']],
    ['cd app', ['cd']],
    ['make 2>&1 | tee log', ['make', 'tee']],
    ['npm test &> out.log', ['npm']],
    ['python3 scripts/build.py --check', ['python3']],
  ])('reads %s', (command, names) => {
    expect(commandNames(command)).toEqual(names);
  });

  it.each([
    "bash -c 'rm -rf build'",
    'echo $(rm -rf build)',
    'echo `rm x`',
    'nice -n 10 rm -rf build',
    'sudo rm x',
    'caffeinate -i rm -rf build',
    'if true; then rm -rf build; fi',
    'for f in *; do rm $f; done',
    "r''m -rf src",
    '$tool -rf src',
    '2>/dev/null ls',
    `python3 -c 'import os; os.system("make")'`,
    "node -e \"require('fs').rmSync('x')\"",
    "perl -pi -e 's/a/b/' file",
    '> out rm -rf build',
    'find . -exec rm {} \\;',
    'cat > data <<EOF\nQUJD\nEOF',
    'echo "unclosed',
    `${'x'.repeat(65)} --flag`,
  ])('leaves %s to be asked about as itself', (command) => {
    expect(commandNames(command)).toBeUndefined();
  });

  it.each(["bash -c 'rm -rf build'", "r''m -rf src", 'r"m" -rf src', 'r\\m -rf src'])(
    'holds a refused rm against %s',
    (command) => {
      expect(commandAnswers.refusedBy({ command })).toContain('run_command:rm');
    },
  );
});

describe('narrowScope', () => {
  const scope = (mode?: 'auto' | 'manual') => ({ tools: [], connectors: [], mode });
  it('runs delegated work in the stricter of the two modes', () => {
    expect(narrowScope(scope('auto'), scope('auto')).mode).toBe('auto');
    expect(narrowScope(scope('manual'), scope('auto')).mode).toBe('manual');
    expect(narrowScope(scope('auto'), scope('manual')).mode).toBe('manual');
    expect(narrowScope(scope(), scope('auto')).mode).toBe('manual');
  });
});

describe('powershellNames', () => {
  it.each([
    ['rm -Recurse build', ['rm']],
    ['cd app; NPM.cmd run deploy | Tee-Object log', ['npm', 'tee-object']],
    ['git commit -m "wip (rm temp)" ', undefined],
    ['git.exe status', ['git']],
    ['Remove-Item build', ['remove-item']],
  ])('reads %s', (command, names) => {
    expect(powershellNames(command)).toEqual(names);
  });

  it.each([
    'ls | % { rm $_ }',
    'ls | ForEach-Object Delete',
    'iex "rm x"',
    'cmd /c rm x',
    'PowerShell.exe -c rm x',
    '& "rm" x',
    '$a = "rm"; & $a x',
    'echo (rm x)',
    'echo "$(rm x)"',
    'r`m x',
    'Set-Alias ls rm; ls x',
    'Start-Process rm x',
    '[IO.File]::Delete("x")',
    'node.exe -e "x"',
    'Python -c "x"',
    '.\\rm.ps1 x',
  ])('leaves %s to be asked about as itself', (command) => {
    expect(powershellNames(command)).toBeUndefined();
  });

  it.each(['r`m x', 'RM x', 'cmd /c "rm x"'])('holds a refused rm against %s', (command) => {
    expect(commandAnswers.refusedBy({ command })).toContain('run_command:rm');
  });
});
