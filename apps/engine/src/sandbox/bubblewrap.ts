import type { SandboxPolicy } from './policy.js';

/** Sockets of system daemons that act outside the sandbox: Docker's gives root, in effect. */
const DAEMON_SOCKETS = [
  '/run/docker.sock',
  '/var/run/docker.sock',
  '/run/containerd',
  '/run/podman',
  '/run/dbus',
  '/var/run/dbus',
  '/run/snapd.socket',
];

/**
 * The bubblewrap command line for a policy on Linux. The whole system is mounted read-only, the
 * denied folders and shared temp folders are replaced by empty ones, and only the allowed paths
 * are mounted back into them. `kind` says what exists: missing paths can't be mounted, and a
 * symlink is never mounted, since bubblewrap would mount what it points to (each policy path's
 * real path is in the policy too). `userRuntime` (`/run/user/<uid>`) and the system daemons'
 * sockets are emptied too: they act outside the sandbox. It has its own process list, so it can't reach other processes through
 * /proc, and background processes end with the command.
 */
export function bubblewrapCommand(
  bwrap: string,
  policy: SandboxPolicy,
  argv: readonly string[],
  kind: (path: string) => 'dir' | 'file' | 'link' | 'other' | undefined,
  userRuntime: string | undefined,
): string[] {
  const existing = (paths: readonly string[]) =>
    paths.filter((path) => kind(path) !== undefined && kind(path) !== 'link');
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/var/tmp',
  ];
  const runtime = userRuntime ? existing([userRuntime]) : [];
  for (const path of [...existing(policy.denied), ...runtime]) args.push('--tmpfs', path);
  for (const path of existing(policy.readable)) args.push('--ro-bind', path, path);
  for (const path of existing(policy.sockets)) args.push('--bind', path, path);
  for (const path of existing(policy.writable)) args.push('--bind', path, path);
  for (const path of existing(policy.readOnly)) args.push('--ro-bind', path, path);
  for (const path of existing([...policy.hidden, ...DAEMON_SOCKETS])) {
    if (kind(path) === 'dir') args.push('--tmpfs', path);
    else args.push('--ro-bind', '/dev/null', path);
  }
  for (const path of existing(policy.revealed)) args.push('--ro-bind', path, path);
  return [bwrap, ...args, '--', ...argv];
}
