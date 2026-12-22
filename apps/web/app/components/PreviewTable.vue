<script setup lang="ts">
/** A spreadsheet or CSV file as tables, one per sheet. */
const props = defineProps<{ data: ArrayBuffer; name: string }>();
const emit = defineEmits<{ failed: [error: unknown] }>();
const sheets = ref<Sheet[]>([]);
const current = ref(0);
const sheet = computed(() => sheets.value[current.value]);
const workbook = computed(() => /\.xlsx?$/i.test(props.name));

onMounted(async () => {
  try {
    sheets.value = await readSheets(props.data, props.name);
  } catch (error) {
    emit('failed', error);
  }
});
</script>

<template>
  <div v-if="sheet" class="flex h-full flex-col">
    <div class="min-h-0 flex-1 overflow-auto">
      <table class="border-collapse text-[12px] text-(--text)">
        <tbody>
          <tr v-for="(row, index) in sheet.rows" :key="index" :class="index === 0 && 'bg-(--raised) font-medium text-(--strong)'">
            <th scope="row" class="border border-(--border) px-2 py-1 text-end font-normal text-(--ln) select-none">{{ index + 1 }}</th>
            <td v-for="(cell, column) in row" :key="column" class="max-w-80 truncate border border-(--border) px-2 py-1" :title="cell">{{ cell }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!sheet.rows.length" class="p-3.5 text-[12.5px] text-(--text-3)">This sheet is empty.</p>
      <p v-if="sheet.cut" class="p-3 text-[12px] text-(--text-3)">Only the first {{ MAX_ROWS }} rows and {{ MAX_COLUMNS }} columns are shown. Open the file for the rest.</p>
    </div>
    <div v-if="workbook" class="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-t border-(--border) px-2 text-[12px]">
      <button
        v-for="(each, index) in sheets"
        :key="each.name"
        type="button"
        :aria-pressed="index === current"
        class="h-6 shrink-0 rounded-md px-2"
        :class="index === current ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
        @click="current = index"
      >
        {{ each.name }}
      </button>
      <span class="ms-auto shrink-0 text-(--text-3)">Charts aren’t shown</span>
    </div>
  </div>
</template>
