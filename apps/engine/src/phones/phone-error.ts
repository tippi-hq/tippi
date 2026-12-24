/** Why something about phones couldn't be done. */
export class PhoneError extends Error {
  constructor(
    readonly code: 'not-found' | 'relay-unreachable',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PhoneError';
  }
}
