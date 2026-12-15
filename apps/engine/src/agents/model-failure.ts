/**
 * A model call failed in a way the next model in the agent’s chain may not (AGT-3): an outage,
 * a rejected key, a missing CLI sign-in. `taskError` is what the task sees if no model is left.
 */
export class ModelFailure extends Error {
  constructor(readonly taskError: Error) {
    super(taskError.message, { cause: taskError });
    this.name = 'ModelFailure';
  }
}
