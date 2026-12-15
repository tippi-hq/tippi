import { AttentionSettings, type InboxItem } from '@dotkin/protocol';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import type { InboxStore } from '../inbox/inbox-store.js';
import { log } from '../log.js';

const SETTINGS_KEY = 'attention';
const LAST_DIGEST_KEY = 'attention.lastDigest';

/** A finding is shown as current only if its data was checked this recently (PRO-7). */
export const FRESH_MS = 6 * 60 * 60 * 1000;

export class InvalidTimeZoneError extends Error {
  constructor(timeZone: string) {
    super(`Unknown time zone "${timeZone}"`);
    this.name = 'InvalidTimeZoneError';
  }
}

export function defaultAttention(): AttentionSettings {
  return {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    morningDigest: '08:00',
    eveningDigest: '18:00',
    quietHours: { start: '21:00', end: '07:00' },
  };
}

/** Minutes since local midnight, in the settings' time zone. */
function minuteOfDay(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((each) => each.type === type)?.value ?? 0);
  return part('hour') * 60 + part('minute');
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

export function inQuietHours(settings: AttentionSettings, at: number): boolean {
  if (!settings.quietHours) return false;
  const now = minuteOfDay(at, settings.timeZone);
  const start = minutes(settings.quietHours.start);
  const end = minutes(settings.quietHours.end);
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

/** The latest digest time at or before `at`, with which digest it was. */
export function lastDigestTime(
  settings: AttentionSettings,
  at: number,
): { at: number; which: 'morning' | 'evening' } {
  const previous = (time: string) =>
    CronExpressionParser.parse(`${Number(time.slice(3))} ${Number(time.slice(0, 2))} * * *`, {
      currentDate: at + 1,
      tz: settings.timeZone,
    })
      .prev()
      .getTime();
  const morning = previous(settings.morningDigest);
  const evening = previous(settings.eveningDigest);
  return morning >= evening ? { at: morning, which: 'morning' } : { at: evening, which: 'evening' };
}

/** When a finding's data was last checked: its oldest piece of evidence. */
export function checkedAt(item: InboxItem): number {
  const times = item.evidence.map((evidence) => evidence.readAt ?? item.createdAt);
  return times.length ? Math.min(...times) : item.createdAt;
}

/**
 * When the user hears from agents (PRO-4). Approvals and urgent items interrupt, outside quiet
 * hours; everything else waits for the morning or evening digest.
 */
export class Attention {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EngineEvents,
    private readonly inbox: InboxStore,
  ) {
    inbox.onAdded = (tenantId, item) => {
      this.#interrupt(tenantId, item).catch((error: unknown) =>
        log.error('attention.interrupt_failed', error, { itemId: item.id }),
      );
    };
  }

  async settings(tenantId: string): Promise<AttentionSettings> {
    const value = await this.#read(tenantId, SETTINGS_KEY);
    return value === undefined
      ? defaultAttention()
      : parseJson(AttentionSettings, value, 'settings.attention');
  }

  async setSettings(tenantId: string, settings: AttentionSettings): Promise<AttentionSettings> {
    if (
      !Intl.supportedValuesOf('timeZone').includes(settings.timeZone) &&
      settings.timeZone !== 'UTC'
    ) {
      throw new InvalidTimeZoneError(settings.timeZone);
    }
    await transaction(this.db, (tx) =>
      this.#write(tx, tenantId, SETTINGS_KEY, JSON.stringify(settings)),
    );
    return settings;
  }

  /**
   * Post a digest if a digest time has passed since the last one: fresh findings, and what was
   * done or would have been done. Stale findings wait for their agent to re-check them.
   */
  async digestIfDue(tenantId: string): Promise<InboxItem | undefined> {
    const settings = await this.settings(tenantId);
    const now = this.clock.now();
    const due = lastDigestTime(settings, now);
    const last = await this.#read(tenantId, LAST_DIGEST_KEY);
    const since = last === undefined ? undefined : z.coerce.number().parse(last);
    if (since !== undefined && since >= due.at) return undefined;
    // Findings new or re-checked since the last digest, and still fresh (PRO-7).
    const items =
      since === undefined
        ? []
        : (await this.inbox.list(tenantId, { status: 'pending' })).filter(
            (item) =>
              item.kind === 'finding' &&
              checkedAt(item) > since &&
              now - checkedAt(item) <= FRESH_MS,
          );
    const reports =
      since === undefined
        ? []
        : (await this.inbox.since(tenantId, since)).filter(
            (item) => item.kind === 'done' || item.kind === 'shadow',
          );
    return transaction(this.db, async (tx) => {
      // The first run only starts the clock: no digest of everything that came before.
      await this.#write(tx, tenantId, LAST_DIGEST_KEY, String(now));
      if (items.length === 0 && reports.length === 0) return undefined;
      const line = (item: InboxItem) => `- ${item.title}`;
      const sections = [
        items.length ? `**Worth your attention**\n${items.map(line).join('\n')}` : '',
        reports.length ? `**Done, or would have been done**\n${reports.map(line).join('\n')}` : '',
      ].filter(Boolean);
      const title = `${due.which === 'morning' ? 'Morning' : 'End-of-day'} digest`;
      const digest = await this.inbox.add(tx, {
        tenantId,
        agentId: null,
        taskId: null,
        kind: 'digest',
        title,
        body: sections.join('\n\n'),
        why: `Your ${due.which} digest: everything that didn't need to interrupt you.`,
      });
      tx.afterCommit(() =>
        this.#notify(tenantId, title, `${items.length + reports.length} items`, digest.id),
      );
      return digest;
    });
  }

  async #interrupt(tenantId: string, item: InboxItem): Promise<void> {
    if (item.status !== 'pending' || !(item.kind === 'approval' || item.urgent)) return;
    if (inQuietHours(await this.settings(tenantId), this.clock.now())) return;
    this.#notify(
      tenantId,
      item.kind === 'approval' ? 'Needs your approval' : 'Urgent',
      item.title,
      item.id,
    );
  }

  #notify(tenantId: string, title: string, body: string, itemId: string | null): void {
    this.events.emit({ tenantId, event: { type: 'notification', title, body, itemId } });
  }

  async #read(tenantId: string, key: string): Promise<string | undefined> {
    const row = await this.db.kysely
      .selectFrom('settings')
      .select('value')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', key)
      .executeTakeFirst();
    return row?.value;
  }

  async #write(tx: Tx, tenantId: string, key: string, value: string): Promise<void> {
    const now = this.clock.now();
    await tx.db
      .insertInto('settings')
      .values({ tenant_id: tenantId, key, value, updated_at: now })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
      )
      .execute();
  }
}
