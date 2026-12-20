/** A project change that can't be made: an unknown project, a clash, or a bad value. */
export class ProjectError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict' | 'invalid',
  ) {
    super(message);
    this.name = 'ProjectError';
  }
}
