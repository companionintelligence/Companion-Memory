/**
 * Drag payload key for the schedule surface.
 *
 * It lives here rather than beside VerticalCalendar so the emitter (an event
 * chip) and the target (a day lane) name the same key without either importing
 * the other.
 *
 * Moving a placed event by dragging is a MOUSE gesture: it rides on native
 * HTML5 drag-and-drop, which does not fire on touch. A phone moves an event
 * from the chip's peek dialog instead (see `VerticalCalendar`'s `MoveEventForm`).
 * There is still no keyboard write path — chips are focusable so the week can
 * be READ without a pointer.
 */

import type { ScheduleEvent } from '@/api/useScheduleService';

/** A committed event being dragged. Payload: {@link EventDragPayload} as JSON. */
export const EVENT_DRAG_TYPE = 'application/x-ci-event';

export interface EventDragPayload {
  id: string;
  /** Milliseconds between the event's real start and where the user grabbed it. */
  grabOffsetMs: number;
}

/** Read an event drag payload back, tolerating anything that is not ours. */
export function parseEventDrag(raw: string): EventDragPayload | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<EventDragPayload>;

    if (typeof parsed.id !== 'string' || !Number.isFinite(parsed.grabOffsetMs)) {
      return null;
    }

    return { id: parsed.id, grabOffsetMs: parsed.grabOffsetMs as number };
  } catch {
    return null;
  }
}

/**
 * Whether a chip can be moved from the calendar at all.
 *
 * A move rewrites the one stored row behind the chip. An occurrence the server
 * expanded from a rule backs no row (`seriesMasterId`). And the row a repeating
 * series is stored as is the whole series: its first chip carried no
 * `seriesMasterId`, so it was the one chip of a series that could be dragged,
 * and moving it shifted every later occurrence with it while its note said
 * only this one had moved. Until one occurrence can move on its own, no chip of
 * a repeating event moves. The chip, its peek and the drop all ask this.
 */
export function canMoveEvent(event: Pick<ScheduleEvent, 'seriesMasterId' | 'isRecurring'>): boolean {
  return !event.seriesMasterId && !event.isRecurring;
}
