import { existsSync } from 'node:fs';
import { join } from 'node:path';

const WINDOWS = process.platform === 'win32';

/**
 * What agents write commands in. On Windows that is PowerShell, which every PC has: Git Bash can't
 * start in the sandbox (docs/windows-sandbox.md).
 */
export const SHELL_LANGUAGE = WINDOWS ? 'PowerShell' : 'bash';

/** `command`, as a program and its arguments. */
export function shellCommand(command: string): string[] {
  if (!WINDOWS) return ['/bin/bash', '-c', command];
  // Output in the code page of old would garble anything but English, and progress bars are noise.
  const setup =
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); $ProgressPreference = 'SilentlyContinue'";
  return [powershell(), '-NoProfile', '-NonInteractive', '-Command', `${setup}\n${command}`];
}

/** PowerShell 7 where it is installed for everyone, else the one in Windows. */
export function powershell(): string {
  const newer = join(
    process.env.ProgramFiles ?? 'C:\\Program Files',
    'PowerShell',
    '7',
    'pwsh.exe',
  );
  if (existsSync(newer)) return newer;
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  return join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
