import type { Connector } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { appBrand, connectorBrand, logoUrl, sourceBrand } from '../app/composables/logos.js';

const server = (detail: string): Connector => ({
  id: '01JZ0000000000000000000000',
  key: 'mcp:01JZ0000000000000000000000',
  kind: 'mcp',
  name: 'Postgres local',
  status: 'active',
  detail,
  permissions: { tools: [], scopes: [] },
  createdAt: 0,
});

describe('logos', () => {
  it('asks logo.dev for a domain or a name, for the theme, with a 404 when it has none', () => {
    const url = new URL(logoUrl({ name: 'google calendar' }, 'dark'));
    expect(url.origin).toBe('https://img.logo.dev');
    expect(url.pathname).toBe('/name/google%20calendar');
    expect(url.searchParams.get('theme')).toBe('dark');
    expect(url.searchParams.get('fallback')).toBe('404');
    expect(new URL(logoUrl({ domain: 'openai.com' }, 'light')).pathname).toBe('/openai.com');
  });

  it("shows Google's apps as Google, and other apps by their slug", () => {
    expect(appBrand('gmail')).toEqual({ domain: 'google.com' });
    expect(appBrand('googlecalendar')).toEqual({ domain: 'google.com' });
    expect(appBrand('github')).toEqual({ name: 'github' });
  });

  it('shows an MCP server by the host it reaches, or by its name when it runs a command', () => {
    expect(connectorBrand(server('https://bindings.mcp.cloudflare.com/sse'))).toEqual({
      domain: 'bindings.mcp.cloudflare.com',
    });
    expect(connectorBrand(server('npx @modelcontextprotocol/server-postgres'))).toEqual({
      name: 'Postgres local',
    });
  });

  it('shows a ready-made connector by the logo the registry has for it', () => {
    const logo = 'https://cdn.tippi.dev/registry/logos/linear.1.svg';
    const brand = connectorBrand({ ...server('https://mcp.linear.app/mcp'), logo });
    expect(logoUrl(brand, 'dark')).toBe(logo);
  });

  it('shows a model source by its maker, and a self-hosted one by its own name', () => {
    expect(sourceBrand('codex', 'Codex')).toEqual({ domain: 'openai.com' });
    expect(sourceBrand('openai-compatible', 'My server')).toEqual({ name: 'My server' });
  });
});
