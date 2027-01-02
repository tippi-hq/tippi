export class ChatError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict' | 'changing-hands',
  ) {
    super(message);
    this.name = 'ChatError';
  }
}
