#!/usr/bin/env node
// Stands in for the `claude` CLI: reads stream-json prompts until its input ends, and prints
// stream-json lines for each like `claude -p`.
// With a `sessions` folder beside it, it keeps sessions there and logs each call to calls.jsonl.
// (A folder, not an environment variable: sandboxed runs don't get the engine's environment.)
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const print = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
// Either its own tools are off, or tippi's sandbox bounds the run and its own prompts and
// sandbox are off.
const settings = args.includes('--settings')
  ? JSON.parse(args[args.indexOf('--settings') + 1])
  : {};
const toolsOff = args.includes('--tools') && args[args.indexOf('--tools') + 1] === '';
const bounded =
  args[args.indexOf('--permission-mode') + 1] === 'bypassPermissions' &&
  settings.sandbox?.enabled === false;
if (toolsOff === bounded) {
  print({ type: 'result', is_error: true, result: 'own tools neither off nor bounded' });
  process.exit(1);
}
let resumed = args.includes('--resume');
const session = args[args.indexOf(resumed ? '--resume' : '--session-id') + 1];
const sessions = join(dirname(process.argv[1] ?? ''), 'sessions');
const dir = existsSync(sessions) ? sessions : undefined;
let background = false;
const token = () =>
  JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.tippi?.headers.Authorization;
for await (const line of createInterface({ input: process.stdin })) {
  await answer(JSON.parse(line).message.content);
}
// Its input over, it waits for what it left in the background, and says how that ended.
if (background) {
  print({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: ' The build passed.' },
    },
  });
  print({ type: 'result', is_error: false, result: 'done' });
}

async function answer(content) {
  const text = content.filter((block) => block.type === 'text').map((block) => block.text);
  const images = content.filter((block) => block.type === 'image' && block.source.data);
  if (dir) {
    appendFileSync(
      join(dir, 'calls.jsonl'),
      `${JSON.stringify({ pid: process.pid, token: token(), session, resumed, ownTools: bounded, text: text.join('') })}\n`,
    );
    if (resumed && !existsSync(join(dir, session))) {
      print({
        type: 'result',
        is_error: true,
        result: `No conversation found with session ID: ${session}`,
      });
      process.exit(1);
    }
    writeFileSync(join(dir, session), '');
  }
  // A prompt after the first carries on in the session without starting again.
  resumed = true;
  print({ type: 'system', subtype: 'init' });
  print({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: 'Weighing it' },
    },
  });
  for (const text of ['Hello', ' from Claude']) {
    print({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    });
  }
  const asked = (request) =>
    text.join('').endsWith(`${request}\n\nReply to the user’s last message.`);
  // A prompt asking to take a while answers late; one asking to fail breaks off once started.
  if (asked('Take a while')) await new Promise((resolve) => setTimeout(resolve, 1500));
  // One asking to send a note calls the tool tippi lends it, side by side with filing a ticket when
  // asked for both, and waits however long the answers take.
  const callTool = async (name, input) => {
    const { url, headers } = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.tippi;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: input },
      }),
    });
    await response.text();
  };
  const sendNote = () => callTool('send_note', { to: 'sam', text: 'hello' });
  if (asked('Send the note')) await sendNote();
  if (asked('Send a note and file a ticket')) {
    await Promise.all([sendNote(), callTool('create_ticket', { teamId: 'team-7' })]);
  }
  if (asked('Find nothing') || asked('Find nothing and fail')) await callTool('nothing_new', {});
  if (asked('Fail halfway') || asked('Find nothing and fail')) {
    print({ type: 'result', is_error: true, result: 'Connection lost' });
    process.exit(1);
  }
  const todos = [{ content: 'Look it up', status: 'in_progress', activeForm: 'Looking it up' }];
  print({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'p1', name: 'TodoWrite', input: { todos } }] },
  });
  print({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1' }] } });
  const lookup = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls notes' } };
  print({ type: 'assistant', message: { content: [lookup] } });
  const listing = { type: 'tool_result', tool_use_id: 't1', content: 'a.txt\nb.txt' };
  print({ type: 'user', message: { content: [listing] } });
  print({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: {
        type: 'text_delta',
        text: `Read (text: ${text.join('').length}, images: ${images.length})`,
      },
    },
  });
  // A prompt asking for a late report gets the earlier call announced and finished again mid-sentence.
  if (asked('Report late')) {
    print({ type: 'assistant', message: { content: [lookup] } });
    print({ type: 'user', message: { content: [listing] } });
    print({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' and done.' } },
    });
  }
  // One asking to watch the build leaves it running in the background.
  if (asked('Watch the build')) {
    background = true;
    print({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 'b1' }] });
  }
  print({
    type: 'result',
    is_error: false,
    result: 'done',
    usage: { input_tokens: 12, output_tokens: 5 },
  });
  // One asking to wake up later starts a turn of its own once it has answered.
  if (asked('Wake up later')) {
    setTimeout(() => print({ type: 'assistant', message: { content: [] } }), 100);
  }
}
