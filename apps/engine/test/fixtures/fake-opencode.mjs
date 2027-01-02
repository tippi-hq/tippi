#!/usr/bin/env node
// Stands in for OpenCode: signed in once `signed-in` is beside its database, which
// `auth login` makes once `~/approve` is there. `~/offline` cuts it off from its vendor,
// and `~/expired` ends the sign-in.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const command = process.argv.slice(2).join(' ');
const note = (text) => appendFileSync(join(process.env.HOME, 'calls'), `${text}\n`);

if (command === '--version') {
  console.log('opencode 2.7.0');
  process.exit();
}

const offline = existsSync(join(process.env.HOME, 'offline'));
const signedIn = join(dirname(process.env.OPENCODE_DB ?? ''), 'signed-in');
const models = [
  'anthropic/claude-of-the-users-own',
  'opencode/a-paid-one',
  'opencode/big-pickle',
  'opencode/crux-free',
  'opencode/deepseek-v4.1-flash-free',
  'opencode/hy4-flash-free',
  ...(existsSync(signedIn)
    ? ['opencode-go/beam-contributor', 'opencode-go/glm', 'opencode-go/kimi']
    : []),
];

if (command === 'acp') {
  let model;
  const answers = {
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    }),
    'session/new': () => session('new'),
    'session/resume': () => session('resumed'),
    'session/set_config_option': ({ configId, value }) => {
      if (configId === 'model' && models.includes(value)) model = value;
      else throw new Error(`model not found: ${value}`);
      return { configOptions: [] };
    },
    'session/prompt': ({ sessionId }) => {
      const content = { type: 'text', text: `${model} in ${sessionId}` };
      send({
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content } },
      });
      return { stopReason: 'end_turn' };
    },
  };
  const session = (sessionId) => {
    model = undefined;
    const options = models.map((value) => ({ value, name: value }));
    const choice = { id: 'model', name: 'Model', type: 'select', currentValue: '', options };
    return { sessionId, configOptions: [choice] };
  };
  const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    try {
      send({ id, result: answers[method](params) });
    } catch (error) {
      send({ id, error: { code: -32602, message: error.message } });
    }
  }
  process.exit();
}

note(command);
if (command.startsWith('auth list')) {
  const connections = [{ type: 'environment', name: 'OPENCODE_API_KEY' }];
  if (existsSync(signedIn)) {
    const expired = existsSync(join(process.env.HOME, 'expired'));
    const status = expired ? { status: { status: 'needs_auth', message: 'Signed out' } } : {};
    connections.push({ type: 'credential', id: 'cred_1', label: 'Ana', ...status });
  }
  console.log(JSON.stringify([{ id: 'opencode', name: 'OpenCode', connections }]));
} else if (command.startsWith('auth login')) {
  console.log('●  https://vendor.test/device?user_code=ABCD&client_id=opencode-cli\n');
  while (!existsSync(join(process.env.HOME, 'approve'))) await delay(50);
  writeFileSync(signedIn, '');
} else if (command.startsWith('auth logout')) {
  process.exitCode = offline ? 1 : 0;
} else if (command.startsWith('models')) {
  if (offline) process.exit(1);
  console.log(models.join('\n'));
}
