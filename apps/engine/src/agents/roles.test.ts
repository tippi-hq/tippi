import { join } from 'node:path';
import { RoleCategory } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { loadRoles, parseRole } from './roles.js';

const ROLES_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'roles');
const SVG = '<svg viewBox="0 0 64 64"></svg>';
const role =
  '---\nid: x1\nversion: 1.0.0\nname: X\nagentName: Xi\ncategory: work\nsummary: s\ngreeting: g\n---\nJob.';

describe('role files', () => {
  it('ships every role valid, grouped by category with the suggested hires first', async () => {
    const roles = await loadRoles(ROLES_DIR);
    expect(roles).toHaveLength(14);
    expect(roles.filter((role) => role.lead).map((role) => role.id)).toEqual([
      'chief-of-staff',
      'software-engineer',
    ]);
    expect(roles.map((role) => role.category)).toEqual(
      [...roles.map((role) => role.category)].sort(
        (a, b) => RoleCategory.options.indexOf(a) - RoleCategory.options.indexOf(b),
      ),
    );
    for (const role of roles) expect(role.jobDescription.length).toBeGreaterThan(100);
  });

  it('rejects a role without frontmatter or with a malformed version', () => {
    expect(() => parseRole('no frontmatter', SVG, 'x')).toThrow(/frontmatter/);
    expect(() => parseRole(role.replace('1.0.0', 'one'), SVG, 'x')).toThrow(/version/);
  });

  it('rejects an avatar that is not an SVG document', () => {
    expect(parseRole(role, SVG, 'x').avatar).toBe(SVG);
    expect(() => parseRole(role, '<html></html>', 'x')).toThrow(/SVG/);
  });
});
