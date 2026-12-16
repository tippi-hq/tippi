import { z } from 'zod';

/** The engine API version. Breaking changes need a new version. */
export const API_VERSION = 'v1';

export const Health = z.object({
  ok: z.literal(true),
  version: z.string(),
  apiVersion: z.literal(API_VERSION),
});
export type Health = z.infer<typeof Health>;
