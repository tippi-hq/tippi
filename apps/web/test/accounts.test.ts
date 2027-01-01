import { describe, expect, it } from 'vitest';
import { canSignIn, needsKey } from '../app/composables/accounts.js';
import { mcpHeaders } from '../app/composables/mcpFields.js';

describe('an MCP server that stopped taking calls', () => {
  it('is signed in to again, unless it takes a key', () => {
    const signedIn = { kind: 'mcp', status: 'failed' } as const;
    expect([canSignIn(signedIn), needsKey(signedIn)]).toEqual([true, false]);
    const keyed = { ...signedIn, hasKey: true };
    expect([canSignIn(keyed), needsKey(keyed)]).toEqual([false, true]);
  });

  it('needs nothing while it works', () => {
    const keyed = { kind: 'mcp', status: 'active', hasKey: true } as const;
    expect([canSignIn(keyed), needsKey(keyed)]).toEqual([false, false]);
  });
});

describe('mcpHeaders', () => {
  it('puts the token beside the other headers', () => {
    expect(mcpHeaders({ token: ' abc ', headers: 'X-Team: a:b\n\n X-Mode : read' })).toEqual({
      Authorization: 'Bearer abc',
      'X-Team': 'a:b',
      'X-Mode': 'read',
    });
  });

  it('leaves out a token that wasn’t entered', () => {
    expect(mcpHeaders({ token: '', headers: 'Authorization: Basic abc' })).toEqual({
      Authorization: 'Basic abc',
    });
  });
});
