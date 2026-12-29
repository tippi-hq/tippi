import type { RegistryConnector } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { appOffers, firstOffers } from '../app/composables/appOffers.js';

const server = (id: string, category = 'crm'): RegistryConnector => ({
  id,
  name: id,
  description: `Work with ${id}`,
  category,
  logo: `https://cdn.tippi.dev/registry/logos/${id}.svg`,
});
const registry = {
  connectors: [server('attio'), server('linear', 'productivity'), server('notion', 'productivity')],
};
const toolkits = [
  { slug: 'gmail', name: 'Gmail', description: 'Email', categories: ['communication'] },
  { slug: 'linear', name: 'Linear', description: 'Issues', categories: ['productivity'] },
];
const all = { term: '', category: undefined, connectedKeys: new Set<string>() };
const keys = (filter: Partial<typeof all> & { category?: string }) =>
  appOffers(registry, toolkits, { ...all, ...filter }).map((offer) => offer.key);

describe('appOffers', () => {
  it('puts MCP servers first, well-known ones ahead, and shows an app both ways', () => {
    expect(keys({})).toEqual(['mcp:notion', 'mcp:linear', 'mcp:attio', 'gmail', 'linear']);
  });

  it('leaves out what is connected, but not the other way to the same app', () => {
    expect(keys({ connectedKeys: new Set(['mcp:linear', 'gmail']) })).toEqual([
      'mcp:notion',
      'mcp:attio',
      'linear',
    ]);
  });

  it('finds servers by name or description, and leaves Composio’s own search alone', () => {
    expect(keys({ term: 'with att' })).toEqual(['mcp:attio', 'gmail', 'linear']);
  });

  it('keeps to one category, whichever way an app connects', () => {
    expect(keys({ category: 'productivity' })).toEqual(['mcp:notion', 'mcp:linear', 'linear']);
  });

  it('shows some of each kind at first', () => {
    const many = { connectors: Array.from({ length: 20 }, (_, n) => server(`server-${n}`)) };
    const first = firstOffers(appOffers(many, toolkits, all));
    expect(first.filter((offer) => offer.via === 'MCP')).toHaveLength(6);
    expect(first.filter((offer) => offer.via === 'Composio')).toHaveLength(2);
  });
});
