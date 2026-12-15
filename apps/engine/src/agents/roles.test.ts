import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRoles, parseRole } from './roles.js';

const ROLES_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'roles');

describe('role files', () => {
  it('ships the four lead roles, valid and listed first', async () => {
    const roles = await loadRoles(ROLES_DIR);
    expect(
      roles
        .filter((role) => role.lead)
        .map((role) => role.id)
        .sort(),
    ).toEqual(['coding-agent', 'finance-watcher', 'inbox-intern', 'writer']);
    for (const role of roles) expect(role.jobDescription.length).toBeGreaterThan(100);
  });

  it('rejects a role without frontmatter or with an unknown ladder level', () => {
    expect(() => parseRole('no frontmatter', 'x')).toThrow(/frontmatter/);
    const bad =
      '---\nid: x1\nversion: 1.0.0\nname: X\nsummary: s\ngreeting: g\nauthority:\n  email.send: yolo\n---\nJob.';
    expect(() => parseRole(bad, 'x')).toThrow(/authority/);
  });
});
