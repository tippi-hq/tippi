import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { headersFor, Registry, RegistryError } from './registry.js';

const linear = {
  id: 'linear',
  name: 'Linear',
  description: 'Issues and projects.',
  category: 'productivity-and-project-management',
  logo: 'https://cdn.tippi.dev/registry/logos/linear.1.svg',
  official: true,
  url: 'https://mcp.linear.app/mcp',
};
const search = {
  ...linear,
  id: 'search',
  name: 'Search',
  url: 'https://mcp.search.example/mcp',
  inputs: [{ id: 'apiKey', label: 'Search API key', secret: true }],
  headers: { Authorization: 'Bearer {inputs.apiKey}' },
};

function setUp() {
  const cdn = { connectors: [linear, search] as unknown[], isUp: true, requests: 0 };
  const clock = { time: 0, now: () => clock.time };
  const deps = {
    url: 'https://cdn.test/index.json',
    file: join(mkdtempSync(join(tmpdir(), 'tippi-registry-')), 'registry.json'),
    clock,
    fetch: async () => {
      cdn.requests += 1;
      if (!cdn.isUp) throw new TypeError('fetch failed');
      return Response.json({
        schemaVersion: 1,
        categories: [{ id: 'crm', name: 'CRM' }],
        connectors: cdn.connectors,
      });
    },
  };
  return { cdn, clock, deps, registry: new Registry(deps) };
}

const ids = async (registry: Registry) =>
  (await registry.list()).connectors.map((connector) => connector.id);

describe('Registry', () => {
  it('lists hosted servers, without what only the engine needs', async () => {
    const { registry } = setUp();
    const { categories, connectors } = await registry.list();
    expect(categories).toEqual([{ id: 'crm', name: 'CRM' }]);
    expect(connectors.map((connector) => connector.id)).toEqual(['linear', 'search']);
    expect(connectors[1]).not.toHaveProperty('url');
    expect(connectors[1]).not.toHaveProperty('headers');
    expect(await registry.entry('linear')).toMatchObject({ url: linear.url });
  });

  it('leaves out local servers, sign-ins it can’t do and entries it can’t read', async () => {
    const { cdn, registry } = setUp();
    const { url: _url, ...local } = linear;
    cdn.connectors = [
      { ...local, id: 'local', package: 'npm:local@1.0.0' },
      { ...linear, id: 'github' },
      { ...linear, id: 'plain-http', url: 'http://mcp.example.com' },
      { id: 'broken' },
      { ...search, id: 'odd-input', inputs: [{ id: 'api-key', label: 'Key', secret: true }] },
      linear,
    ];
    expect(await ids(registry)).toEqual(['linear']);
  });

  it('asks the CDN again only once the list is no longer fresh', async () => {
    const { cdn, clock, registry } = setUp();
    await Promise.all([registry.list(), registry.list()]);
    await registry.list();
    expect(cdn.requests).toBe(1);
    cdn.connectors = [linear];
    clock.time += 5 * 60_000;
    expect(await ids(registry)).toEqual(['linear']);
  });

  it('uses the last good list when the CDN can’t be reached, even after a restart', async () => {
    const { cdn, deps, registry } = setUp();
    cdn.isUp = false;
    await expect(registry.list()).rejects.toBeInstanceOf(RegistryError);
    cdn.isUp = true;
    await registry.list();
    cdn.isUp = false;
    expect(await ids(new Registry(deps))).toEqual(['linear', 'search']);
  });
});

describe('headersFor', () => {
  it('puts what the user entered into the headers, as it is', () => {
    expect(headersFor(search, { apiKey: "a$&b$'" })).toEqual({ Authorization: "Bearer a$&b$'" });
  });

  it('asks for what is missing', () => {
    expect(() => headersFor(search, {})).toThrow('Search API key is needed');
  });
});
