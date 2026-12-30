import { ORCHESTRATE_STAGES, type OrchestrateStage } from '@ci/domains/maintenance';

/**
 * The leg an upload must never start: every GPS square it names is a billed
 * lookup, and each upload used to start another batch, which went around the
 * schedule's cap (65,502 paid lookups in one week of December 2026).
 *
 * It is also the wrong moment. The stage names places the owner STAYED at, and
 * a minute after the first fix arrives a stay still looks like passing through.
 * `enrich.position_reverse` runs nightly instead, over the whole day.
 */
const SCHEDULED_ONLY_STAGE = 'reverse_position' satisfies OrchestrateStage;

/**
 * Bulk `/v1` destination → enrichment legs the rows owe after materialize.
 *
 * GPS-only never owes `extract_graph`, nor `reverse_position` (see
 * {@link SCHEDULED_ONLY_STAGE}). The device outbox (`outboxFlush.ts`) still asks
 * for `reverse_position`; {@link stagesForFinish} drops it. `search_index` for
 * positions is the same orchestrate leg (now includes `position` in
 * BACKFILLABLE_ENTITIES); the listener downsamples.
 */
export const INGEST_KIND_STAGES = {
  events: ['geocode', 'reverse_geocode', 'link_events', 'search_index'],
  communications: ['extract_people', 'link_communications', 'search_index'],
  content: ['search_index'],
  things: ['reverse_object', 'search_index'],
  browser_activity: ['search_index'],
  position: ['estimate_locations', 'search_index'],
} as const satisfies Record<string, readonly OrchestrateStage[]>;

export type IngestKind = keyof typeof INGEST_KIND_STAGES;

/**
 * Server self-heal runs the union of every kind's owed stages so a delayed
 * singleton cannot drop a later kind's keys. Never includes `extract_graph`.
 */
export const COALESCE_STAGES: readonly OrchestrateStage[] = [
  'extract_people',
  'link_communications',
  'link_events',
  'geocode',
  'reverse_geocode',
  'reverse_object',
  'estimate_locations',
  'search_index',
];

/**
 * The legs `POST /v1/ingest/finish` runs for a request: what was asked for, or
 * every leg when nothing was named, without {@link SCHEDULED_ONLY_STAGE}.
 *
 * Phones and importers already in use name that leg, so it is accepted and
 * dropped here rather than refused. An EMPTY result means there is nothing to
 * run; do not pass it to `orchestrate`, which reads an empty list as "all".
 */
export function stagesForFinish(requested?: readonly OrchestrateStage[]): OrchestrateStage[] {
  return (requested ?? ORCHESTRATE_STAGES).filter((stage) => stage !== SCHEDULED_ONLY_STAGE);
}

export function stagesForDestination(destination: string): readonly OrchestrateStage[] {
  if (destination === 'browser_activity') {
    return INGEST_KIND_STAGES.browser_activity;
  }

  if (destination in INGEST_KIND_STAGES) {
    return INGEST_KIND_STAGES[destination as IngestKind];
  }

  return [];
}
