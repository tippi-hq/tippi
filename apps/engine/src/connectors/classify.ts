/** Verbs that only read. A tool counts as read-only only with this or an explicit hint. */
const READ_VERBS = new Set([
  'check',
  'count',
  'describe',
  'download',
  'export',
  'fetch',
  'find',
  'get',
  'list',
  'lookup',
  'query',
  'read',
  'retrieve',
  'search',
  'show',
  'view',
]);

/** Words that mean a change somewhere. Any of them makes a tool external, whatever its hints. */
const WRITE_WORDS = new Set([
  'accept',
  'add',
  'approve',
  'archive',
  'assign',
  'cancel',
  'close',
  'create',
  'delete',
  'edit',
  'forward',
  'insert',
  'invite',
  'label',
  'mark',
  'merge',
  'modify',
  'move',
  'pay',
  'post',
  'publish',
  'put',
  'remove',
  'reply',
  'run',
  'send',
  'set',
  'share',
  'star',
  'start',
  'stop',
  'transfer',
  'trash',
  'trigger',
  'update',
  'upload',
  'write',
]);

const WRITE_HINTS = ['createHint', 'updateHint', 'destructiveHint'];

/** `GMAIL_SEND_EMAIL`, `send-email` or `sendEmail` → `['gmail', 'send', 'email']`. */
export function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export interface Classified {
  changes: boolean;
  actionType: string | null;
}

/**
 * Whether a tool changes anything outside, and its ladder action type if so, e.g. `gmail.send`.
 * Conservative: a tool is internal only with evidence it reads (a hint, or a read verb when
 * `trustVerbs`) and no sign it writes. Everything else goes through the release gate.
 */
export function classify(
  prefix: string,
  action: string,
  hints: { readOnly: boolean; writes: boolean },
  trustVerbs: boolean,
): Classified {
  const parts = words(action);
  // Writing a draft sends nothing, so it is trusted separately from the verb that makes it.
  const first = parts.includes('draft') ? 'draft' : (parts[0] ?? 'act');
  const readEvidence = hints.readOnly || (trustVerbs && READ_VERBS.has(first));
  const writeEvidence = hints.writes || parts.some((part) => WRITE_WORDS.has(part));
  const changes = writeEvidence || !readEvidence;
  return { changes, actionType: changes ? `${prefix}.${first}` : null };
}

/**
 * Roles grant authority per kind of action (`email.send`), not per app, so trust given for
 * email covers whichever email app is connected.
 */
const TOOLKIT_KIND: Readonly<Record<string, string>> = {
  gmail: 'email',
  outlook: 'email',
  googlecalendar: 'calendar',
  googledrive: 'doc',
  googledocs: 'doc',
  notion: 'doc',
  slack: 'message',
  discord: 'message',
};

/** Composio tags tools with MCP-style hints on a best-effort basis; names fill the gaps. */
export function classifyComposio(
  toolkit: string,
  slug: string,
  tags: readonly string[],
): Classified {
  const prefix = `${toolkit.toUpperCase()}_`;
  const action = slug.toUpperCase().startsWith(prefix) ? slug.slice(prefix.length) : slug;
  const hints = {
    readOnly: tags.includes('readOnlyHint'),
    writes: tags.some((tag) => WRITE_HINTS.includes(tag)),
  };
  return classify(TOOLKIT_KIND[toolkit.toLowerCase()] ?? toolkit, action, hints, true);
}

/** MCP tools are internal only when the server marks them `readOnlyHint`. */
export function classifyMcp(
  server: string,
  tool: string,
  annotations: { readOnlyHint?: boolean } | undefined,
): Classified {
  return classify(
    server,
    tool,
    { readOnly: annotations?.readOnlyHint === true, writes: false },
    false,
  );
}
