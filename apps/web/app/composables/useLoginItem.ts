const handler = () => shellHandler<boolean | 'status'>('loginItem');

/** Whether tippi opens at login. Only the app can tell, so elsewhere `available` is false. */
export function useLoginItem() {
  const available = handler() !== undefined;
  const enabled = ref(false);

  async function ask(body: boolean | 'status') {
    const found = handler();
    if (!found) return;
    const reply = await found.postMessage(body);
    if (typeof reply !== 'boolean') throw new Error('The app sent an unexpected login state.');
    enabled.value = reply;
  }

  return { available, enabled, read: () => ask('status'), set: (on: boolean) => ask(on) };
}
