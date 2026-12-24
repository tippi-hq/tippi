<template>
  <PhoneSettings v-if="onPhone" />
  <GeneralSettings v-else />
</template>
