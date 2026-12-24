<template>
  <div role="status" class="flex items-start gap-2.5 rounded-[10px] border border-(--border) bg-(--raised) px-3 py-2.5">
    <UIcon name="i-tabler-cloud-off" class="mt-0.5 size-4 shrink-0 text-(--icon)" />
    <div class="flex flex-col gap-0.5 text-[12.5px] leading-[18px] text-(--text-2)">
      <span class="text-[13px] font-semibold text-(--strong)">Your computer is offline</span>
      <span>You’re reading what was last synced. New messages send when it’s back.</span>
    </div>
  </div>
</template>
