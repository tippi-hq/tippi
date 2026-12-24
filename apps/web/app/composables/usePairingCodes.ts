import type { PairingCodes } from '@tippi/protocol';
import { onMounted, onScopeDispose, type Ref, watch } from 'vue';
import { pairingTrouble } from './usePhones';

/**
 * The codes in the pairing window (RLY-5). They work only while it is open, and new ones are made
 * only when the user asks: a dishonest relay could otherwise end the connection again and again to
 * guess at one after another.
 */
export function usePairingCodes(open: Ref<boolean>) {
  const phones = usePhones();
  const codes = ref<PairingCodes>();
  const failure = ref<string>();
  /** Another window may have made new codes since, which ended these. */
  const isCurrent = computed(() => codes.value?.showing === phones.status.value?.showing);
  const pairing = computed(() => (isCurrent.value && phones.status.value?.pairing) || 'idle');
  /** Whether the codes asked for last had one to type. */
  const hasTyped = ref(true);
  const trouble = computed(
    () => failure.value ?? (codes.value && pairingTrouble(pairing.value, hasTyped.value)),
  );
  /**
   * Whether to offer a QR code alone. Using a typed code ends both, so someone who keeps guessing
   * could stop every pairing. They can't guess a QR code.
   */
  const scanOnly = computed(() => !hasTyped.value || pairing.value === 'failed');

  /** Counts up whenever the window wants something else, so that a late answer changes nothing. */
  let wanted = 0;

  async function show(withTyped: boolean) {
    const mine = ++wanted;
    hasTyped.value = withTyped;
    codes.value = undefined;
    failure.value = undefined;
    try {
      const made = await phones.showCodes({ typed: withTyped });
      if (mine === wanted) codes.value = made;
    } catch (error) {
      if (mine === wanted) failure.value = errorMessage(error);
    }
  }

  async function hide() {
    wanted++;
    const isOver = codes.value && !isCurrent.value;
    codes.value = undefined;
    // The engine does this after any codes it is still making. Another window's codes stay.
    if (!isOver) await phones.hideCodes();
  }

  watch(open, (isOpen) => (isOpen ? show(true) : hide()));
  // Closed, not only ended: the browser may bring the page back later just as it was.
  const close = () => {
    open.value = false;
  };
  onMounted(() => addEventListener('pagehide', close));
  onScopeDispose(() => {
    removeEventListener('pagehide', close);
    if (open.value) void hide();
  });

  return { codes, pairing, trouble, hasTyped, scanOnly, show };
}
