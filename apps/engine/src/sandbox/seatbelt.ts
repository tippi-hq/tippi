import type { SandboxPolicy } from './policy.js';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/**
 * What makes the user's own git run something, in a repository or a submodule (`.git/modules`):
 * its hooks, and `commondir`, which sends git to a config and hooks elsewhere.
 */
const GIT_RUNS = String.raw`/\.git/(modules/.+/)?(hooks(/|$)|commondir$)`;

/** State any CLI keeps beside what it names: its databases and lock files. */
const CLI_STATE_FILES = String.raw`\.(sqlite|db)(-shm|-wal|-journal)?$|\.lock$`;

/**
 * Shared areas a macOS process could otherwise read: other users, other volumes and the shared
 * temp folders, where other apps leave files.
 */
const SYSTEM_DENIED = [
  '/Users',
  '/Volumes',
  '/private/tmp',
  '/private/var/tmp',
  '/private/var/folders',
];

/**
 * Mach services every process here may reach: user lookups, logging, DNS, TLS trust, and the
 * security server, which checks certificates and serves the user's Keychain items.
 */
const SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.system.DirectoryService.libinfo_v1',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.bsd.dirhelper',
  'com.apple.logd',
  'com.apple.logd.events',
  'com.apple.diagnosticd',
  'com.apple.analyticsd',
  'com.apple.secinitd',
  'com.apple.espd',
  'com.apple.SecurityServer',
  'com.apple.trustd',
  'com.apple.trustd.agent',
  'com.apple.TrustEvaluationAgent',
  'com.apple.ocspd',
  'com.apple.networkd',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.SystemConfiguration.configd',
  'com.apple.cfprefsd.daemon',
  'com.apple.cfprefsd.agent',
  'com.apple.xpc.activity.unmanaged',
  'com.apple.PowerManagement.control',
  'com.apple.FSEvents',
];

/**
 * The Seatbelt profile for a policy. Closed by default: no other apps' services, so a command
 * can't script other apps (Apple Events), open apps or hand work to launchd outside the
 * sandbox. Later rules win, so each list narrows or widens the ones before it. Paths go in as
 * parameters, never spliced into the profile.
 */
export function seatbeltProfile(policy: SandboxPolicy): {
  profile: string;
  params: Record<string, string>;
} {
  const params: Record<string, string> = {};
  /** A filter for each path, its path passed as a parameter. */
  const filters = (list: readonly string[], filter: 'subpath' | 'literal' | 'socket') =>
    list.map((path) => {
      const key = `P${Object.keys(params).length}`;
      params[key] = path;
      return filter === 'socket'
        ? `(remote unix-socket (path-literal (param "${key}")))`
        : `(${filter} (param "${key}"))`;
    });
  /** One rule for the paths, or none when there are no paths. */
  const rule = (
    action: string,
    list: readonly string[],
    filter: 'subpath' | 'literal' | 'socket' = 'subpath',
  ): string[] => (list.length === 0 ? [] : [`(${action} ${filters(list, filter).join(' ')})`]);
  const services = SERVICES.map((name) => `(global-name "${name}")`).join(' ');
  const rules = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow sysctl-write (sysctl-name "kern.grade_cputype"))',
    '(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))',
    '(allow ipc-posix-sem)',
    '(allow ipc-posix-shm-read-data ipc-posix-shm-write-create ipc-posix-shm-write-data ipc-posix-shm-write-unlink)',
    '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs.") (ipc-posix-name "apple.shm.notification_center"))',
    // Only the settings every app shares: cfprefsd reads any app's on a process's behalf.
    '(allow user-preference-read (preference-domain "kCFPreferencesAnyApplication"))',
    '(allow pseudo-tty)',
    '(allow system-socket)',
    // The network, localhost included, but no Unix sockets, which reach local daemons (Docker,
    // launchd services) that act outside the sandbox. DNS lookups go through mDNSResponder's.
    '(allow network-bind network-inbound (local ip "*:*"))',
    '(allow network-outbound (remote ip "*:*"))',
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    ...rule('allow network-outbound', policy.sockets, 'socket'),
    `(allow mach-lookup ${services})`,
    '(allow file-read*)',
    ...rule('deny file-read*', [...SYSTEM_DENIED, ...policy.denied]),
    '(allow file-read-metadata)',
    ...rule('allow file-read*', policy.readable),
    ...rule('allow file-read*', policy.sockets, 'literal'),
    ...rule('allow file-read* file-write*', policy.writable),
    ...rule('deny file-write*', policy.readOnly),
    ...policy.stateOnly.flatMap(({ folders, state }) => {
      const inside = filters(folders, 'subpath').join(' ');
      const kept = [...filters(state, 'subpath'), `(regex #"${CLI_STATE_FILES}")`];
      return [
        `(deny file-write* (require-all (require-any ${inside}) (require-not (require-any ${kept.join(' ')}))))`,
      ];
    }),
    ...(policy.memoryFolders.length === 0
      ? []
      : [
          `(deny file-write* (require-all (require-any ${filters(policy.memoryFolders, 'subpath').join(' ')}) (regex #"/memory(/|$)")))`,
        ]),
    ...rule('deny file-write-unlink', policy.fixed, 'literal'),
    // No repository's hooks, wherever it is or however it got there: the user's own git runs
    // them outside the sandbox. New repositories get none (an empty GIT_TEMPLATE_DIR).
    `(deny file-write* (regex #"${GIT_RUNS}"))`,
    ...rule('deny file-read* file-write*', policy.hidden),
    ...rule('allow file-read*', policy.revealed, 'literal'),
    '(allow file-read* file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper"))',
    '(allow file-read* file-write-data file-ioctl (subpath "/dev/fd"))',
    // Only terminals a command opened itself: the user's other Terminal windows are ttys too.
    '(allow file-read* file-write-data file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
  ];
  return { profile: rules.join('\n'), params };
}

/** `argv`, run under the policy with `sandbox-exec`. */
export function seatbeltCommand(policy: SandboxPolicy, argv: readonly string[]): string[] {
  const { profile, params } = seatbeltProfile(policy);
  const defines = Object.entries(params).flatMap(([key, value]) => ['-D', `${key}=${value}`]);
  return [SANDBOX_EXEC, '-p', profile, ...defines, ...argv];
}
