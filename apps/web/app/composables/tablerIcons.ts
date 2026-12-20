import { shallowRef } from 'vue';

/** The Tabler set: each icon's SVG body by name, aliases included, and the names to pick from. */
export interface TablerIcons {
  bodies: ReadonlyMap<string, string>;
  names: readonly string[];
}

/** Every Tabler icon. Loaded on first use, as a file of its own: it is the UI's largest piece of data. */
export async function loadTablerIcons(): Promise<TablerIcons> {
  const { icons: set } = await import('@iconify-json/tabler');
  const bodies = new Map(Object.entries(set.icons).map(([name, icon]) => [name, icon.body]));
  const names = [...bodies.keys()];
  for (const [name, alias] of Object.entries(set.aliases ?? {})) {
    const body = bodies.get(alias.parent);
    if (body) bodies.set(name, body);
  }
  return { bodies, names };
}

/** The names with every word of `query` in them: an exact match first, then those starting with it. */
export function findIcons(names: readonly string[], query: string): string[] {
  const words = query
    .trim()
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean);
  const whole = words.join('-');
  const rank = (name: string) => (name === whole ? 0 : name.startsWith(whole) ? 1 : 2);
  return names
    .filter((name) => words.every((word) => name.includes(word)))
    .toSorted((a, b) => rank(a) - rank(b));
}

const icons = shallowRef<TablerIcons>();
const failed = shallowRef(false);
let started = false;

/** The Tabler set, shared app-wide. The first use starts the load; `failed` says it could not. */
export function useTablerIcons() {
  if (!started) {
    started = true;
    loadTablerIcons().then(
      (loaded) => {
        icons.value = loaded;
        failed.value = false;
      },
      () => {
        // A later use tries again; until then pickers say the icons could not load.
        failed.value = true;
        started = false;
      },
    );
  }
  return { icons, failed };
}
