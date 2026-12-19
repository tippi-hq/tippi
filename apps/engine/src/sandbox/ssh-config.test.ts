import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sshConfigFiles } from './ssh-config.js';

describe('the files an ssh config includes', () => {
  it('follows Include lines, relative ones from ~/.ssh, through patterns and nested includes', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-ssh-')));
    for (const folder of ['.ssh/config.d', '.orbstack/ssh', '.colima']) {
      mkdirSync(join(home, folder), { recursive: true });
    }
    writeFileSync(
      join(home, '.ssh', 'config'),
      'Host *\n  IdentityFile ~/.ssh/id_ed25519\nInclude ~/.orbstack/ssh/config\ninclude config.d/* ~/.missing\n',
    );
    writeFileSync(join(home, '.orbstack', 'ssh', 'config'), 'Host orb\n');
    writeFileSync(join(home, '.ssh', 'config.d', 'work'), 'Include ~/.colima/ssh_config\n');
    writeFileSync(join(home, '.colima', 'ssh_config'), 'Host colima\n');
    // A pattern can match a key; it must never become readable.
    writeFileSync(
      join(home, '.ssh', 'config.d', 'id_rsa'),
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n',
    );
    expect((await sshConfigFiles(home)).sort()).toEqual(
      [
        join(home, '.orbstack', 'ssh', 'config'),
        join(home, '.ssh', 'config.d', 'work'),
        join(home, '.colima', 'ssh_config'),
      ].sort(),
    );
  });

  it('finds nothing without an ssh config', async () => {
    expect(await sshConfigFiles(mkdtempSync(join(tmpdir(), 'tippi-ssh-')))).toEqual([]);
  });
});
