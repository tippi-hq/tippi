<script setup lang="ts">
import type { PlaybookTrigger } from '@dotkin/protocol';
import { DotkinApiError } from '@dotkin/sdk';

/** Edits a playbook's triggers (PB-3), previewing when each schedule fires next. */
const triggers = defineModel<PlaybookTrigger[]>({ required: true });
const dotkin = useDotkin();

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];

function add(kind: PlaybookTrigger['kind']) {
  const trigger: PlaybookTrigger =
    kind === 'schedule'
      ? { kind, cron: '0 9 * * 1', timeZone: localZone }
      : { kind, connector: '', event: '' };
  triggers.value = [...triggers.value, trigger];
}

function remove(index: number) {
  triggers.value = triggers.value.filter((_, each) => each !== index);
}

type Preview = { runs: number[] } | { error: string };
const previews = ref<Record<number, Preview>>({});

async function preview() {
  const next: Record<number, Preview> = {};
  await Promise.all(
    triggers.value.map(async (trigger, index) => {
      if (trigger.kind !== 'schedule') return;
      try {
        next[index] = await dotkin.playbooks.preview(trigger.cron, trigger.timeZone);
      } catch (error) {
        const unreadable = error instanceof DotkinApiError && error.status === 400;
        next[index] = {
          error: unreadable
            ? 'Not a schedule I can read. Use five fields, e.g. 0 9 * * 1.'
            : errorMessage(error),
        };
      }
    }),
  );
  previews.value = next;
}

let timer: ReturnType<typeof setTimeout> | undefined;
watch(
  triggers,
  () => {
    clearTimeout(timer);
    timer = setTimeout(preview, 300);
  },
  { deep: true, immediate: true },
);

const at = (time: number, timeZone: string) =>
  new Date(time).toLocaleString(undefined, {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
</script>

<template>
  <div class="flex flex-col gap-3">
    <p v-if="triggers.length === 0" class="text-sm text-muted">
      No triggers: it runs only when you press Run now.
    </p>
    <UCard v-for="(trigger, index) in triggers" :key="index">
      <div class="flex items-start gap-3">
        <div v-if="trigger.kind === 'schedule'" class="flex flex-1 flex-col gap-3">
          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField label="Schedule (cron)" hint="minute hour day month weekday">
              <UInput v-model="trigger.cron" placeholder="0 9 * * 1" class="w-full font-mono" />
            </UFormField>
            <UFormField label="Time zone">
              <USelectMenu v-model="trigger.timeZone" :items="zones" class="w-full" />
            </UFormField>
          </div>
          <p v-if="previews[index] && 'error' in previews[index]" class="text-sm text-error">
            {{ previews[index].error }}
          </p>
          <p v-else-if="previews[index]" class="text-sm text-muted">
            Next:
            {{ previews[index].runs.map((time) => at(time, trigger.timeZone)).join(' · ') }}
          </p>
        </div>
        <div v-else class="grid flex-1 gap-3 sm:grid-cols-2">
          <UFormField label="Connector">
            <UInput v-model="trigger.connector" placeholder="gmail" class="w-full" />
          </UFormField>
          <UFormField label="Event">
            <UInput v-model="trigger.event" placeholder="email.received" class="w-full" />
          </UFormField>
          <p class="text-sm text-muted sm:col-span-2">
            Connector events start runs once the Dotkin relay is available. Until then, use a
            schedule or Run now.
          </p>
        </div>
        <UButton
          icon="i-lucide-trash-2"
          color="neutral"
          variant="ghost"
          aria-label="Remove this trigger"
          @click="remove(index)"
        />
      </div>
    </UCard>
    <div class="flex flex-wrap gap-2">
      <UButton
        label="Add a schedule"
        icon="i-lucide-calendar-clock"
        color="neutral"
        variant="outline"
        @click="add('schedule')"
      />
      <UButton
        label="Add a connector event"
        icon="i-lucide-plug"
        color="neutral"
        variant="outline"
        @click="add('event')"
      />
    </div>
  </div>
</template>
