/**
 * Sets up what needs an administrator: the sandbox agents' commands run in, and waking the
 * computer for jobs. The system asks for the password. Undefined where nothing needs setting up:
 * on a Mac, and in a browser.
 */
export function useSystemSetup(): (() => Promise<unknown>) | undefined {
  const shell = shellHandler<'run'>('systemSetup');
  return shell && (() => shell.postMessage('run'));
}
