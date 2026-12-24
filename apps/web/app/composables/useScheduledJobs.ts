import type { Message, ScheduledJob, ServerEvent } from '@tippi/protocol';
import type { Calendar } from '~/composables/schedules';

/** A phone may have only so many requests open, and a chat can be full of jobs. */
const READS_AT_ONCE = 8;

/** Scheduled jobs seen so far, by id, kept live from engine events. */
export function useScheduledJobs() {
  const jobs = useState<Record<string, ScheduledJob>>('scheduled-jobs', () => ({}));
  const tippi = useTippi();

  function put(list: ScheduledJob[]) {
    for (const job of list) jobs.value[job.id] = job;
  }

  async function load(filter: Parameters<typeof tippi.scheduledJobs.list>[0]) {
    put(await tippi.scheduledJobs.list(filter));
  }

  /**
   * The jobs a chat's cards and runs are about, read one by one: lists leave deleted ones out.
   * `fresh` reads them all again, for a chat loaded after the event stream may have missed changes.
   */
  async function loadFor(messages: Message[], fresh = false) {
    const ids = new Set(
      messages.flatMap((message) =>
        message.parts.flatMap((part) => ('jobId' in part ? [part.jobId] : [])),
      ),
    );
    const wanted = fresh ? [...ids] : [...ids].filter((id) => !jobs.value[id]);
    for (let at = 0; at < wanted.length; at += READS_AT_ONCE) {
      const some = wanted.slice(at, at + READS_AT_ONCE);
      put(await Promise.all(some.map((id) => tippi.scheduledJobs.get(id))));
    }
  }

  /** A run's task changing state moves its job between running, waiting and done. */
  async function onEvent(event: ServerEvent) {
    if (event.type === 'scheduled-job') put([event.job]);
    else if (
      event.type === 'task' &&
      event.task.trigger.kind === 'schedule' &&
      event.task.trigger.ref
    ) {
      put([await tippi.scheduledJobs.get(event.task.trigger.ref)]);
    }
  }

  return { jobs, put, load, loadFor, onEvent };
}

/** Today in the Mac's locale and zone, for schedule wording. */
export const useCalendar = (): Calendar => ({ now: Date.now() });
