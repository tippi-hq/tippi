import type { z } from 'zod';

/** Parse a JSON text column and validate it: database rows are a boundary too. */
export function parseJson<T extends z.ZodType>(
  schema: T,
  text: string,
  column: string,
): z.infer<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`Column ${column} holds invalid JSON`, { cause: error });
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`Column ${column} failed validation`, { cause: result.error });
  }
  return result.data;
}
