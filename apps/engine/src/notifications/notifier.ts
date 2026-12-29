import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type DesktopNotice,
  NotificationSettings,
  NotificationType,
  type NotificationUrgency,
} from '@tippi/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import type { Approvals } from '../chat/approvals.js';
import type { ChatStore } from '../chat/chat-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { EngineEvent, EngineEvents } from '../events.js';
import { log } from '../log.js';
import { isFinal } from '../tasks/task-store.js';
import { type Draft, excerpt, stepsFor } from './notices.js';
import { summary, unreadUpdates } from './updates.js';

const SETTING = 'notifications';
const SavedSettings = NotificationSettings.extend({
  types: z.partialRecord(NotificationType, z.boolean()),
});

const URGENCY: Record<NotificationType, NotificationUrgency> = {
  approval: 'time-sensitive',
  error: 'time-sensitive',
  finished: 'normal',
  scheduled: 'normal',
};

const FALLBACK_BODY: Record<NotificationType, string> = {
  approval: 'Needs your approval.',
  error: 'Something went wrong.',
  finished: 'Finished.',
  scheduled: 'Scheduled run finished.',
};

export interface NotifierDeps {
  db: Db;
  clock: Clock;
  events: EngineEvents;
  agents: AgentStore;
  chat: ChatStore;
  approvals: Pick<Approvals, 'ofTask'>;
}

export type Types = NotificationSettings['types'];
export type Notify = Extract<DesktopNotice, { event: 'notify' }>;
/** A notice as someone gets it who wants only these types: it sums up no others. */
export type NoticeFor = (types: Types) => Promise<Notify>;

const NO_TYPES: Types = { approval: false, error: false, finished: false, scheduled: false };
const ALL_TYPES: Types = { approval: true, error: true, finished: true, scheduled: true };

/** Where notices go: the Mac app, or the user's phones. */
interface Channel {
  /** What anyone there wants to know about. */
  types(): Promise<Types>;
  deliver(notice: DesktopNotice, noticeFor?: NoticeFor): void | Promise<void>;
  /** Question notices posted since start, so a task published again does not ask twice. */
  readonly questions: Set<string>;
}

/** Turns engine events into notifications for the user's channels (APP-1a). */
export class Notifier {
  /** One event at a time, so a withdraw never overtakes the notify it cancels. */
  #pending: Promise<void> = Promise.resolve();

  constructor(private readonly deps: NotifierDeps) {}

  async settings(tenantId: string): Promise<NotificationSettings> {
    const row = await this.deps.db.kysely
      .selectFrom('settings')
      .select('value')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', SETTING)
      .executeTakeFirst();
    if (!row) return DEFAULT_NOTIFICATION_SETTINGS;
    // Types added since the user last saved take their default.
    const saved = parseJson(SavedSettings, row.value, 'settings.notifications');
    return { ...saved, types: { ...DEFAULT_NOTIFICATION_SETTINGS.types, ...saved.types } };
  }

  async setSettings(tenantId: string, settings: NotificationSettings): Promise<void> {
    const value = JSON.stringify(settings);
    const now = this.deps.clock.now();
    await this.deps.db.kysely
      .insertInto('settings')
      .values({ tenant_id: tenantId, key: SETTING, value, updated_at: now })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
      )
      .execute();
  }

  /** Deliver this tenant's notices to the Mac app until the returned function is called. */
  start(tenantId: string, deliver: (notice: DesktopNotice) => void): () => void {
    const wanted = async () => {
      const { desktop, types } = await this.settings(tenantId);
      return desktop ? types : NO_TYPES;
    };
    return this.#send(tenantId, { types: wanted, deliver, questions: new Set() });
  }

  /** Deliver all of them to what serves the phones, which have switches of their own. */
  startPhones(tenantId: string, deliver: Channel['deliver']): () => void {
    return this.#send(tenantId, { types: async () => ALL_TYPES, deliver, questions: new Set() });
  }

  #send(tenantId: string, channel: Channel): () => void {
    return this.deps.events.subscribe((event) => {
      if (event.tenantId !== tenantId) return;
      this.#pending = this.#pending
        .then(() => this.#handle(event, channel))
        .catch((error: unknown) => log.error('notifications.failed', error));
    });
  }

  /** Resolves once every event received so far is handled. */
  settled(): Promise<void> {
    return this.#pending;
  }

  async #handle({ tenantId, event }: EngineEvent, channel: Channel): Promise<void> {
    for (const step of stepsFor(event)) {
      if (step.kind === 'withdraw') {
        // Always sent: a question posted before a restart is not in the set, and withdrawing
        // what was never posted does nothing.
        channel.questions.delete(step.id);
        await channel.deliver({ event: 'withdraw', id: step.id });
        continue;
      }
      // A waiting task is published again on pause and retry: its question is already out.
      if (channel.questions.has(step.draft.id)) continue;
      const types = await channel.types();
      if (!types[step.draft.type]) continue;
      const noticeFor: NoticeFor = (wanted) => this.#notice(tenantId, step.draft, wanted);
      await channel.deliver(await noticeFor(types), noticeFor);
      if (step.draft.id.startsWith('question:')) channel.questions.add(step.draft.id);
    }
    // A task that ends while asking for approval leaves the approval pending: nothing to approve.
    if (event.type === 'task' && isFinal(event.task)) {
      for (const approval of await this.deps.approvals.ofTask(tenantId, event.task.id)) {
        if (approval.status === 'pending') {
          await channel.deliver({ event: 'withdraw', id: `approval:${approval.id}` });
        }
      }
    }
  }

  async #notice(tenantId: string, draft: Draft, types: Types): Promise<Notify> {
    const { db, agents, chat } = this.deps;
    const [{ sound }, unread, agent, session, reply] = await Promise.all([
      this.settings(tenantId),
      draft.updateOf ? unreadUpdates(db, tenantId, draft.sessionId) : [],
      agents.get(tenantId, draft.agentId),
      chat.getSession(tenantId, draft.sessionId),
      draft.body === undefined && draft.focusId
        ? chat.getMessage(tenantId, draft.focusId)
        : undefined,
    ]);
    const title = [agent?.name ?? 'tippi', session?.title].filter(Boolean).join(' · ');
    const text = draft.body ?? reply?.content ?? '';
    const fallback = FALLBACK_BODY[draft.type];
    const updates = unread.filter((update) => types[update.type]);
    const several = updates.length > 1;
    // Only the first unread update alerts. Read from the database, that holds after a restart.
    const quiet = several && updates[0]?.taskId !== draft.updateOf;
    return {
      event: 'notify',
      id: draft.id,
      type: draft.type,
      urgency: URGENCY[draft.type],
      sessionId: draft.sessionId,
      focusId: (several ? updates.at(-1)?.messageId : draft.focusId) ?? null,
      // A chat title may end in half an emoji, which the Mac app cannot decode.
      title: title.toWellFormed(),
      body: several ? summary(updates, fallback, this.deps.clock.now()) : excerpt(text) || fallback,
      sound: sound && !quiet,
      quiet,
    };
  }
}
