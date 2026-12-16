import type { RoleSummary } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { namesSummary, pickedHires } from '../app/composables/hires.js';

const role = (id: string, agentName: string): RoleSummary => ({
  id,
  version: '1.0.0',
  name: id,
  agentName,
  category: 'work',
  summary: '',
  avatar: '<svg></svg>',
  lead: false,
  jobDescription: '',
});
const roles = [role('chief-of-staff', 'Max'), role('software-engineer', 'Ada')];

describe('the first hires', () => {
  it('keeps the pick order and the names the user typed', () => {
    const hires = pickedHires(roles, ['software-engineer', 'chief-of-staff'], {
      'chief-of-staff': ' Morgan ',
    });
    expect(hires.map((hire) => [hire.role.id, hire.name])).toEqual([
      ['software-engineer', 'Ada'],
      ['chief-of-staff', 'Morgan'],
    ]);
  });

  it('falls back to the role’s name when the name is cleared', () => {
    expect(pickedHires(roles, ['chief-of-staff'], { 'chief-of-staff': '  ' })[0]?.name).toBe('Max');
  });

  it('skips picks for roles that no longer exist', () => {
    expect(pickedHires(roles, ['gone', 'chief-of-staff'], {})).toHaveLength(1);
  });

  it('sums up the names', () => {
    expect(namesSummary([])).toBe('');
    expect(namesSummary(['Max'])).toBe('Max');
    expect(namesSummary(['Max', 'Ada'])).toBe('Max and Ada');
    expect(namesSummary(['Max', 'Ada', 'Ivy', 'Rex'])).toBe('Max, Ada and 2 more');
  });
});
