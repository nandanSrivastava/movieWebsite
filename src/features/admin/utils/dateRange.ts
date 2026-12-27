// Admin scheduling: every calendar date from start to end (inclusive).
export const MAX_SCHEDULE_DAYS = 62;

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Why these dates can't be scheduled, or null. Never quietly schedule something else. */
export const dateRangeProblem = (start: string, end: string): string | null => {
  if (!start) return 'Pick a start date.';
  if (!end) return 'Pick an end date.';
  if (end < start) return 'The end date is before the start date.';
  const days = dayNumber(end) - dayNumber(start) + 1;
  if (days > MAX_SCHEDULE_DAYS) return `That's ${days} days. Schedule at most ${MAX_SCHEDULE_DAYS} at a time.`;
  return null;
};

export const getDatesInRange = (start: string, end: string): string[] => {
  if (dateRangeProblem(start, end)) return [];
  // Pure calendar math in UTC. Parsing as local midnight and printing with
  // toISOString() shifted every date one day earlier for admins in India.
  const first = dayNumber(start);
  return Array.from({ length: dayNumber(end) - first + 1 }, (_, i) => new Date((first + i) * 86_400_000).toISOString().slice(0, 10));
};
