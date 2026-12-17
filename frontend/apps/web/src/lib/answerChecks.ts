/** A personal record of source checks on this device. No record IDs, answers or prompts. */
export type CheckOutcome = 'useful' | 'wrong-source' | 'missing-detail';

interface AnswerChecks {
  lastOutcome: CheckOutcome;
  firstUsefulAt: number | null;
  repeatWithinWeekAt: number | null;
}

const PREFIX = 'ci:answer-checks:';
const DAY = 86_400_000;

function calendarDay(time: number) {
  const date = new Date(time);

  // Count local calendar days, including 23- and 25-hour days across DST changes.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

function repeatedThisWeek(first: number, later: number) {
  const days = calendarDay(later) - calendarDay(first);

  return later > first && days >= 1 && days <= 7;
}

export function readAnswerChecks(userId: string): AnswerChecks | null {
  try {
    const checks = JSON.parse(window.localStorage.getItem(PREFIX + userId) ?? 'null') as AnswerChecks | null;
    if (!checks) {
      return null;
    }

    const { lastOutcome, firstUsefulAt, repeatWithinWeekAt } = checks;
    if (
      !['useful', 'wrong-source', 'missing-detail'].includes(lastOutcome) ||
      (firstUsefulAt !== null &&
        (!Number.isSafeInteger(firstUsefulAt) || !Number.isFinite(calendarDay(firstUsefulAt)))) ||
      (repeatWithinWeekAt !== null &&
        (firstUsefulAt === null ||
          !Number.isSafeInteger(repeatWithinWeekAt) ||
          !repeatedThisWeek(firstUsefulAt, repeatWithinWeekAt)))
    ) {
      return null;
    }

    return { lastOutcome, firstUsefulAt, repeatWithinWeekAt };
  } catch {
    return null;
  }
}

/** A second check on a later day, not a count of unique questions or automatic verification. */
export function recordAnswerCheck(
  userId: string,
  outcome: CheckOutcome,
  now = Date.now(),
): AnswerChecks | null {
  const previous = readAnswerChecks(userId);
  const useful = outcome === 'useful';
  const firstUsefulAt = previous?.firstUsefulAt ?? (useful ? now : null);
  const repeatWithinWeekAt =
    previous?.repeatWithinWeekAt ??
    (useful && firstUsefulAt !== null && repeatedThisWeek(firstUsefulAt, now) ? now : null);
  const checks = { lastOutcome: outcome, firstUsefulAt, repeatWithinWeekAt };

  try {
    window.localStorage.setItem(PREFIX + userId, JSON.stringify(checks));

    return checks;
  } catch {
    return null;
  }
}
