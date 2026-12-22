/**
 * A model call failed in a way the next model in the agent’s chain may not (AGT-3): an outage,
 * a rejected key, a missing CLI sign-in. `taskError` is what the task sees if no model is left.
 * `refused` says the provider turned down a request with images or PDFs in it, as one does when
 * its model doesn't take them.
 */
export class ModelFailure extends Error {
  constructor(
    readonly taskError: Error,
    readonly refused = false,
  ) {
    super(taskError.message, { cause: taskError });
    this.name = 'ModelFailure';
  }
}
