#!/usr/bin/env node
// Stands in for the `claude` CLI: reads a stream-json prompt, then prints stream-json lines like `claude -p`.
import { readFileSync } from 'node:fs';

const { content } = JSON.parse(readFileSync(0, 'utf8')).message;
const text = content.filter((block) => block.type === 'text').map((block) => block.text);
const images = content.filter((block) => block.type === 'image' && block.source.data);
const args = process.argv.slice(2);
const print = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
if (!args.includes('--tools') || args[args.indexOf('--tools') + 1] !== '') {
  print({ type: 'result', is_error: true, result: 'built-in tools were not turned off' });
  process.exit(1);
}
print({ type: 'system', subtype: 'init' });
for (const text of ['Hello', ' from Claude']) {
  print({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  });
}
print({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: {} }] },
});
print({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } });
print({
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    delta: {
      type: 'text_delta',
      text: ` (text: ${text.join('').length}, images: ${images.length})`,
    },
  },
});
print({
  type: 'result',
  is_error: false,
  result: 'done',
  usage: { input_tokens: 12, output_tokens: 5 },
});
