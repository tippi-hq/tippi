import { monotonicFactory } from 'ulid';

/** New global ID (ULID). Monotonic so IDs created in the same millisecond still sort. */
export const newId: () => string = monotonicFactory();
