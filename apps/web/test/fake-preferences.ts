import {
  type AppPreferences,
  changePreferences,
  DEFAULT_APP_PREFERENCES,
  type UpdateAppPreferences,
} from '@tippi/protocol';
import { ref } from 'vue';

/** What `usePreferences` keeps, for the composables that remember where the user left off in it. */
export function fakePreferences() {
  const preferences = ref<AppPreferences>(DEFAULT_APP_PREFERENCES);
  const remember = (change: UpdateAppPreferences) => {
    preferences.value = changePreferences(preferences.value, change);
  };
  return { preferences, remember, flush: async () => {} };
}
