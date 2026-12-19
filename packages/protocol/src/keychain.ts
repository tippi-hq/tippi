import { z } from 'zod';

/** Keychain accounts the engine may ask the Mac app for: its vaults' master keys. */
export const KeychainAccount = z.string().regex(/^vault-[A-Za-z0-9_-]+$/);

/**
 * A line the engine writes on stdout to read or store a master key in the Mac app's keychain.
 * The app's items trust only the app, so no other program reads them without the user's Allow.
 */
export const KeychainRequestLine = z.discriminatedUnion('op', [
  z.object({
    event: z.literal('keychain'),
    id: z.string(),
    op: z.literal('get'),
    account: KeychainAccount,
  }),
  z.object({
    event: z.literal('keychain'),
    id: z.string(),
    op: z.literal('set'),
    account: KeychainAccount,
    value: z.string().regex(/^[A-Za-z0-9_-]+$/),
  }),
]);
export type KeychainRequestLine = z.infer<typeof KeychainRequestLine>;

/** The app's answer on stdin: the value (null when there is none), or why it failed. */
export const KeychainAnswerLine = z.object({
  event: z.literal('keychain'),
  id: z.string(),
  value: z.string().nullable(),
  error: z.string().nullable(),
});
export type KeychainAnswerLine = z.infer<typeof KeychainAnswerLine>;
