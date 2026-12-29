# The Windows sandbox

How tippi keeps agents' commands in their own project on Windows 10 (1809 or later) and 11. The Mac has Seatbelt and Linux has bubblewrap for this. Windows has nothing that works on every version we support, so this one is ours, made only of what Windows itself offers.

**Status: needs a security review by someone outside the project before the first Windows release.**

## What it promises

A command an agent runs, and everything it starts:

- can change files only in its project, the folders the project added, and its own temp folders
- can't read the rest of the home folder, tippi's data, or another project
- can't change git hooks or git config, or move the folders they are in
- can't see the screen, the clipboard or other apps' windows
- can't start anything that outlives it

It can read Windows and installed programs, and use the network, as on the Mac and Linux.

## How it works

**Accounts only for commands.** One admin approval makes 16 local accounts for the user. They aren't on the login screen. Their password is random, and only that user and administrators can read it. Without the accounts, commands stay off.

**One account per running command.** Windows lets an account do as it likes with its own processes, so two commands never use the same account at once. A 17th command waits for one to end.

**Two locks on every file.** An account runs one project's command now and another's later, so the account alone can't keep projects apart. Each path a command may use therefore also has a *key*: a made-up security ID, worked out from the path. tippi adds two entries to the path's permissions, one for the group the accounts are in and one for the key. A command's token holds the keys of its own paths only, and Windows checks both. (In Windows' terms the token is restricted, with the keys as its restricting SIDs.)

A folder keeps its entries afterwards. They do nothing for anyone else: only tippi gives commands a key, and only when the project may use that path now.

**No say over what it made.** Windows lets whoever made a file or process change who may use it. An entry for Owner Rights takes that away, so a command can't open what an earlier one made for another project.

**What must stay as it is** (git hooks, git config, `.tippi`) has an entry that denies changes to the key of the folder around it. Windows can't keep a file from being *made*, so tippi makes missing git files first, with content that changes nothing. A path that turned into a link is never opened.

**Its own desktop.** Each command runs in a window station that nobody sees, not on the user's desktop. `tippi-sandbox run` starts in the hidden station that Windows keeps for each login. Chrome, Edge and tippi's own window use that one too, so tippi only ever adds its accounts to who may use it. The command itself is in another, and can't open that one.

**Its own end.** Everything a command starts is in one Windows job. When the command ends, is stopped, or the engine is gone, Windows ends them all.

## The parts

`apps/windows/sandbox` builds `tippi-sandbox.exe`, which ships beside the engine's Node.

| Command | Runs as | Does |
| --- | --- | --- |
| `setup <user-sid>` | administrator | Makes the accounts and stores their password |
| `remove <user-sid>` | administrator | Takes them away |
| `run <settings-file> -- <command>` | the user | Sets permissions, starts `inside`, waits |
| `inside` | a sandbox account | Gives up every right but the keys, starts the command |

It takes two steps because Windows lets a program limit only its own account's rights.

## What programs in it need to be told

The engine sets these for every command, since the accounts have no settings of its own:

- where the user's home folder is (`USERPROFILE`, `APPDATA`, `CODEX_HOME`), and temp and cache folders of the project's own
- a file with the certificates this PC trusts, which programs can't ask Windows for in the sandbox
- that git may work in folders the account doesn't own, and should use OpenSSL

Claude Code and Codex start in it and reach their services. Their file sign-ins (`~/.claude/.credentials.json`, `~/.codex/auth.json`) can be renewed by their own runs only.

## Known limits

- **Some settings that aren't there yet can be made:** in a Codex or Antigravity run, a settings file or folder of its own that doesn't exist (`~/.codex/hooks.json`, `~/.gemini/settings.json`), and in any command, one of gcloud's. Existing ones are safe. Linux has the same limit.
- **The user's repositories get up to three small files** (`commondir`, `config.worktree`, `config` in `.git`), made as described above.
- **Shared places in Windows stay writable:** any account may make files in `C:\ProgramData` and `C:\Windows\Temp`, so commands can too.
- **Other drives:** Windows opens drives other than `C:` to every account for reading, so commands can read them, unless their owner limited them.
- **PowerShell only, no Git Bash:** Git Bash's processes share memory under a name only the person logged in may create. Opening that to commands would connect them to the user's own Git Bash windows. Git hooks written for `sh`, and `git` over SSH, don't work in commands for the same reason. `git` over HTTPS does.
- **Windows' own secure connections don't work** with a restricted token. `git`, Node, Python and Git's `curl` bring their own. `Invoke-WebRequest` and Windows' own `curl.exe` don't.
- **`dotnet` doesn't work:** it makes a named lock in a place only the person logged in may.
- **Logins in Windows' Credential Manager** belong to the user's account, so tools that keep theirs there are signed out in commands. Antigravity is one, so tippi signs in to it from inside the sandbox, where it uses a file instead (`~/.gemini/antigravity-cli/antigravity-oauth-token`), which only its own runs can reach.
- **Files moved in from elsewhere** on the same drive keep their old permissions, so commands may not be able to read them. Copied files are fine.
- **Repositories a command makes** belong to a sandbox account, so the user's own git asks before it trusts one (`safe.directory`).
- The first command in a big folder is slow: Windows writes the new permissions to every file in it, once.

## Looked at and not used

- **Microsoft's Execution Containers (MXC):** need Windows 11 24H2, so we would have needed a second sandbox anyway.
- **AppContainer:** few developer tools start in one.
- **One account per project:** each new project would ask for an administrator.
- **Firewall rules:** the network is open in commands on every system, so there is nothing for them to do.
