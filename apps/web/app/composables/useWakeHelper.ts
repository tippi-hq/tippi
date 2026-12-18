/**
 * Whether tippi may wake the Mac for a job (WakeHelperBridge in the Swift shell). `unavailable`
 * outside the Mac app and in builds without the signed helper: jobs then run when the Mac wakes.
 */
export type WakeHelperStatus = 'unavailable' | 'off' | 'needsApproval' | 'on';

const STATUSES: readonly string[] = ['unavailable', 'off', 'needsApproval', 'on'];
const isStatus = (value: unknown): value is WakeHelperStatus =>
  typeof value === 'string' && STATUSES.includes(value);

interface WakeHelperHandler {
  postMessage(body: 'status' | 'register' | 'openSettings'): Promise<unknown>;
}

function handler(): WakeHelperHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { wakeHelper?: WakeHelperHandler } } };
  return page.webkit?.messageHandlers?.wakeHelper;
}

export function useWakeHelper() {
  const status = useState<WakeHelperStatus>('wake-helper', () => 'unavailable');

  async function ask(body: 'status' | 'register' | 'openSettings') {
    const found = handler();
    if (!found) return;
    const reply = await found.postMessage(body);
    if (!isStatus(reply)) throw new Error('The Mac app sent an unexpected wake helper state.');
    status.value = reply;
  }

  return {
    status,
    read: () => ask('status'),
    allow: () => ask('register'),
    openSettings: () => ask('openSettings'),
  };
}
