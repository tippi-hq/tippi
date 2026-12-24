// Stands in for the engine: serves one page, and lets the test run code in that page, write lines
// for the app and read what the app wrote. Its address goes to `$TIPPI_HOME/fake-engine.json`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

if (process.env.FAKE_ENGINE_FAILS === process.env.TIPPI_BUILD) process.exit(1);

const received = [];
const input = createInterface({ input: process.stdin });
input.on('line', (line) => received.push(JSON.parse(line)));
// Windows has no signal to stop it with: the app closes its input.
if (process.platform === 'win32') {
  input.on('close', () => {
    writeFileSync(`${process.env.TIPPI_HOME}/stopped`, process.env.TIPPI_BUILD);
    process.exit(0);
  });
}

const asked = [];
const pollers = [];
const results = new Map();
const hand = () => {
  while (asked.length > 0 && pollers.length > 0) pollers.shift().end(JSON.stringify(asked.shift()));
};

const PAGE = `<!doctype html><title>page</title><script>
  let openings = 0;
  addEventListener('tippi-open', () => openings++);
  (async () => {
    for (;;) {
      const { id, code } = await (await fetch('/poll')).json();
      let result;
      try { result = { value: await (0, eval)('(async () => (' + code + '))()') }; }
      catch (error) { result = { error: error.message }; }
      await fetch('/result?id=' + id, { method: 'POST', body: JSON.stringify(result) });
    }
  })();
</script>`;

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://engine');
  let body = '';
  for await (const chunk of request) body += chunk;
  switch (url.pathname) {
    case '/':
      return response.setHeader('content-type', 'text/html').end(PAGE);
    // The browser asks for this by itself, whenever it likes.
    case '/favicon.ico':
      return response.writeHead(404).end();
    case '/poll':
      pollers.push(response);
      return hand();
    case '/result':
      results.get(url.searchParams.get('id'))?.end(body);
      return response.end();
    case '/eval': {
      const id = String(results.size + 1);
      results.set(id, response);
      asked.push({ id, code: body });
      return hand();
    }
    case '/line':
      process.stdout.write(`${body}\n`);
      return response.end();
    case '/received':
      return response.end(JSON.stringify(received));
    default:
      received.push({ path: url.pathname, authorization: request.headers.authorization });
      return response.writeHead(204).end();
  }
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  mkdirSync(process.env.TIPPI_HOME, { recursive: true });
  const env = { build: process.env.TIPPI_BUILD, keychain: process.env.TIPPI_KEYCHAIN };
  const about = JSON.stringify({ port, pid: process.pid, env });
  writeFileSync(`${process.env.TIPPI_HOME}/fake-engine.json`, about);
  const url = `http://127.0.0.1:${port}/?token=secret`;
  process.stdout.write(`${JSON.stringify({ event: 'ready', port, url })}\n`);
});
process.on('SIGTERM', () => process.exit(0));
