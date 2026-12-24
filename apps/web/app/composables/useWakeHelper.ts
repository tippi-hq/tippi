/**
 * Whether tippi may wake the computer for a job. `unavailable` outside the app, and where the app
 * can't do it, as in Mac builds without the signed helper: jobs then run when the computer wakes.
 */
export type WakeHelperStatus = 'unavailable' | 'off' | 'needsApproval' | 'on';

const STATUSES: readonly string[] = ['unavailable', 'off', 'needsApproval', 'on'];
const isStatus = (value: unknown): value is WakeHelperStatus =>
  typeof value === 'string' && STATUSES.includes(value);

type WakeRequest = 'status' | 'register' | 'openSettings';

const handler = () => shellHandler<WakeRequest>('wakeHelper');

export function useWakeHelper() {
  const status = useState<WakeHelperStatus>('wake-helper', () => 'unavailable');

  async function ask(body: WakeRequest) {
    const found = handler();
    if (!found) return;
    const reply = await found.postMessage(body);
    if (!isStatus(reply)) throw new Error('The app sent an unexpected wake helper state.');
    status.value = reply;
  }

  return {
    status,
    read: () => ask('status'),
    allow: () => ask('register'),
    openSettings: () => ask('openSettings'),
  };
}
