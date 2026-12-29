<script setup lang="ts">
import type { AddMcpServer, Connector } from '@tippi/protocol';

const platform = platformWords();
/** Add any MCP server, by URL or by a command run on this Mac (CON-3). */
const emit = defineEmits<{ added: [Connector] }>();

const tippi = useTippi();
const toast = useToast();
const busy = ref(false);
const transports = [
  { label: 'By URL', value: 'http' },
  { label: 'By command', value: 'stdio' },
] as const;
const form = reactive({
  transport: 'http' as AddMcpServer['transport'],
  name: '',
  url: '',
  token: '',
  headers: '',
  command: '',
  args: '',
  env: '',
});

/** `Name: value` or `NAME=value`, one per line. */
function pairs(text: string, separator: ':' | '='): Record<string, string> {
  const entries = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf(separator);
      return at === -1 ? [line, ''] : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    });
  return Object.fromEntries(entries);
}

function input(): AddMcpServer {
  if (form.transport === 'http') {
    const headers = pairs(form.headers, ':');
    if (form.token) headers.Authorization = `Bearer ${form.token}`;
    return { transport: 'http', name: form.name, url: form.url, headers };
  }
  return {
    transport: 'stdio',
    name: form.name,
    command: form.command,
    args: form.args.split('\n').map((arg) => arg.trim()).filter(Boolean),
    env: pairs(form.env, '='),
  };
}

async function add() {
  busy.value = true;
  try {
    const connector = await tippi.connectors.addMcpServer(input());
    Object.assign(form, { name: '', url: '', token: '', headers: '', command: '', args: '', env: '' });
    emit('added', connector);
  } catch (error) {
    toast.add({ title: 'Could not add it', description: errorMessage(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <UForm :state="form" class="flex flex-col gap-3" @submit="add">
    <div class="grid gap-3 sm:grid-cols-2">
      <UFormField label="Name">
        <UInput v-model="form.name" placeholder="Tracker" class="w-full" />
      </UFormField>
      <UFormField label="How to reach it">
        <USelect v-model="form.transport" :items="[...transports]" class="w-full" />
      </UFormField>
    </div>
    <template v-if="form.transport === 'http'">
      <UFormField label="URL">
        <UInput v-model="form.url" placeholder="https://…/mcp" class="w-full" />
      </UFormField>
      <UFormField label="Bearer token" hint="Optional: without one, you sign in if the server asks">
        <UInput v-model="form.token" type="password" autocomplete="off" class="w-full" />
      </UFormField>
      <UFormField label="Other headers" hint="Optional, one “Name: value” per line">
        <UTextarea v-model="form.headers" :rows="2" class="w-full" />
      </UFormField>
    </template>
    <template v-else>
      <UAlert
        color="warning"
        variant="subtle"
        icon="i-tabler-alert-triangle"
        :description="`The command runs on ${thisComputer} as you, outside the sandbox, with your files and network. Only add servers you trust.`"
      />
      <UFormField label="Command">
        <UInput v-model="form.command" placeholder="npx" class="w-full" />
      </UFormField>
      <UFormField label="Arguments" hint="One per line">
        <UTextarea v-model="form.args" :rows="2" class="w-full" />
      </UFormField>
      <UFormField label="Environment" hint="Optional, one NAME=value per line">
        <UTextarea v-model="form.env" :rows="2" class="w-full" />
      </UFormField>
    </template>
    <p class="text-sm text-muted">
      Tokens, headers and environment values are stored encrypted, with the key in
      {{ onPhone ? 'your computer’s own store for passwords' : platform.secrets }}.
    </p>
    <div>
      <UButton type="submit" label="Connect and read its tools" :loading="busy" />
    </div>
  </UForm>
</template>
