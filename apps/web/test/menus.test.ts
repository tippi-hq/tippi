import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import dropdownMenu from '../.nuxt/ui/dropdown-menu.js';
import select from '../.nuxt/ui/select.js';
import selectMenu from '../.nuxt/ui/select-menu.js';

vi.stubGlobal('defineAppConfig', (config: unknown) => config);
const { default: appConfig } = await import('../app/app.config.js');
// Nuxt UI's own copy, so classes are merged as its components merge them.
const { tv } = createRequire(import.meta.resolve('@nuxt/ui'))('tailwind-variants');

const { ui } = appConfig;
const menus = [
  ['dropdown menu', dropdownMenu, ui.dropdownMenu, undefined],
  ['small select', select, ui.select, 'sm'],
  ['medium select', select, ui.select, 'md'],
  ['small searchable select', selectMenu, ui.selectMenu, 'sm'],
  ['medium searchable select', selectMenu, ui.selectMenu, 'md'],
] as const;

it.each(menus)('sizes the rows of a %s like a right-click menu', (_, theme, config, size) => {
  const slots = tv({ extend: tv(theme), ...config })({ size });
  const item = slots.item().split(' ');
  expect(item).toEqual(
    expect.arrayContaining(['min-h-7', 'px-2', 'py-1', 'gap-2', 'text-[12.5px]']),
  );
  for (const oversized of ['gap-1.5', 'text-xs', 'text-sm']) {
    expect(item).not.toContain(oversized);
  }
  for (const icon of [slots.itemLeadingIcon(), slots.itemTrailingIcon()]) {
    expect(icon.split(' ').filter((each: string) => each.startsWith('size-'))).toEqual([
      'size-3.5',
    ]);
  }
});

it('sizes a dropdown menu’s heading like its rows', () => {
  const label = tv({ extend: tv(dropdownMenu), ...ui.dropdownMenu })()
    .label()
    .split(' ');
  expect(label).toContain('text-[12.5px]');
  expect(label).not.toContain('text-sm');
});

it.each([false, true])(
  'keeps a destructive dropdown item red, highlighted or not (current page: %s)',
  (active) => {
    const slots = tv({ extend: tv(dropdownMenu), ...ui.dropdownMenu })({ color: 'error', active });
    const item = slots.item().split(' ');
    expect(item).toContain('text-error');
    expect(item).toContain('data-highlighted:not-data-disabled:text-(--danger)');
    expect(item).not.toContain('data-highlighted:not-data-disabled:text-(--text)');
    const icon = slots.itemLeadingIcon().split(' ');
    expect(icon).toContain(active ? 'text-error' : 'text-error/75');
    if (!active) expect(icon).toContain('group-data-highlighted:text-error');
  },
);
