import { expect, it } from 'vitest';
import { McpClients } from '../src/connectors/mcp-clients.js';
import { fakeMcpServer } from './fake-connectors.js';

it('keeps a connection opened while the last one was closing', async () => {
  let opened = 0;
  const server = await fakeMcpServer((_request, _response, body) => {
    if (body.includes('"initialize"')) opened += 1;
    return false;
  });
  const clients = new McpClients();
  const target = async () => ({ transport: 'http' as const, url: server.url, headers: {} });
  const call = () => clients.call('tracker', target, 'lookup', {}, new AbortController().signal);
  await call();
  await Promise.all([clients.close('tracker'), call()]);
  await call();
  expect(opened).toBe(2);
  await clients.closeAll();
  await server.close();
});
