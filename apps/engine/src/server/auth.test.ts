import { describe, expect, it } from 'vitest';
import { decide, type RequestFacts } from './auth.js';

const token = 'x'.repeat(43);
const facts = (overrides: Partial<RequestFacts>): RequestFacts => ({
  method: 'GET',
  path: '/v1/tasks',
  host: '127.0.0.1:4100',
  origin: undefined,
  authorization: undefined,
  cookie: undefined,
  queryToken: undefined,
  ...overrides,
});

describe('local engine access rules', () => {
  it('requires the token for API calls, by header or cookie', () => {
    expect(decide(facts({}), token, 4100)).toMatchObject({ kind: 'deny', status: 401 });
    expect(decide(facts({ authorization: `Bearer ${token}` }), token, 4100)).toEqual({
      kind: 'allow',
    });
    expect(decide(facts({ cookie: `a=b; dotkin_session=${token}` }), token, 4100)).toEqual({
      kind: 'allow',
    });
    expect(decide(facts({ authorization: 'Bearer wrong' }), token, 4100)).toMatchObject({
      kind: 'deny',
    });
  });

  it('rejects foreign hosts and origins even with the token', () => {
    const auth = { authorization: `Bearer ${token}` };
    expect(decide(facts({ ...auth, host: 'evil.test:4100' }), token, 4100)).toMatchObject({
      reason: 'host',
    });
    expect(decide(facts({ ...auth, origin: 'https://evil.test' }), token, 4100)).toMatchObject({
      reason: 'origin',
    });
    expect(decide(facts({ ...auth, origin: 'http://localhost:4100' }), token, 4100)).toEqual({
      kind: 'allow',
    });
  });

  it('serves the UI shell without the token and bootstraps a session from a link', () => {
    expect(decide(facts({ path: '/assets/app.js' }), token, 4100)).toEqual({ kind: 'allow' });
    expect(decide(facts({ path: '/', queryToken: token }), token, 4100)).toEqual({
      kind: 'bootstrap',
    });
    expect(decide(facts({ path: '/', queryToken: 'nope' }), token, 4100)).toMatchObject({
      kind: 'deny',
    });
  });
});
