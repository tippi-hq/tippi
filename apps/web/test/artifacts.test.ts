import type { Artifact } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { fileType, filterArtifacts, isArtifactPath } from '../app/composables/artifacts';

const NOW = new Date(2026, 11, 22, 9).getTime();
const DAY = 24 * 60 * 60 * 1000;

function artifact(name: string, sessionId: string, createdAt: number): Artifact {
  const path = `sessions/${sessionId}/artifacts/${name}`;
  const version = { id: name, path, file: path, version: 1, size: 1, taskId: null, createdAt };
  return { path, name, mediaType: '', sessionId, chat: sessionId, versions: [version] };
}

describe('artifact lists', () => {
  const all = [
    artifact('Update.pdf', 'S1', NOW),
    artifact('metrics.xlsx', 'S1', NOW - 3 * DAY),
    artifact('old update.pdf', 'S2', NOW - 40 * DAY),
  ];
  const names = (filter: Partial<Parameters<typeof filterArtifacts>[1]>) =>
    filterArtifacts(all, { name: '', type: 'all', chat: 'all', date: 'any', ...filter }, NOW).map(
      (each) => each.name,
    );

  it('filters by name, type, chat and date', () => {
    expect(names({ name: ' UPDATE ' })).toEqual(['Update.pdf', 'old update.pdf']);
    expect(names({ type: 'XLSX' })).toEqual(['metrics.xlsx']);
    expect(names({ chat: 'S2' })).toEqual(['old update.pdf']);
    expect(names({ date: 'today' })).toEqual(['Update.pdf']);
    expect(names({ date: 'week' })).toEqual(['Update.pdf', 'metrics.xlsx']);
    expect(names({ name: 'update', date: 'month' })).toEqual(['Update.pdf']);
  });

  it('names a file’s type, and tells artifacts from other files of a chat', () => {
    expect([fileType('a.tar.gz'), fileType('Makefile'), fileType('.env')]).toEqual([
      'GZ',
      'FILE',
      'FILE',
    ]);
    expect(isArtifactPath('sessions/S1/artifacts/a.md')).toBe(true);
    expect(isArtifactPath('sessions/S1/uploads/a.md')).toBe(false);
    expect(isArtifactPath('artifacts/a.md')).toBe(false);
  });
});
