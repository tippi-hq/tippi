import { describe, expect, it } from 'vitest';
import { upcomingRuns } from './scheduler.js';

describe('upcomingRuns', () => {
  it('keeps the local time when the clocks go forward', () => {
    // London moves to summer time on 29 March 2026: 09:00 local is 09:00 UTC, then 08:00 UTC.
    expect(upcomingRuns('0 9 * * *', 'Europe/London', Date.UTC(2026, 2, 27, 12), 3)).toEqual([
      Date.UTC(2026, 2, 28, 9),
      Date.UTC(2026, 2, 29, 8),
      Date.UTC(2026, 2, 30, 8),
    ]);
  });

  it('keeps the local time when the clocks go back', () => {
    // New York leaves daylight time on 1 November 2026: 09:00 local is 13:00 UTC, then 14:00 UTC.
    expect(upcomingRuns('0 9 * * *', 'America/New_York', Date.UTC(2026, 9, 31, 12), 2)).toEqual([
      Date.UTC(2026, 9, 31, 13),
      Date.UTC(2026, 10, 1, 14),
    ]);
  });

  it('counts days in the schedule’s own time zone', () => {
    // Midnight on the 1st in Tokyo is 15:00 UTC the day before.
    expect(upcomingRuns('0 0 1 * *', 'Asia/Tokyo', Date.UTC(2026, 0, 15), 1)).toEqual([
      Date.UTC(2026, 0, 31, 15),
    ]);
  });
});
