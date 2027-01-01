const MINUTE = 60_000;

/** The time, kept current to the minute unless asked for more, for how long ago something was. */
export function useNow(every = MINUTE) {
  const now = ref(Date.now());
  const clock = setInterval(() => {
    now.value = Date.now();
  }, every);
  onScopeDispose(() => clearInterval(clock));
  return now;
}
