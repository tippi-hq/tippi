import {
  BrowsersLine,
  DesktopNotice,
  KeychainRequestLine,
  PowerLine,
  RecentChatsLine,
  UpdateLine,
} from '@tippi/protocol';
import { z } from 'zod';

/** The first line an engine writes once it listens. */
const ReadyLine = z.object({
  event: z.literal('ready'),
  port: z.number().int(),
  url: z.url(),
});

/** Every line an engine writes on stdout for the app. */
export const EngineLine = z.union([
  ReadyLine,
  KeychainRequestLine,
  RecentChatsLine,
  BrowsersLine,
  PowerLine,
  UpdateLine,
  DesktopNotice,
]);
export type EngineLine = z.infer<typeof EngineLine>;
