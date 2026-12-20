import { describe, expect, it, vi } from 'vitest';
import { findIcons, loadTablerIcons } from '../app/composables/tablerIcons.js';

describe('Tabler icons', () => {
  it('draws every icon by name, aliases too, and lists each icon once', async () => {
    const { bodies, names } = await loadTablerIcons();
    expect(bodies.get('rocket')).toContain('<path');
    expect(bodies.get('123')).toBe(bodies.get('number-123'));
    expect(names).toContain('rocket');
    expect(names).not.toContain('123');
    expect(new Set(names).size).toBe(names.length);
  });

  it('finds icons by every word of their name, the closest first', () => {
    const names = ['brand-rocket-league', 'rocket-off', 'folder', 'rocket', 'folder-open'];
    expect(findIcons(names, '')).toEqual(names);
    expect(findIcons(names, '  Rocket ')).toEqual(['rocket', 'rocket-off', 'brand-rocket-league']);
    expect(findIcons(names, 'open folder')).toEqual(['folder-open']);
    expect(findIcons(names, 'no such icon')).toEqual([]);
  });

  it('clears a failed load once a later use loads the icons', async () => {
    const real =
      await vi.importActual<typeof import('@iconify-json/tabler')>('@iconify-json/tabler');
    let fail = true;
    vi.resetModules();
    vi.doMock('@iconify-json/tabler', () => ({
      get icons() {
        if (fail) throw new Error('The icons file is missing');
        return real.icons;
      },
    }));
    const { useTablerIcons } = await import('../app/composables/tablerIcons.js');
    const first = useTablerIcons();
    await vi.waitFor(() => expect(first.failed.value).toBe(true));
    fail = false;
    const again = useTablerIcons();
    await vi.waitFor(() => expect(again.icons.value).toBeDefined());
    expect(again.failed.value).toBe(false);
    vi.doUnmock('@iconify-json/tabler');
  });
});
