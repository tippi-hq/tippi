import type { NotificationPermission } from '@tippi/sdk';
import { describe, expect, it } from 'vitest';
import { askForPermission } from '../app/composables/useAppNotifications.js';

async function steps(before: NotificationPermission, answer: NotificationPermission) {
  const shown: string[] = [];
  let asked = false;
  await askForPermission(
    {
      permission: async () => before,
      requestPermission: async () => {
        asked = true;
        return answer;
      },
    },
    (state) => shown.push(state),
  );
  return { shown, asked };
}

describe('askForPermission', () => {
  it('explains the ask in the chat, then says notifications are on', async () => {
    expect(await steps('undetermined', 'granted')).toEqual({
      shown: ['asking', 'allowed'],
      asked: true,
    });
  });

  it('says notifications are off when the user doesn’t allow them', async () => {
    expect(await steps('undetermined', 'denied')).toEqual({
      shown: ['asking', 'denied'],
      asked: true,
    });
  });

  it('never asks again once the system has an answer', async () => {
    expect(await steps('denied', 'granted')).toEqual({ shown: [], asked: false });
    expect(await steps('granted', 'granted')).toEqual({ shown: [], asked: false });
  });
});
