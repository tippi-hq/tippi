import { DotkinApiError, DotkinClient } from '@dotkin/sdk';

let client: DotkinClient | undefined;

/** The one engine client: every call goes through the SDK. */
export function useDotkin(): DotkinClient {
  client ??= new DotkinClient();
  return client;
}

/** A message a person can act on, from any failed engine call. */
export function errorMessage(error: unknown): string {
  if (error instanceof DotkinApiError) return error.message;
  return error instanceof Error ? error.message : 'Something went wrong';
}
