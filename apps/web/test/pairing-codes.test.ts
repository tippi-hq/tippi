import type { PairingState, PhonesStatus, ShowCodes } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, type EffectScope, effectScope, nextTick, type Ref, ref } from 'vue';

// The composables use Nuxt auto-imports and the engine; stand in for them.
const states = new Map<string, Ref<unknown>>();
let engine: PhonesStatus;
let made: number;
let hidden: number;
/** Runs before the engine's answer to this arrives. The answer is as it was when asked. */
let before: { showCodes: () => Promise<void>; status: () => Promise<void> };
const page = new EventTarget();

function change(pairing: PairingState, showing = engine.showing) {
  engine = { ...engine, pairing, showing };
}
/** The engine's event reaches this window. */
function hear(pairing: PairingState, showing = engine.showing) {
  change(pairing, showing);
  const status = states.get('phones');
  if (status) status.value = engine;
}

vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('ref', ref);
vi.stubGlobal('computed', computed);
vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
vi.stubGlobal('useToast', () => ({ add: () => undefined }));
vi.stubGlobal('errorMessage', (error: Error) => error.message);
vi.stubGlobal('useTippi', () => ({
  phones: {
    status: async () => {
      const answer = engine;
      await before.status();
      return answer;
    },
    showCodes: async ({ typed }: ShowCodes) => {
      const showing = `showing ${++made}`;
      change('waiting', showing);
      await before.showCodes();
      return { scan: `tippi://pair?code=${made}`, typed: typed ? 'KQOMX-WITPB' : null, showing };
    },
    hideCodes: async () => {
      hidden += 1;
      hear('idle');
    },
  },
}));
// Outside a component nothing is mounted, so what it does then is done at once.
vi.mock('vue', async (original) => ({
  ...(await original<typeof import('vue')>()),
  onMounted: (run: () => void) => run(),
}));

const { usePhones } = await import('../app/composables/usePhones.js');
vi.stubGlobal('usePhones', usePhones);
const { usePairingCodes } = await import('../app/composables/usePairingCodes.js');

const settled = () => new Promise((resolve) => setTimeout(resolve));

describe('the pairing window', () => {
  let open: Ref<boolean>;
  let scope: EffectScope;
  let window: ReturnType<typeof usePairingCodes>;

  beforeEach(() => {
    states.clear();
    engine = {
      relayUrl: 'wss://relay.tippi.dev',
      connected: true,
      pairing: 'idle',
      showing: null,
      phones: [],
    };
    made = 0;
    hidden = 0;
    before = { showCodes: async () => undefined, status: async () => undefined };
    open = ref(false);
    scope = effectScope();
    const using = scope.run(() => usePairingCodes(open));
    if (!using) throw new Error('The scope has ended');
    window = using;
  });
  afterEach(() => scope.stop());

  async function set(isOpen: boolean) {
    open.value = isOpen;
    await nextTick();
    await settled();
  }

  it('shows codes while it is open, and ends them when it closes', async () => {
    await set(true);
    expect(window.codes.value?.typed).toBe('KQOMX-WITPB');
    expect(window.pairing.value).toBe('waiting');
    expect(window.trouble.value).toBeUndefined();
    await set(false);
    expect(window.codes.value).toBeUndefined();
    expect(hidden).toBe(1);
  });

  it('ignores codes that arrive after it closed', async () => {
    const answer = Promise.withResolvers<void>();
    before.showCodes = () => answer.promise;
    await set(true);
    await set(false);
    expect(hidden).toBe(1);
    answer.resolve();
    await settled();
    expect(window.codes.value).toBeUndefined();
  });

  it('ignores a failure that arrives after it was opened again', async () => {
    const answer = Promise.withResolvers<void>();
    before.showCodes = () => answer.promise;
    await set(true);
    await set(false);
    before.showCodes = async () => undefined;
    await set(true);
    answer.reject(new Error('tippi can’t reach the relay'));
    await settled();
    expect(window.trouble.value).toBeUndefined();
    expect(window.pairing.value).toBe('waiting');
  });

  it('says why no codes could be made', async () => {
    before.showCodes = async () => {
      throw new Error('tippi can’t reach the relay');
    };
    await set(true);
    expect(window.trouble.value).toBe('tippi can’t reach the relay');
  });

  it('offers a QR code alone once a pairing failed, and keeps to it', async () => {
    await set(true);
    expect(window.scanOnly.value).toBe(false);
    hear('expired');
    expect(window.scanOnly.value).toBe(false);
    hear('failed');
    expect(window.scanOnly.value).toBe(true);

    const asked = window.show(false);
    expect(window.hasTyped.value).toBe(false);
    await asked;
    expect(window.codes.value).toMatchObject({ scan: 'tippi://pair?code=2', typed: null });
    hear('failed');
    expect(window.trouble.value).not.toContain('guessed');
    hear('expired');
    expect(window.scanOnly.value).toBe(true);
  });

  it('shows both codes again when the user asks, or opens it again', async () => {
    await set(true);
    hear('failed');
    await window.show(true);
    expect(window.codes.value?.typed).toBe('KQOMX-WITPB');
    expect(window.scanOnly.value).toBe(false);
    await window.show(false);
    await set(false);
    await set(true);
    expect(window.codes.value?.typed).toBe('KQOMX-WITPB');
  });

  it('says so when another window’s codes replace its own, and leaves those alone', async () => {
    await set(true);
    hear('waiting', 'another');
    expect(window.trouble.value).toContain('ended');
    await set(false);
    expect(hidden).toBe(0);
  });

  it('believes an event over an older answer that arrives after it', async () => {
    before.status = async () => {
      hear('used');
      hear('failed');
    };
    await set(true);
    expect(window.pairing.value).toBe('failed');
  });

  it('closes, once, when the page goes away', async () => {
    await set(true);
    page.dispatchEvent(new Event('pagehide'));
    await settled();
    expect(open.value).toBe(false);
    expect(window.codes.value).toBeUndefined();
    expect(hidden).toBe(1);
  });

  it('ends its codes when the user leaves the settings page', async () => {
    await set(true);
    scope.stop();
    expect(hidden).toBe(1);
    page.dispatchEvent(new Event('pagehide'));
    expect(open.value).toBe(true);
  });
});
