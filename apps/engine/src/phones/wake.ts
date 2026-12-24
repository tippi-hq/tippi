/** `gone`: no phone has this key any more. `failed`: trying again later may work. */
export type WakeResult = 'sent' | 'gone' | 'failed';
export type WakePhone = (key: string) => Promise<WakeResult>;

const LIMIT_MS = 15_000;

/**
 * Asks tippi's own relay to wake a phone (RLY-2), whichever relay links the two: only it holds the keys
 * from Apple and Google. It learns the key, and nothing of what there is to tell.
 */
export function wakeThrough(url: string): WakePhone {
  return async (key) => {
    const response = await fetch(new URL('/v1/push/wake', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(LIMIT_MS),
      redirect: 'error',
    });
    await response.body?.cancel();
    if (response.ok) return 'sent';
    return response.status === 404 ? 'gone' : 'failed';
  };
}
