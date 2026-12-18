<script setup lang="ts">
/**
 * The one update banner at the top of the app: a ready update, a failed one, or what was installed
 * since the user last looked. No Mac notification goes with it.
 */
const { status, later, check, install, dismiss } = useUpdates();
/** A failed update's banner, closed for this session. */
const closedFailure = ref<number>();

interface Banner {
  icon: string;
  title: string;
  text?: string;
  notes?: string;
  action?: { label: string; primary?: boolean; run: () => void };
  /** Later on a ready update; the close button on the rest. */
  later?: () => void;
  close?: () => void;
}

const banner = computed<Banner | undefined>(() => {
  const current = status.value;
  if (!current?.enabled) return undefined;
  const { state, updated } = current;
  if (state.kind === 'rolled-back' && closedFailure.value !== state.build) {
    return {
      icon: 'i-tabler-alert-circle',
      title: `The update to build ${state.build} did not work.`,
      text: `tippi went back to build ${current.build}.`,
      action: { label: 'Try again', run: check },
      close: () => {
        closedFailure.value = state.build;
      },
    };
  }
  if (state.kind === 'ready' && later.value !== state.update.build) {
    const { update } = state;
    return {
      icon: 'i-tabler-circle-arrow-up',
      title: 'An update is ready.',
      text: update.restart ? 'tippi restarts to install it.' : `Build ${update.build} installs in a few seconds.`,
      notes: update.notesUrl,
      action: { label: update.restart ? 'Restart to update' : 'Install now', primary: true, run: install },
      later: () => {
        later.value = update.build;
      },
    };
  }
  if (!updated) return undefined;
  const base = { notes: updated.notesUrl, close: dismiss };
  if (updated.forced?.kind === 'urgent') {
    return {
      ...base,
      icon: 'i-tabler-shield-check',
      title: 'A security update was installed.',
      text: `Build ${updated.to} ${updated.forced.reason}, so it did not wait for you.`,
    };
  }
  if (updated.forced?.kind === 'behind') {
    return {
      ...base,
      icon: 'i-tabler-check',
      title: `tippi updated itself to build ${updated.to}.`,
      text: `It was ${updated.forced.builds} builds behind, which is too old for the tippi cloud and relay.`,
    };
  }
  const count = updated.to - updated.from;
  return {
    ...base,
    icon: 'i-tabler-check',
    title: `tippi was updated to build ${updated.to}.`,
    text: count > 1 ? `That covers ${count} updates since you last looked.` : undefined,
  };
});
</script>

<template>
  <div
    v-if="banner"
    role="status"
    class="flex min-h-9 items-center gap-2.5 rounded-lg border border-(--border) bg-(--raised) py-1 ps-3 pe-1.5 text-[12.5px] leading-[18px] text-(--text)"
  >
    <UIcon :name="banner.icon" class="size-3.5 shrink-0" aria-hidden="true" />
    <span class="min-w-0 flex-1">
      <span class="font-medium text-(--strong)">{{ banner.title }}</span>
      <template v-if="banner.text">{{ ` ${banner.text}` }}</template>
    </span>
    <span class="flex shrink-0 items-center gap-1">
      <UButton
        v-if="banner.notes"
        label="Release notes"
        trailing-icon="i-tabler-external-link"
        color="neutral"
        variant="ghost"
        size="xs"
        :to="banner.notes"
        target="_blank"
      />
      <UButton v-if="banner.later" label="Later" color="neutral" variant="ghost" size="xs" @click="banner.later" />
      <UButton
        v-if="banner.action"
        :label="banner.action.label"
        :color="banner.action.primary ? 'primary' : 'neutral'"
        :variant="banner.action.primary ? 'solid' : 'ghost'"
        size="xs"
        @click="banner.action.run"
      />
      <UButton
        v-if="banner.close"
        icon="i-tabler-x"
        color="neutral"
        variant="ghost"
        size="xs"
        square
        aria-label="Dismiss"
        @click="banner.close"
      />
    </span>
  </div>
</template>
