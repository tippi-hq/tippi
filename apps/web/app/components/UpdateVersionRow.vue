<script setup lang="ts">
import type { PendingUpdate, UpdateStatus } from '@tippi/protocol';

/** The first row of Settings › General › Updates: what the updater is doing, and what to do next. */
const props = defineProps<{ status: UpdateStatus }>();
const { check, install } = useUpdates();

const current = computed(() => `Version ${props.status.version} · build ${props.status.build}`);

/** "today at 9:12", "yesterday at 9:10" or "on 3 Dec at 9:10". */
function when(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  return `on ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} at ${time}`;
}
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Why a forced update doesn't wait, in the row's words. */
function forcedLine({ build, forced }: PendingUpdate): string | undefined {
  if (forced?.kind === 'behind') {
    return `You are ${forced.builds} builds behind, so this one installs on its own at the next safe point, even with Ask first on.`;
  }
  if (forced?.kind === 'urgent') {
    return `Build ${build} ${forced.reason}, so it installs at the next safe point, even with Ask first on.`;
  }
  return undefined;
}

interface Row {
  label: string;
  description: string;
  /** Shown with a spinner in place of buttons. */
  working?: string;
  progress?: number | null;
  notes?: string;
  action?: { label: string; primary?: boolean; run: () => void };
}

const row = computed<Row>(() => {
  const { status } = props;
  const { state } = status;
  const checkAgain = { label: 'Check for updates', run: check };
  const tryAgain = { label: 'Try again', run: check };
  if (!status.enabled) {
    return { label: current.value, description: 'This build doesn’t update itself.' };
  }
  switch (state.kind) {
    case 'checking':
      return { label: current.value, description: 'Checking for updates', working: 'Checking' };
    case 'check-failed':
      return {
        label: current.value,
        description: status.checkedAt
          ? `Could not reach the update server. Last checked ${when(status.checkedAt)}.`
          : 'Could not reach the update server.',
        action: tryAgain,
      };
    case 'downloading':
      return {
        label: current.value,
        description: `Downloading build ${state.update.build} in the background. You can keep working.`,
        progress: state.progress,
      };
    case 'download-failed':
      return {
        label: current.value,
        description: `Build ${state.update.build} could not be downloaded.`,
        action: tryAgain,
      };
    case 'ready':
      return {
        label: `Build ${state.update.build} is ready`,
        description: state.update.restart
          ? 'This one updates the app itself, so tippi has to restart. Agents pick up where they stopped.'
          : `You are on build ${status.build}. Installing takes a few seconds and restarts nothing you can see.`,
        notes: state.update.notesUrl,
        action: { label: state.update.restart ? 'Restart to update' : 'Install now', primary: true, run: install },
      };
    case 'waiting': {
      const { busy, update } = state;
      const forced = forcedLine(update);
      const label =
        update.forced?.kind === 'urgent'
          ? 'Installing a security update'
          : update.forced
            ? `Updating to build ${update.build}`
            : `Build ${update.build} is ready`;
      const agents = busy === 1 ? '1 agent is mid-step' : `${busy} agents are mid-step`;
      return {
        label,
        description:
          forced ??
          (busy
            ? `${agents}. It installs as soon as they reach a safe point, and their tasks pick up where they stopped.`
            : 'It installs at the next safe point.'),
        working: 'Waiting for agents',
      };
    }
    case 'installing':
      return {
        label: `Installing build ${state.update.build}`,
        description: state.update.restart
          ? 'tippi restarts in a moment. Agents pick up where they stopped.'
          : 'A few seconds. Agents pause and then carry on.',
        working: 'Installing',
      };
    case 'rolled-back':
      return {
        label: current.value,
        description: `Build ${state.build} did not start, so tippi went back to build ${status.build}. Nothing was lost.`,
        action: tryAgain,
      };
    case 'idle':
      return {
        label: current.value,
        description: status.updated
          ? `Updated from build ${status.updated.from}.`
          : status.checkedAt
            ? `You are up to date. Checked ${when(status.checkedAt)}.`
            : 'You are up to date.',
        notes: status.notesUrl,
        action: checkAgain,
      };
  }
});
</script>

<template>
  <SettingsRow :label="row.label" :description="row.description" wrap>
    <span v-if="row.working" class="inline-flex items-center gap-1.5 text-[12px] whitespace-nowrap text-(--text)">
      <UIcon name="i-tabler-loader-2" class="size-3 animate-spin" aria-hidden="true" />
      {{ row.working }}
    </span>
    <template v-else-if="row.progress !== undefined">
      <span
        role="progressbar"
        :aria-valuenow="row.progress === null ? undefined : Math.round(row.progress * 100)"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-label="Download progress"
        class="block h-1 w-24 overflow-hidden rounded-xs bg-(--btn2)"
      >
        <span
          class="block h-full bg-(--primary)"
          :class="{ 'w-1/3 animate-pulse': row.progress === null }"
          :style="row.progress === null ? undefined : { width: `${Math.round(row.progress * 100)}%` }"
        />
      </span>
      <span v-if="row.progress !== null" class="text-[12.5px] text-(--text-2)">{{ Math.round(row.progress * 100) }}%</span>
    </template>
    <template v-else>
      <UButton
        v-if="row.notes"
        label="Release notes"
        trailing-icon="i-tabler-external-link"
        color="neutral"
        variant="ghost"
        size="xs"
        :to="row.notes"
        target="_blank"
      />
      <UButton
        v-if="row.action"
        :label="row.action.label"
        :color="row.action.primary ? 'primary' : 'neutral'"
        :variant="row.action.primary ? 'solid' : 'soft'"
        :size="row.action.primary ? 'xs' : 'sm'"
        @click="row.action.run"
      />
    </template>
  </SettingsRow>
</template>
