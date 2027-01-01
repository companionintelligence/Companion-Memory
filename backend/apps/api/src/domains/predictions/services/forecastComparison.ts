import { type ForecastHistoryDay, hasObservedClass } from './ForecastHistoryService';

interface TimedEvent {
  starts: Date;
  ends: Date;
  updated: Date;
}

export type Vote = 'useful' | 'interruption' | 'neither';

// Two consecutive weeks of first issues. Evaluate only the later week, with
// the same target and slots for every available comparator. This is a
// retrospective check against machine labels, never an owner usefulness score.
export function compareForecasts(
  days: ForecastHistoryDay[],
  calendar: TimedEvent[] | null,
  feedback: Record<string, Vote>,
  now = new Date(),
) {
  const dayMs = 86400000;
  const today = Math.floor(now.getTime() / dayMs) * dayMs;
  const cutoff = today - 7 * dayMs;
  const previous = new Map<number, string>();
  const issued = new Map<string, string>();
  let total = 0;
  let scored = 0;
  let model = 0;
  let routine = 0;
  let schedule = 0;
  let calendarEvents = 0;
  let revisedCalendar = false;
  for (const day of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const midnight = Date.parse(day.date + 'T00:00:00Z');
    if (!(midnight < today)) {
      continue;
    }

    for (const bucket of day.buckets) {
      if (!Number.isInteger(bucket.bucketIndex) || bucket.bucketIndex < 0 || bucket.bucketIndex >= 96) {
        continue;
      }

      const target = midnight + bucket.bucketIndex * 900000;
      const issuedAt = Date.parse(bucket.issuedAt);
      if (!(issuedAt < midnight && issuedAt >= midnight - dayMs)) {
        continue;
      }

      const actual = bucket.actualL0;
      if (hasObservedClass(actual)) {
        previous.set(target, actual);
      }

      if (midnight < cutoff) {
        continue;
      }

      total++;
      if (!bucket.forecastId || !hasObservedClass(bucket.issuedL0)) {
        continue;
      }

      issued.set(bucket.forecastId, day.date);
      const lastWeek = previous.get(target - 7 * dayMs);
      if (!hasObservedClass(actual) || !lastWeek || target - 7 * dayMs >= issuedAt) {
        continue;
      }

      const work = actual === 'WORK';
      model += Number((bucket.issuedL0 === 'WORK') === work);
      routine += Number((lastWeek === 'WORK') === work);
      if (calendar) {
        const overlapping = calendar.filter(
          (event) => event.starts.getTime() <= target && event.ends.getTime() > target,
        );
        const booked = overlapping.some((event) => event.updated.getTime() <= issuedAt);
        // An edited slot is not a known free slot. Omit this comparison if
        // there is no way to reconstruct the same set of slots at issue.
        if (!booked && overlapping.length) {
          revisedCalendar = true;
        }

        calendarEvents += Number(booked);
        schedule += Number(booked === work);
      }

      scored++;
    }
  }

  const receipts = [...issued].reverse().map(([id, date]) => ({ id, date, vote: feedback[id] ?? null }));

  return {
    total,
    scored,
    model,
    routine,
    // Silence in a disconnected calendar is not evidence of free time.
    calendar: calendarEvents > 0 && !revisedCalendar ? schedule : null,
    useful: receipts.filter((receipt) => receipt.vote === 'useful').length,
    interruptions: receipts.filter((receipt) => receipt.vote === 'interruption').length,
    rated: receipts.filter((receipt) => receipt.vote != null).length,
    latest: receipts[0] ?? null,
  };
}
