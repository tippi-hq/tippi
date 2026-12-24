import { describe, expect, it } from 'vitest';
import { type BuildFiles, newestBuild, readBuild } from './engine-build.js';

const build = (number: number, minShellBuild = 1) =>
  JSON.stringify({ build: number, version: `0.1.${number}`, minShellBuild });

function disk(files: Record<string, string>): BuildFiles {
  return {
    read: (path) => files[path],
    list: () => [
      ...new Set(Object.keys(files).map((path) => path.split('/engines/')[1]?.split('/')[0] ?? '')),
    ],
  };
}

function choose(files: Record<string, string>, failed: number[] = []): number {
  const all = disk({ '/app/build.json': build(5), ...files });
  const own = readBuild(all, '/app', false);
  if (!own) throw new Error('no engine in the app');
  return newestBuild(all, own, '/home', 5, new Set(failed)).build;
}

describe('the engine the app runs', () => {
  it('is the newest one that runs in this app', () => {
    expect(choose({})).toBe(5);
    expect(choose({ '/home/engines/7/build.json': build(7) })).toBe(7);
    expect(choose({ '/home/engines/4/build.json': build(4) })).toBe(5);
    expect(choose({ '/home/engines/9/build.json': build(9, 6) })).toBe(5);
  });

  it('is never one that failed to start, is half written or has an odd name', () => {
    const seven = { '/home/engines/7/build.json': build(7) };
    expect(choose({ ...seven, '/home/engines/7/failed': '' })).toBe(5);
    expect(choose(seven, [7])).toBe(5);
    expect(choose({ '/home/engines/7/build.json': '{"build":7' })).toBe(5);
    expect(choose({ '/home/engines/.partial/build.json': build(8) })).toBe(5);
  });
});
