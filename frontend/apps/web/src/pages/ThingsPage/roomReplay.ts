export interface VisitSummary {
  eventId: string;
  relatedEventId: string;
  hasOrigin: boolean;
  scanId: string;
  room: string;
  worldId: string;
  areaId: string;
  frame: string;
  sessionId: string;
  capturedAt: string;
  simulated: boolean;
}

interface Sighting {
  thingId: string;
  observationId: string;
  label: string;
  position: [number, number, number];
}

export type Visit = Omit<VisitSummary, 'eventId' | 'relatedEventId' | 'hasOrigin'> & {
  schema: 'companion.room-visit/1';
  axes: 'east-up-south';
  revision: string;
  origin?: { lat: number; lon: number; heightM?: number; accuracyM?: number };
  objects: Sighting[];
};

export interface RoomReplay {
  schema: 'companion.room-replay/1';
  earlier: Visit;
  later: Visit;
}

export function canCompare(earlier: VisitSummary, later: VisitSummary) {
  return (
    earlier.relatedEventId === later.eventId &&
    later.relatedEventId === earlier.eventId &&
    earlier.worldId === later.worldId &&
    earlier.areaId === later.areaId &&
    earlier.frame === later.frame &&
    earlier.hasOrigin === later.hasOrigin &&
    earlier.simulated === later.simulated &&
    earlier.scanId !== later.scanId &&
    earlier.sessionId !== later.sessionId &&
    Date.parse(earlier.capturedAt) < Date.parse(later.capturedAt)
  );
}

const priority = { Moved: 0, 'Earlier only': 1, 'Later only': 2, Stable: 3 };
export function changes({ earlier, later }: RoomReplay) {
  const a = new Map(earlier.objects.map((o) => [o.thingId, o]));
  const b = new Map(later.objects.map((o) => [o.thingId, o]));

  return Array.from(new Set([...a.keys(), ...b.keys()]), (id) => {
    const from = a.get(id);
    const to = b.get(id);
    const distance =
      from && to
        ? Math.hypot(
            to.position[0] - from.position[0],
            to.position[1] - from.position[1],
            to.position[2] - from.position[2],
          )
        : undefined;
    const status: keyof typeof priority = !from
      ? 'Later only'
      : !to
        ? 'Earlier only'
        : distance !== undefined && distance >= 0.15
          ? 'Moved'
          : 'Stable';

    return { id, from, to, status, distance };
  }).sort(
    (a, b) =>
      priority[a.status] - priority[b.status] ||
      (b.distance ?? 0) - (a.distance ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

// Group only the links returned by Memory. Adjacency in time, matching labels
// and even a common frame are never sufficient to create a comparison.
export function roomTimeline(visits: VisitSummary[]) {
  const byId = new Map(visits.map((v) => [v.eventId, v]));
  const rooms = new Map<string, Array<{ earlier: VisitSummary; later: VisitSummary }>>();
  for (const later of visits) {
    const earlier = byId.get(later.relatedEventId);
    if (!earlier || !canCompare(earlier, later)) {
      continue;
    }

    const key = JSON.stringify([later.worldId, later.areaId]);
    const group = rooms.get(key) ?? [];
    group.push({ earlier, later });
    rooms.set(key, group);
  }

  return Array.from(rooms.values(), (group) =>
    group.sort((a, b) => Date.parse(b.later.capturedAt) - Date.parse(a.later.capturedAt)),
  );
}
