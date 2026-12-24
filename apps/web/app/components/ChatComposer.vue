<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { PickFrom } from '@tippi/sdk';

/** The message box: attach files (CHAT-3), see or pick the agent, then send or stop (CHAT-2). */
const props = defineProps<{
  status: 'ready' | 'submitted' | 'streaming';
  disabled?: boolean;
  placeholder?: string;
  /** The draft that the box shows. */
  draft: string;
  /** Focus the box as soon as it can be typed in. */
  focusOnOpen?: boolean;
}>();
const emit = defineEmits<{ submit: []; stop: [] }>();
const prompt = defineModel<string>({ required: true });
const files = defineModel<File[]>('files', { required: true });
const { sendWith } = usePreferences();
const chatPrompt = useTemplateRef('chatPrompt');
const offline = useEngineOffline();
/** A phone sends only with the button, so while a reply is written it stops that or sends, as fits. */
const button = computed(() => {
  const canSend = !props.disabled && (offline.value || prompt.value.trim() || files.value.length);
  return onPhone && props.status === 'streaming' && canSend ? 'ready' : props.status;
});
const phone = usePhoneFiles();
/** Photos and videos are made smaller for a phone's connection, unless the user wants them as they are. */
const original = ref(false);
/** A video takes the phone a while to shrink. */
const attaching = ref(false);
const attach = (label: string, icon: string, from: PickFrom): DropdownMenuItem => ({
  label,
  icon,
  onSelect: async () => {
    // The user may open another chat before the files are there, and then this box is gone.
    const { draft } = props;
    attaching.value = true;
    const picked = await phone.pick(from, original.value);
    attaching.value = false;
    if (picked.length) await addToDraft(draft, '', picked);
  },
});
const ways = computed<DropdownMenuItem[][]>(() => [
  [
    attach('Photos', 'i-tabler-photo', 'photos'),
    attach('Camera', 'i-tabler-camera', 'camera'),
    attach('Files', 'i-tabler-folder', 'files'),
  ],
  [
    {
      label: 'Send original',
      type: 'checkbox',
      checked: original.value,
      onUpdateChecked: (checked: boolean) => (original.value = checked),
      onSelect: (event: Event) => event.preventDefault(),
    },
  ],
]);
// Autofocus only runs on mount, and the box mounts disabled until its agent is known. A draft
// brought back is focused too, with the cursor after it, ready to carry on typing.
watch(
  () => props.disabled,
  async (disabled) => {
    // On a phone that would bring up the keyboard over the chat.
    if (onPhone || disabled || !(props.focusOnOpen || prompt.value)) return;
    await nextTick();
    const box = chatPrompt.value?.textareaRef;
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
  },
  { immediate: true },
);
// The box is styled through class: ChatPrompt hands its ui object to the textarea inside it too.
</script>

<template>
  <UChatPrompt
    ref="chatPrompt"
    v-model="prompt"
    v-model:files="files"
    :name="CHAT_BOX_NAME"
    variant="naked"
    :rows="2"
    :submit-on-enter="!onPhone && sendWith === 'enter'"
    :attachment="{ removable: true }"
    :disabled="disabled"
    :placeholder="placeholder ?? 'Reply, or attach files'"
    class="tp-field gap-0 rounded-[10px] border border-(--border-input) bg-(--raised) p-0 shadow-(--shadow-sm) before:hidden"
    :ui="{
      files: 'mt-0 px-3 pt-2.5',
      body: 'gap-0',
      base: 'px-3 pt-2.5 pb-0.5 text-[13px] leading-5 text-(--text)',
      footer: 'gap-0.5 px-1.5 pt-1 pb-1.5',
    }"
    @submit="emit('submit')"
  >
    <template #footer="{ open }">
      <div class="flex min-w-0 items-center gap-0.5">
        <UDropdownMenu v-if="phone.canPick.value" :items="ways" :content="{ side: 'top', align: 'start' }">
          <UButton icon="i-tabler-paperclip" :loading="attaching" color="neutral" variant="ghost" square aria-label="Attach files" class="size-6.5" />
        </UDropdownMenu>
        <UButton v-else icon="i-tabler-paperclip" color="neutral" variant="ghost" square aria-label="Attach files" class="size-6.5" @click="open()" />
        <slot name="agent" />
      </div>
      <UChatPromptSubmit
        :status="button"
        color="primary"
        variant="solid"
        icon="i-tabler-arrow-up"
        streaming-icon="i-tabler-player-stop-filled"
        submitted-icon="i-tabler-player-stop-filled"
        streaming-color="primary"
        streaming-variant="solid"
        submitted-color="primary"
        submitted-variant="solid"
        square
        :disabled="(attaching || disabled) && button === 'ready'"
        class="size-6.5 rounded-md p-0 [--icon-stroke:2.25]"
        @stop="emit('stop')"
      />
    </template>
  </UChatPrompt>
</template>
