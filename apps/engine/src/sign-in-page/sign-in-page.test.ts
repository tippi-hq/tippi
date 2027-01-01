import { describe, expect, it } from 'vitest';
import { SIGN_IN_PAGE_POLICY, signInPage } from './sign-in-page.js';

describe('signInPage', () => {
  it('says how the sign-in went', () => {
    expect(signInPage('done')).toContain('<h1>You’re signed in</h1>');
    expect(signInPage('failed')).toContain('<h1>The sign-in didn’t work</h1>');
  });

  it.each(['done', 'failed'] as const)('has all it shows in itself: %s', (result) => {
    const page = signInPage(result);
    const links = [...page.matchAll(/(?:href="|src="|url\()([^:]*:)/g)].map(([, scheme]) => scheme);
    expect(links).toEqual(['data:', 'data:']);
    expect(SIGN_IN_PAGE_POLICY).toContain("default-src 'none'");
  });

  it.each(['done', 'failed'] as const)('uses only letters its cut of Inter has: %s', (result) => {
    const words = signInPage(result).match(/<h1>.*<\/p>/s)?.[0];
    expect(words).toMatch(/^[\n -~’]+$/);
  });
});
