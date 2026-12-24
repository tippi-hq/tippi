import { fetchThrough, phoneLink, TippiApiError, TippiClient } from '@tippi/sdk';

const phone = phoneLink();
/** How the page reaches the engine from a phone app. Undefined on a computer. */
export const phoneLinkFetch = phone && fetchThrough(phone);
/** The same, with what was last answered for when the computer is off. */
const phoneFetch =
  phoneLinkFetch && keepingAnswers(phoneLinkFetch, savedAnswers, () => useEngineConnected().value);

let client: TippiClient | undefined;

/** The one engine client: every call goes through the SDK. */
export function useTippi(): TippiClient {
  client ??= new TippiClient({ fetch: phoneFetch });
  return client;
}

/** A message a person can act on, from any failed engine call. */
export function errorMessage(error: unknown): string {
  if (error instanceof TippiApiError) return error.message;
  return error instanceof Error ? error.message : 'Something went wrong';
}
