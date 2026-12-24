import { expect, it } from 'vitest';
import { desktopEntry } from './desktop-entry.js';

it('quotes the app’s path as the Desktop Entry specification asks', () => {
  const exec = (path: string) => /^Exec=(.*)$/m.exec(desktopEntry(path, '/icon.png', true))?.[1];
  expect(exec('/home/me/My Apps/tippi.AppImage')).toBe(
    '"/home/me/My Apps/tippi.AppImage" --background',
  );
  expect(exec('/a$b/100%/"c"')).toBe('"/a\\\\$b/100%%/\\\\"c\\\\"" --background');
});
