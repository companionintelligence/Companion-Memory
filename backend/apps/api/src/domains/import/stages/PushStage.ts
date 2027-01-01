import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { LoggerService } from '@ci/common/logging';
import {
  classifyDatabaseMessage,
  DatabaseCrashedError,
  DatabaseNotReadyError,
  isDatabaseCrashError,
  isTransientDatabaseError,
  retryOnTransientDatabaseError,
  type TransientRetryPolicy,
} from '@ci/common/persistence';
import { BrowserActivityService } from '@ci/domains/browser-activity';
import { UNFURL_SWEEP_QUEUE, UnfurlSweepRequestEvent } from '@ci/domains/embed/events';
import { EventService } from '@ci/domains/events';
// Events leaf only (see the maintenance import below for why a barrel would cycle).
import { type GraphEntityInputDto, GraphIngestService, ObjectIdentifierService } from '@ci/domains/graph';
// The events leaf, NOT the maintenance barrel: the barrel would close the
// module cycle maintenance → llm → tools → import.
import {
  GRAPH_EDGE_BACKFILL_QUEUE,
  GraphEdgeBackfillRequestEvent,
  PERSON_STUB_BACKFILL_QUEUE,
  PersonStubBackfillRequestEvent,
  SEARCH_INDEX_BACKFILL_QUEUE,
  SearchIndexBackfillRequestEvent,
} from '@ci/domains/maintenance/events';
import {
  CalendarEventService,
  CommunicationService,
  ContentService,
  type CreateCommunicationDto,
  type CreateContentDto,
  type CreateEventDto,
  ItemService,
  ObjectObservationService,
  ProductModelService,
  ReceiptService,
} from '@ci/domains/memory';
// The events leaf for the request: the listener that consumes it is the
// pipeline's. This domain must not import that module.
import {
  ESTIMATE_LOCATION_REOPEN_QUEUE,
  EstimateLocationReopenRequestEvent,
} from '@ci/domains/memory/events';
import { PositionService } from '@ci/domains/position';

import type { ImportRunSource } from '../entities/ImportRunEntity';
import type { StagedEntity } from '../entities/StagedEntityEntity';
import type { StagedItem } from '../entities/StagedItemEntity';
import {
  backfillEntityTypesFor,
  destinationsFor,
  edgeProjectionSourcesFor,
  isRepresentedElsewhere,
  toCanonical,
  withOrigin,
  type CanonicalRecord,
  type Destination,
} from '../push/canonical';
import {
  isAddressBookEntry,
  isGraphExcluded,
  placeKeyFor,
  toGraphEntity,
  PLACE_ENTITY_TYPE,
  PLACE_RELATIONS,
} from '../push/entities';
import {
  discordAttachmentContentInputs,
  isFacebookMessengerRecord,
  isWhatsAppRecord,
  toBrowserActivityInput,
  toCommunicationInput,
  toContentInput,
  toEventInput,
  toFacebookMessengerCommunicationInput,
  toThingInput,
  toObservationInput,
  toPositionInput,
  toProductModelInput,
  toReceiptInput,
  toReceiptLineItemInputs,
  toWhatsAppCommunicationInput,
  productModelIdentifiers,
  type ReceiptEntityLinks,
} from '../push/inputs';
import { claimedCoordinates, legacyKeyClaims, planLegacyKeyMoves } from '../push/legacyKeys';
import { recognizeSavedPhotos, TIMESTAMP_SOURCE } from '../push/savedPhotos';
import { recognizeSavedTexts } from '../push/savedTexts';
import {
  hasOwnerAddress,
  type IsSelf,
  isOwnerContact,
  makeIsSelf,
  NOBODY_IS_SELF,
  readSelfIdentity,
  readSentLabelSenders,
  type SelfIdentity,
} from '../push/self';
import {
  repairTruncatedPhoneKeys,
  truncatedPhoneKeyFor,
  type TruncatedPhoneRepair,
} from '../push/truncatedPhoneKeys';
import {
  DATABASE_FREE_FLOOR_BYTES,
  DatabaseVolumeFullError,
  isOutOfDiskError,
  readDatabaseSpace,
  type DatabaseSpace,
} from '../storage/databaseSpace';
import { type DropReason, dropReasonFor } from '../telemetry/dropReasons';
import { buildStageSummary, SUMMARY_KEY, type StageSummary } from '../telemetry/stageSummary';
import type { ImportStageRunner, StageOutcome, StageRunContext } from '../types';

import { DatabaseCrashedDuringPushError } from './DatabaseCrashedDuringPushError';

/** Mirrors personalization TrustMode without importing that domain (cycle risk). */
type TrustMode = 'cautious' | 'balanced' | 'hands_off';

/** Staged rows read (and pushed) per batch. */
const PUSH_BATCH = 500;

/** The `staged_items` columns a {@link StagedItem} is built from, camel-cased. */
/** What a batch row carries about its run's origin — see `withOrigin`. */
interface RunOrigin {
  originPlatform?: string | null;
  originConnectionId?: string | null;
}

const STAGED_ITEM_COLUMNS = `id, run_id AS "runId", user_id AS "userId", data_source AS "dataSource",
              classification, content_hash AS "contentHash", occurred_at AS "occurredAt",
              timespan_end AS "timespanEnd", latitude, longitude, filename,
              media_type AS "mediaType", original_location AS "originalLocation",
              intermediate_location AS "intermediateLocation", metadata,
              created_at AS "createdAt"`;

/**
 * `staged_entities.push_error` for an entity `skipped` because it had neither
 * a handle nor a name to resolve by — see {@link toGraphEntity}.
 *
 * Recorded rather than left `NULL` so a RESUMED push can still tell this apart
 * from a bookkeeping-type exclusion (`isGraphExcluded`) when it re-derives
 * `entities.unresolved` from what a dead attempt already settled — see
 * {@link PushStage.settledCounts} — and so the reason can be reported from the
 * run itself rather than only from this constant. See
 * {@link PushStage.unresolvedEntityReport}.
 */
const UNRESOLVED_ENTITY_REASON = 'no stable name or handle to resolve by';

/**
 * `staged_entities.push_error` for a person `skipped` because the owner asked
 * `memory.forget` to erase them. Counted with the exclusions by design and not as
 * unresolved: the import lost nobody. The run also reports them on their own, as
 * `entities.forgotten`, so that its page does not call them a skipped group.
 */
const FORGOTTEN_PERSON_REASON = 'the owner asked to forget this person';

/**
 * What a forgotten person's staged row is mapped to: the id of nobody. A record
 * that names them then reads as one whose person was deleted (see
 * {@link PushStage.mappedEntitiesStillThere}). The link is left off, and a message
 * they wrote is not taken for one the owner sent.
 */
const NOBODY_ENTITY_ID = '00000000-0000-0000-0000-000000000000';

/**
 * `staged_items.push_error` for a row {@link destinationsFor} routed NOWHERE.
 *
 * Not an error, and not a duplicate either — the third thing hiding inside
 * `deduped`. `destinationsFor` legitimately returns `[]` for records this
 * appliance has decided have no home: an undated raw GPS fix, which is
 * (lat, lon, time) with the time missing and so nothing left to file, is the
 * shipping example (an Amazon subscription fee line was, until subscriptions
 * got their receipt). Such a row reaches no destination, so `plan.wrote` stays
 * false, so `recordOutcomes` files it under `skipped`, so it was counted as
 * `deduped` and reported as "the record is in ci.*, it just arrived earlier".
 *
 * It is not in ci.*. It was never offered to anything. That is a routing
 * decision worth being able to count — and worth telling apart from a genuine
 * re-import, which is what makes a run that wrote 0 rows legible.
 *
 * Written as `push_error` on a `skipped` row, exactly as
 * {@link UNRESOLVED_ENTITY_REASON} is for entities, so a RESUMED push can
 * still separate the two from rows a dead attempt settled.
 *
 * Only for a row nothing CLAIMED. A row routed nowhere because what it records
 * already lives somewhere else by design is {@link REPRESENTED_ELSEWHERE_REASON}
 * instead — the two are the same `[]` from `destinationsFor` and opposite
 * answers to "did this import lose anything?".
 */
const NO_DESTINATION_REASON = 'no destination for this record';

/**
 * `staged_items.push_error` for a row routed nowhere ON PURPOSE, because the
 * thing it records is already carried by another lane — see
 * {@link isRepresentedElsewhere}.
 *
 * The contact card is the live case: `vcard.ts` stages each card twice, once as
 * a Person on the entity lane and once as an item, and `destinationsFor`
 * deliberately sends the item nowhere because a body row would be a second,
 * empty copy of the person. Counted under {@link NO_DESTINATION_REASON} those
 * rows were reported as a GAP on every import that carried an address book —
 * 341 of them on one Takeout, beside 337 contact Persons the same run had
 * resolved — so the gap list said "lost" about records that had arrived.
 *
 * Still recorded, and still counted under its own reason in `dropsByReason`:
 * a routing decision stays visible. It just is not a loss.
 */
const REPRESENTED_ELSEWHERE_REASON = 'represented elsewhere by design';

/**
 * How long the push waits out a database that is not READY — still in recovery,
 * not yet accepting connections, refusing sockets — before it gives up and
 * fails the stage with every unwritten row still `pending`.
 *
 * Three minutes, because that is comfortably longer than the crash recovery
 * that motivated it: Postgres answered a live push with 57P03 ("in recovery
 * mode", then "not yet accepting connections") for a few seconds, and without
 * any wait at all the per-row quarantine marked 437 good rows `failed`. Pauses
 * double from one second to a thirty-second ceiling, so a blip costs a second
 * and a real outage costs ~10 attempts, not a tight loop against a server that
 * is trying to come back.
 *
 * Past the budget the stage FAILS rather than waiting on: a failed stage keeps
 * its rows `pending`, and `retryFailedPush` (or the stage retry) re-drives
 * exactly what is left. What it never does is quarantine a row for a reason
 * that had nothing to do with the row.
 *
 * Only a server that never took the statement is waited for. One that went
 * down WITH a statement in flight is not — see {@link DatabaseCrashedDuringPushError}.
 */
const PUSH_TRANSIENT_RETRY: TransientRetryPolicy = {
  initialDelayMs: 1_000,
  maxDelayMs: 30_000,
  budgetMs: 180_000,
};

/**
 * The slug this skip reason is reported under.
 *
 * {@link UNRESOLVED_ENTITY_REASON} is the sentence a person reads; this is what
 * a caller matches on. Typed as {@link DropReason} so it can only ever be a
 * member of the closed drop vocabulary, and used by BOTH readers of this skip —
 * {@link PushStage.unresolvedEntityReport} and the `entityDrops` tally in
 * {@link PushStage.summarize} — so the count on `detail.entities` and the count
 * under `detail.summary` cannot drift into disagreeing about one event.
 *
 * `dropSeverityFor` classifies it as a `gap`, which is the honest reading: the
 * record did not arrive. It is deliberately NOT what makes the run `partial`;
 * see the `partial` computation in {@link PushStage.run}.
 */
const UNRESOLVED_ENTITY_SLUG: DropReason = 'entity_unresolved';

/** How many unresolved entities the report names individually. */
const UNRESOLVED_EXAMPLE_LIMIT = 5;

/**
 * The order a batch's destinations are written in.
 *
 * The per-row loop this replaced wrote each row's destinations in
 * `destinationsFor` order, and **events come before content there** — for
 * `social.*`, for `media.play/watch/listen/read`, and for a file-bearing
 * `calendar.event` / `capture.*`, it returns `['events', 'content']`. No branch
 * returns content before events; reddit's `['communications', 'content']` names
 * no event at all.
 *
 * That order is load-bearing, not cosmetic. `ContentService.createManyDetailed`
 * auto-links a content row to its event by the provenance triple
 * (`resolveEventIdsByTriple`), so writing content first asks for an event row
 * that does not exist yet and leaves `ci.content.event_id` NULL. Everything
 * hanging off that link then reads empty: `findMediaFilesByEventIds` — the
 * query behind every gallery, list and drawer thumbnail — filters on
 * `content.event_id`, and the L0 `Content -DOCUMENTS-> Event` edge rule has no
 * candidates at all.
 *
 * Measured on a 1,393,402-record corpus imported with content ahead of events:
 * **0 of 41,851** content rows carried an `event_id`, while 2,916 shared a
 * provenance triple with an event and should have (linkedin 1,975, twitter 697,
 * whatsapp 169, facebook 69, instagram 3, reddit 2, grok 1). Sampled pairs show
 * the content row inserted 44-65ms before its event.
 *
 * So: events first. An earlier revision of this comment claimed the fixed order
 * preserved the per-row behaviour and that "an Audible listen still reaches
 * `content` before `events`" — an Audible listen is `media.listen`, which
 * returns `['events', 'content']`, so the claim was exactly backwards.
 *
 * The commerce plane has an order requirement of its own, for the same class of
 * reason. `product_models` runs FIRST because it is the IDENTITY the rest of a
 * commerce batch points at: `ReceiptService.upsertFromExtraction` resolves each
 * line's product by looking up its identifier claim and only falls back to
 * find-or-create when nothing resolves — so with receipts first, an ISBN this
 * very batch is about to catalogue mints a SECOND, brand+model-guessed product
 * row, and the claim index is first-writer-wins, so the guessed row keeps the
 * barcode forever. `observations` runs last: a sighting is only worth recording
 * once the thing it sighted has an identity.
 */
export const DESTINATION_ORDER: readonly Destination[] = [
  'product_models',
  'communications',
  'events',
  'content',
  'receipts',
  'things',
  'observations',
  'browser_activity',
  'position',
];

/**
 * The `ci.object_identifiers.source` stamped on claims the importer asserts for
 * a catalogue row.
 *
 * Distinct from `ReceiptService`'s `'receipt'`: this claim comes from a
 * structured export that STATED the identifier (a Goodreads ISBN column, an
 * Amazon `ASIN/ISBN` cell), not from reading it off a purchase document, and
 * the provenance is the only thing that tells the two apart afterwards.
 */
const PRODUCT_IDENTIFIER_SOURCE = 'import';

/**
 * A mail's direction once its sender is known.
 *
 * The email parsers read a message with no receiving-MTA headers as outbound
 * (`DirectionBasis: 'no_delivery_trace'`, email_direction.ts): on a real export
 * that is the owner's sent copy. It is only an absence, though, and the parser
 * cannot know who the owner is. Here the push does. When the sender resolved to
 * somebody other than the owner and the From carries an address (so it is that
 * person's, not the owner's: an owner address maps to the self Person), the
 * mail is inbound if either
 *  - the owner is among the To/Cc: it is mail somebody sent the owner; or
 *  - it went from one mail system into another (`Relayed`,
 *    email_direction.ts#wasRelayed): a `Received` line records a server taking
 *    it from a server of another system, so it is no copy the sender's client
 *    or provider filed when it was sent. Mail between two other people that
 *    reached the owner on a list, as a Bcc or in a forwarded archive lands
 *    here. Only while the owner has an address Memory knows
 *    (`ownerAddressKnown`): with none, no sender maps to the owner, and the
 *    owner's own mail would read as somebody else's.
 *
 * A Gmail Sent label (`sent_label`) and delivery headers (`delivery_trace`) are
 * the parser's own evidence and are never overruled. Mail the owner sent from
 * an address Memory does not know to a third party stays outbound, whether
 * their client filed the copy (no `Received` line) or their provider did (only
 * the lines of handing it in): the owner is not a recipient and it never went
 * from one mail system into another. So does a delegate's copy of mail sent in
 * somebody else's name.
 */
export function directionAfterSender<D extends string | undefined>(
  direction: D,
  record: CanonicalRecord,
  participants: Map<string, string[]>,
  from: string | undefined,
  selfEntityId: string | null,
  ownerAddressKnown: boolean,
): D | 'inbound' {
  const metadata = (record.metadata ?? {}) as Record<string, unknown>;

  if (direction !== 'outbound' || metadata.DirectionBasis !== 'no_delivery_trace' || selfEntityId == null) {
    return direction;
  }

  const sender = typeof metadata.From === 'string' ? metadata.From : '';
  const senderIsSomeoneElse = from != null && from !== selfEntityId && /[^\s<>"]+@[^\s<>"]+/.test(sender);
  const ownerIsRecipient = [...(participants.get('to') ?? []), ...(participants.get('cc') ?? [])].includes(
    selfEntityId,
  );
  // With no owner address known, no sender maps to the owner, and the owner's
  // own mail would read as somebody else's.
  const relayed = ownerAddressKnown && metadata.Relayed === true;

  return senderIsSomeoneElse && (ownerIsRecipient || relayed) ? 'inbound' : direction;
}

/**
 * The links between two staged items that the push writes as graph edges, and
 * the edge each becomes between the two items' content rows. `reverse` when
 * the staged link points from the original to what was made from it, which the
 * graph reads the other way round.
 */
const ITEM_LINKS: Record<string, { type: 'PART_OF' | 'DERIVED_FROM'; reverse: boolean }> = {
  // A photo `in_collection` its album (Google Photos, Flickr): the photo is PART_OF the album.
  in_collection: { type: 'PART_OF', reverse: false },
  // An original's `edit` (Google Photos `-edited` copy): the copy is DERIVED_FROM the original.
  edit: { type: 'DERIVED_FROM', reverse: true },
  // A motion photo's `motion_photo` clip (Live Photo video): the clip is DERIVED_FROM the still.
  motion_photo: { type: 'DERIVED_FROM', reverse: true },
};

/**
 * The participants-map key for the people a record DEPICTS: an `includes` edge
 * to a `person` entity, which is how the photo importers stage a face tagged in
 * a picture (Google Photos `people`, Flickr `people`). Kept apart from plain
 * `includes` because other parsers use that relation for things that are not
 * people (an Uber Eats order `includes` its dishes). Those must not become an
 * event's participants. Not a relation any parser stages.
 */
const DEPICTED_PEOPLE = 'includes:person';

/**
 * The participants-map key for an edge of `relation` whose person or place was
 * deleted after the run resolved it (see `PushStage.participantsForMany`). The link
 * is left off the record, but the record still stated it. Not a relation any parser
 * stages.
 */
export function deletedLinkKey(relation: string): string {
  return `${relation}:deleted`;
}

/**
 * A `from` edge whose person was deleted ({@link deletedLinkKey}). The sender is left
 * off the message, but the message still had one. The correspondents and the
 * direction rule read this key, so mail somebody sent the owner is not filed as mail
 * the owner sent.
 */
const DELETED_SENDER = deletedLinkKey('from');

/**
 * The event with the people its record depicts as participants. Before this the
 * events lane never read the participants it was handed, so a photo's tagged
 * people were staged, resolved to Persons and then left off the photo: the
 * graph projection turns `participant_entity_ids` into Person -PARTICIPATED_IN->
 * Event. That column was always empty for photos.
 */
function withDepictedPeople(input: CreateEventDto, participants: Map<string, string[]>): CreateEventDto {
  const people = participants.get(DEPICTED_PEOPLE);

  return people?.length ? { ...input, participant_entity_ids: [...new Set(people)] } : input;
}

/** One staged row's journey through a batch: what it is, where it goes, what happened. */
interface RowPlan {
  row: StagedItem;
  record: CanonicalRecord;
  destinations: Destination[];
  participants: Map<string, string[]>;
  /** True once ANY destination reported a write for this row. */
  wrote: boolean;
  /** Set only by the per-row retry, and only for a genuine failure. */
  failure: string | null;
  /**
   * The event this record resolved to (created or pre-existing), recorded by
   * the events destination so the content destination — which runs after it —
   * can link to it EXPLICITLY. The provenance-triple auto-link cannot: a
   * work-keyed content row (spotify:track:…, audible:asin:…) carries the
   * work's URI as its source_id while the event carries the per-play id, so
   * they never match and 33k Spotify tracks sat unlinked to 118k listens.
   */
  eventId?: string;
  /** The content row this record resolved to, and whether this push inserted it. */
  contentId?: string;
  contentInserted?: boolean;
}

/**
 * What {@link PushStage.unresolvedEntityReport} puts on the stage's detail.
 *
 * Two names for the skip on purpose: `reason` is the stable slug a caller
 * matches, `message` the sentence a person reads. Reporting only the second
 * would make every consumer parse prose; reporting only the first would throw
 * away the better explanation the ledger already holds.
 */
interface UnresolvedEntityReport {
  reason: string;
  message: string;
  count: number;
  /** data_source → how many of its records had no key. */
  sources: Record<string, number>;
  /** A bounded sample, each identifying one record well enough to find it. */
  examples: string[];
}

/**
 * One unresolved record, in as few words as identify it.
 *
 * These rows have no name — that is what makes them unresolved — so the file
 * the record came from is the identifying fact, and the staged id is the last
 * resort that at least makes the row itself reachable.
 */
function describeUnresolved(row: {
  id: string;
  dataSource: string | null;
  metadata: Record<string, unknown> | null;
}): string {
  const metadata = row.metadata ?? {};
  const files = metadata.Files;
  const origin =
    (typeof metadata.File === 'string' ? metadata.File : null) ??
    (Array.isArray(files) && typeof files[0] === 'string' ? files[0] : null);
  const source = row.dataSource ?? 'unknown';

  return origin ? `${source}: ${origin}` : `${source}: staged row ${row.id}`;
}

/**
 * How often the push re-measures the database volume mid-run.
 *
 * `pg_database_size` stats every file the database owns, so this cannot be
 * per-batch: a 460k-row import is ~920 batches. Fifteen seconds is far shorter
 * than the time it takes to write {@link DATABASE_FREE_FLOOR_BYTES} of rows,
 * which is what the reading has to stay ahead of.
 */
const SPACE_CHECK_INTERVAL_MS = 15_000;

/** What one batch's fan-out produced, per destination. */
type DestinationCounts = Partial<Record<Destination, number>>;

/**
 * Send staged rows into `ci.*`.
 *
 * The stage that makes an import real: everything before it wrote to a scratchpad
 * that is deleted with the run. It fans each staged row out through
 * `destinationsFor` — one row can legitimately reach several destinations, a
 * geotagged photo being both a timeline capture and a GPS donor — and calls the
 * in-process services rather than an HTTP client, which is the whole reason
 * upstream's 8.6k-line transport layer does not come along.
 *
 * ## Resumability
 *
 * Push state is per-row, not a cursor. Each staged item carries its own
 * `push_status`, so a poisoned record sits at `failed` while the rest of the run
 * completes, and a resumed push costs O(remaining) rather than re-sending
 * everything before the failure. That is also why this reads by
 * `push_status = 'pending'` rather than by offset: the query IS the resume
 * point, and it shrinks as the run drains.
 *
 * The counters do NOT shrink with it: a resume seeds them from the rows the
 * ledger already holds settled, so `processed`/`total` carry on from where the
 * dead attempt stopped rather than restarting against the remainder.
 *
 * ## Idempotency belongs to the destination
 *
 * Nothing here checks whether a record already exists. Every input carries the
 * `(source_type, source_system, source_id)` triple, and each destination table
 * has a `*_source_identity_uniq` index over it, so a re-push is a no-op decided by
 * the database. Re-implementing that check here would be a second answer to a
 * question `ci.*` already answers — and the two would drift.
 *
 * ## Running out of disk is a STAGE failure, not a row failure
 *
 * The per-row quarantine above is right for a poisoned record and catastrophic
 * for a full volume: nothing about the next row is different, so a disk-full
 * push marched through the remaining rows marking every one of them `failed`,
 * hammering a full database on the way, and finished "partial" over an import
 * that had simply run out of room. The real incident surfaced as an OCI error
 * from the container runtime with nothing in the import saying what happened.
 *
 * So the stage watches the database's own volume — see `storage/databaseSpace`
 * — and stops on the first sign of the end: a free-space reading under the
 * floor, or SQLSTATE 53100 from any row. Stopping leaves the untouched rows
 * `pending`, which is exactly the state the push resumes from once somebody
 * frees space.
 *
 * ## A database that stopped answering is a WAIT, then a stage failure
 *
 * The same trap from the other side. A Postgres crash-restart mid-push answered
 * every statement for a few seconds with SQLSTATE 57P03 — "in recovery mode",
 * then "not yet accepting connections" — and the per-row quarantine, seeing a
 * batch fail and then each of its rows fail, marked 437 good rows `failed`
 * across six data sources. Nothing about those rows was wrong, and nothing in
 * the product would ever look at them again.
 *
 * So every database step here goes through {@link PushStage.retrying}: a
 * failure classified as the database not being READY for the statement
 * (`isDatabaseNotReadyError`, code-first) is retried on a doubling backoff for
 * up to {@link PUSH_TRANSIENT_RETRY}'s budget, and no failure of the database
 * being away (`isTransientDatabaseError`) ever degrades a batch to per-row or
 * quarantines a row. If the database is still away after the wait, the stage
 * fails and every unwritten row stays `pending` for the re-drive to pick up. A
 * row is `failed` only for something the database said about THAT row.
 *
 * ## …but a database that crashed with a statement in flight stops the push
 *
 * Waiting is right for a server that was not ready to take a statement and
 * wrong for one that went down WHILE running one: the statement may be what
 * crashed it (a TimescaleDB 2.28 segfault during a bulk upsert is the
 * precedent), and resending it every time the server came back restarted the
 * whole appliance's database ten times in three minutes. So only a server that
 * never took the statement is waited for (57P03, a refused socket, a pool
 * connect timeout). A crash-type failure — 57P01/57P02, a reset socket, a broken
 * pipe, pg's "Connection terminated unexpectedly" — is never resent and never
 * written off against a row: the stage fails AT ONCE with
 * {@link DatabaseCrashedDuringPushError}, every row it had not settled still
 * `pending`, for a person to re-drive (`ci push --run <id> --retry-failed`)
 * once the database is healthy. One crash per attempt, whatever caused it.
 *
 * Isolating the row that crashes the database automatically is a known
 * follow-up, deliberately not attempted here: done in-process it cost several
 * crashes per poison row, failed to isolate it at all when recovery took more
 * than a minute, and quarantined good rows when every write crashed the server.
 */
/** One staged entity's terminal state for this push, written by `markEntities`. */
interface EntityOutcome {
  stagedEntityId: string;
  status: 'pushed' | 'failed' | 'skipped';
  error: string | null;
}

/** Which graph entity a staged entity resolved to, written by `recordEntityMappings`. */
interface EntityMapping {
  stagedEntityId: string;
  serverEntityId: string;
}

@Injectable()
export class PushStage implements ImportStageRunner {
  readonly kind = 'push' as const;

  /** When {@link assertDatabaseHasRoom} last measured. See SPACE_CHECK_INTERVAL_MS. */
  private lastSpaceCheck = 0;

  /**
   * How long to wait out a database that stopped answering — see
   * {@link PUSH_TRANSIENT_RETRY}. A property rather than the bare constant so a
   * test can hand it a clock that does not really sleep.
   */
  transientRetry: TransientRetryPolicy = PUSH_TRANSIENT_RETRY;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly communications: CommunicationService,
    private readonly contents: ContentService,
    private readonly events: CalendarEventService,
    private readonly items: ItemService,
    private readonly receipts: ReceiptService,
    private readonly productModels: ProductModelService,
    private readonly observations: ObjectObservationService,
    private readonly objectIdentifiers: ObjectIdentifierService,
    private readonly positions: PositionService,
    private readonly browserActivity: BrowserActivityService,
    private readonly graph: GraphIngestService,
    private readonly signals: EventService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(PushStage.name);
  }

  /**
   * Run one step of the push, waiting out a database that is not ready.
   *
   * Every step wrapped in this is safe to repeat — a read, a ledger UPDATE by
   * id, or a destination write that lands on the same rows when repeated (the
   * provenance-triple upsert for most destinations, the timestamp dedupe for
   * `position`, `(receipt_id, line_number)` for receipt lines — see
   * {@link retryOnTransientDatabaseError}) — which is the promise that helper
   * needs. A failure that is not the database being away is rethrown on the
   * attempt it happened, so the caller's own handling is untouched; a
   * not-ready database that outlasts {@link PUSH_TRANSIENT_RETRY} becomes a
   * `DatabaseUnavailableError`, and a crash with the step in flight becomes a
   * {@link DatabaseCrashedDuringPushError} on the spot, the step NOT resent.
   * Both fail the stage; no caller here quarantines a row for either.
   *
   * Every step, not only the destination writes: a crash is one crash per
   * stage attempt whichever statement met it, and the stage never sends
   * another statement after one.
   */
  private async retrying<T>(context: StageRunContext, operation: string, op: () => Promise<T>): Promise<T> {
    try {
      return await retryOnTransientDatabaseError(operation, op, this.transientRetry, (notice) => {
        this.logger.warn('The database is not ready; waiting before trying again', {
          runId: context.runId,
          operation,
          attempt: notice.attempt,
          delayMs: notice.delayMs,
          waitedMs: notice.waitedMs,
          error: notice.error instanceof Error ? notice.error.message : String(notice.error),
        });
      });
    } catch (err) {
      // Named for the push, with the way back in the message, once — a nested
      // step's verdict is passed through as it is.
      if (err instanceof DatabaseCrashedError && !(err instanceof DatabaseCrashedDuringPushError)) {
        throw new DatabaseCrashedDuringPushError(context.runId, err.operation, err.cause);
      }

      throw err;
    }
  }

  async run(context: StageRunContext): Promise<StageOutcome> {
    // The other half of the disk budget. `archive/unpack` preflights the
    // SCRATCH volume before extracting; this is the volume the rows land on,
    // and until now nothing measured it at all.
    const space = await this.retrying(context, 'measuring the database volume', () =>
      this.assertDatabaseHasRoom(context),
    );

    // What earlier attempts already settled — read BEFORE `pushEntities` moves
    // rows off 'pending', or this attempt's own work would be counted twice.
    const prior = await this.retrying(context, 'reading what earlier attempts settled', () =>
      this.settledCounts(context.runId),
    );

    // A re-driven push re-files what an earlier attempt called unrouted, so the
    // summary it ends on uses today's rule for the whole run — see refileUnrouted.
    // Only when an earlier attempt settled something `skipped`: a first push has
    // nothing to re-file, and should not pay for the read.
    const refiled = prior.items.deduped > 0 ? await this.refileUnrouted(context) : 0;

    if (refiled > 0) {
      this.logger.log('Re-filed rows an earlier push routed nowhere as carried elsewhere', {
        runId: context.runId,
        refiled,
      });
    }

    // Who "me" is, resolved ONCE for the whole run. WhatsApp and Messenger
    // decide each message's direction by matching its sender against the owner
    // (see push/self), and a run is hundreds of thousands of records — this
    // cannot be a per-record, or even a per-batch, lookup. Also drives owner
    // contact → self Person redirect during entity push.
    //
    // The owner's self Person comes FIRST, and is made here when the account has
    // none: onboarding is what creates it, and an import can run before then.
    // Without it `selfEntityId` is null for the whole run, so mail the owner
    // sent from their account address is filed under a Person of its own and a
    // header-less mail to the owner keeps the parser's `outbound` (see
    // {@link directionAfterSender}). It also has to precede `resolveIsSelf`,
    // which reads the names and addresses the Person holds.
    const selfEntityId = await this.retrying(context, 'reading the owner', () =>
      this.resolveSelfEntityId(context),
    );
    const isSelf = await this.resolveIsSelf(context);
    const ownerAddressKnown = await this.resolveOwnerAddressKnown(context);
    const trustMode = await this.retrying(context, 'reading the owner’s trust mode', () =>
      this.resolveTrustMode(context.userId),
    );

    // Entities first, always. A communication names its participants by server
    // entity id, so the people have to exist — and be recorded in
    // `entity_mappings` — before the record that points at them is built.
    const attempt = await this.pushEntities(context, trustMode, selfEntityId);

    const entities = {
      resolved: prior.entities.resolved + attempt.resolved,
      skipped: prior.entities.skipped + attempt.skipped,
      unresolved: prior.entities.unresolved + attempt.unresolved,
      failed: prior.entities.failed + attempt.failed,
    };
    const forgotten = prior.entities.forgotten + attempt.forgotten;

    // What was skipped for want of a key, named. Read from the ledger so it
    // covers a resume, and only when there is something to say.
    const unresolvedEntities =
      entities.unresolved > 0
        ? await this.retrying(context, 'naming the unresolved entities', () =>
            this.unresolvedEntityReport(context.runId),
          )
        : null;

    if (unresolvedEntities) {
      // Logged as a warning because it no longer shows up as `partial` — see
      // the `partial` computation below. A count that stays inside a JSONB
      // column is not something anyone watching a run go past will notice.
      this.logger.warn('Entities could not be resolved', {
        runId: context.runId,
        reason: UNRESOLVED_ENTITY_REASON,
        count: unresolvedEntities.count,
        sources: unresolvedEntities.sources,
        examples: unresolvedEntities.examples,
      });
    }

    // Entities count toward this stage's total, because resolving them IS part
    // of its work — and because the parse stage already counts them, so leaving
    // them out made the two steps disagree about the same import. A real Amazon
    // archive read 10,890 and saved 10,808, and the missing 82 were exactly the
    // entities: not a loss, but nothing on the page said so.
    //
    // Taken from the outcome rather than a second COUNT: `pushEntities` has
    // already moved these rows off 'pending', so counting them now would return
    // zero. On a resumed push the outcome alone would ALSO be zero — those
    // entities were settled by the earlier attempt — which is what the prior
    // ledger counts folded in above restore.
    const entitiesProcessed = entities.resolved + entities.skipped + entities.failed;

    // Per-destination counts cover this attempt only: the ledger records THAT a
    // row settled, not where it landed, so a resume cannot reconstruct them.
    const counts: DestinationCounts = {};
    let pushed = prior.items.pushed;
    let deduped = prior.items.deduped;
    let failed = prior.items.failed;
    let contentHandled = 0;

    const pending = await this.retrying(context, 'counting the rows left to push', () =>
      this.pendingCount(context.runId),
    );
    const total = pending + entitiesProcessed + pushed + deduped + failed;

    await this.retrying(context, 'recording progress', () =>
      context.progress({
        processed: entitiesProcessed + pushed + failed + deduped,
        total,
        phase: 'pushing',
      }),
    );

    let latestSpace = space;

    for (;;) {
      const batch = await this.retrying(context, 'reading the next batch', () =>
        this.nextBatch(context.runId),
      );

      if (batch.length === 0) {
        break;
      }

      const outcome = await this.pushBatch(context, batch, counts, isSelf, selfEntityId, ownerAddressKnown);

      pushed += outcome.pushed;
      failed += outcome.failed;
      deduped += outcome.deduped;
      contentHandled += outcome.contentHandled;

      await this.retrying(context, 'recording progress', () =>
        context.progress({
          processed: entitiesProcessed + pushed + failed + deduped,
          total,
          phase: 'pushing',
        }),
      );

      // On a timer, not per batch. `pg_database_size` stats every file the
      // database owns, so at 500 rows a batch a 460k-row import would run it
      // ~920 times; a volume with gigabytes of headroom cannot cross the floor
      // inside fifteen seconds of pushing.
      const previousSpace = latestSpace;

      latestSpace = await this.retrying(context, 'measuring the database volume', () =>
        this.assertDatabaseHasRoom(context, previousSpace),
      );
    }

    // Every row is in ci.*, so the links the parser staged between two of them
    // can be written: a photo and its album, an edited copy and its original.
    const itemLinks = await this.linkStagedItems(context);

    // Everything is in ci.* now; make it searchable. Bulk-pushed rows emit no
    // per-row *CreatedEvent, so without this kick they wait for the pipeline's
    // hourly index sweeps.
    const searchIndex = await this.kickSearchIndexBackfill(context, counts, entities.resolved);
    // …and make it REACHABLE. Searchable and reachable are two different
    // properties with two different writers, and for a long time only the first
    // one was kicked: a graph traversal reads `ci.relationships` and nothing
    // else, so until the edge legs project the linkage columns this push just
    // wrote, every row here is an island.
    const graphEdges = await this.kickGraphEdgeProjection(context, counts);
    // …and give what it links to a face. Content rows arrive with a URL or a
    // streaming title and nothing else; the `enrich.unfurl` stage turns those
    // into titles and posters, and its scheduled cadence is weekly. The Sync
    // step ends here, so this is where "import finished" meets "now enrich".
    const unfurl = await this.kickUnfurlSweep(context, counts, contentHandled);
    // …and give the messages their people. Bulk-pushed communications name
    // their participants only as raw strings in `participants_metadata`; the
    // people behind those strings are created by the stub pass, and until it
    // runs the person-link stage resolves every name to nobody.
    const personStubs = await this.kickPersonStubs(context, counts);
    // …and place what was waiting for a place. Positions and located events
    // are what `enrich.estimate_location` lends photos their coordinates
    // from. It recorded the photos that had nothing nearby as answered; this
    // tells it which stretch of time now has something.
    const locationEstimates = await this.kickLocationEstimateReopen(
      context,
      counts,
      prior.items.pushed + prior.items.failed,
    );

    return {
      // Every staged row is RESOLVED one way or another, and this stage's work
      // is examining all of them — so all three outcomes count toward progress.
      // Reporting only `pushed` made the bar climb to 100% during the push and
      // then jump BACKWARDS when the stage completed: a real import showed
      // 5.8k/10.8k and read as though half of it had failed, when most of the
      // remainder was content that already existed. Whether the work went well
      // is what `partial` and the breakdown below say; this number is progress.
      processed: entitiesProcessed + pushed + deduped + failed,
      total,
      // Rows that could not be sent are not a failed import — the ones that went
      // are in ci.* and useful. The run says `partial` and the ledger says which.
      //
      // `partial` means SOMETHING IS STILL OUTSTANDING: rows a retry can send,
      // an archive a person can re-export. `failed` is that; neither kind of
      // entity skip is.
      //
      // `entities.skipped` never counted here — it also counts bookkeeping-type
      // exclusions (`isGraphExcluded`), an `email_thread` per thread on every
      // ordinary gmail import, which is the stage working as designed.
      // `entities.unresolved` used to, and no longer does. A row with neither a
      // handle nor a name will not resolve on a retry either, and it will not
      // resolve on the next import of the same archive: the record the export
      // handed us is incomplete, and nothing anyone does to this run changes
      // that. Downgrading the whole import for it made `partial` the permanent
      // resting state of a corpus containing ONE such row — a real 4,040-entity
      // Apple archive finished `partial` on every clean-room import because of
      // a single contact card whose only content was a note — and a status that
      // is always on stops being read.
      //
      // The loss is not hidden by this; it is moved to where it can be acted on.
      // `entities.unresolved` is still counted, `detail.entities.unresolvedDetail`
      // now names the reason, the data sources and example records, and the
      // stage logs a warning. A parser regression that unresolves thousands of
      // rows shows up as that count and that warning rather than as a badge
      // shared with every re-import that had nothing to do.
      partial: failed > 0,
      // `deduped` is reported separately from `pushed`: it is a real outcome
      // (the record is in ci.*, it just arrived earlier) and reads as neither a
      // write nor a loss.
      detail: {
        pushed,
        deduped,
        failed,
        destinations: counts,
        // `unresolvedDetail` rides INSIDE `entities` so that the count and the
        // reason for it cannot be read apart, and is absent when there is
        // nothing unresolved — `entities` keeps its four existing keys and
        // their existing meanings for every other run. `forgotten` is likewise
        // there only when somebody was left out, and is a part of `skipped`.
        entities: {
          ...entities,
          ...(forgotten > 0 ? { forgotten } : {}),
          ...(unresolvedEntities ? { unresolvedDetail: unresolvedEntities } : {}),
        },
        // Reported whether or not it was ever close to the floor. An import
        // that filled a volume is obvious afterwards; what nobody could see is
        // how much room the last one left, which is the number that says
        // whether the next one will fit.
        storage: {
          databaseBytes: latestSpace.databaseBytes,
          databaseFreeBytes: latestSpace.freeBytes,
          databaseDataDir: latestSpace.dataDir,
        },
        // What the post-push search-index kick did (absent when nothing was
        // written, so there was nothing to index).
        ...(searchIndex ? { searchIndex } : {}),
        // Same, for the graph-edge projection. Absent when the push wrote
        // nothing the deterministic-edge matrix has a rule for — a
        // browser-activity-only import is the ordinary case.
        ...(graphEdges ? { graphEdges } : {}),
        // Same, for link previews. Absent when no content rows were written.
        ...(unfurl ? { unfurl } : {}),
        ...(personStubs ? { personStubs } : {}),
        // Same, for the location-estimate re-open. Absent when the run wrote
        // no position and no located event.
        ...(locationEstimates ? { locationEstimates } : {}),
        // Graph edges written between staged items (albums, edits, motion
        // photos). Absent when the run staged no such links.
        ...(itemLinks > 0 ? { itemLinks } : {}),
        // Additive. `pushed`, `deduped`, `failed`, `destinations` and
        // `entities` above are read by RunPipeline and ImportRunService and
        // keep their exact meaning; this is the per-data-source, reconciled
        // account, and the only place `deduped`'s three constituent outcomes
        // are told apart.
        [SUMMARY_KEY]: await this.retrying(context, 'summarizing the push', () =>
          this.summarize(context.runId),
        ),
      },
    };
  }

  /**
   * The stage's account of itself, read back out of the ledger it wrote.
   *
   * Two grouped queries, not a set of in-process counters, for the same three
   * reasons MediaStage does it this way — and one more that is specific to the
   * push:
   *
   *  - it covers a RESUME. The counters describe this attempt; a push killed at
   *    50k of 305k and restarted would otherwise report the tail.
   *  - it is per DATA SOURCE, which is what the request asked for and what the
   *    in-process counters cannot give: `counts` is keyed by destination table,
   *    and one Takeout push writes thirteen sources into six tables. The row
   *    carries its own `data_source`, so the group is free.
   *  - it separates the outcomes that `deduped` merged: already in the
   *    destination, routed nowhere because nothing claimed the record
   *    (NO_DESTINATION_REASON, a gap), routed nowhere because another lane
   *    carries it (REPRESENTED_ELSEWHERE_REASON, expected), and quarantined.
   *    That merge is the reason a re-import and a total failure to produce
   *    anything read identically in the run detail.
   *  - it is O(sources), not O(rows). This stage's largest single run on the QA
   *    corpus is 703,956 staged items.
   *
   * Entities ride in as their own unit rather than being spread across the data
   * sources: `staged_entities.data_source` exists, but an entity is not a
   * record of that source in the sense the rest of this summary counts — and
   * folding people into a per-source "produced" would make the source numbers
   * disagree with the parse stage's, which counts them separately too.
   */
  private async summarize(runId: string): Promise<StageSummary> {
    const itemRows = await this.dataSource.query<
      Array<{
        dataSource: string | null;
        status: string;
        unrouted: boolean;
        representedElsewhere?: boolean;
        count: string;
      }>
    >(
      `SELECT data_source AS "dataSource",
              push_status AS status,
              -- IS NOT DISTINCT FROM rather than plain equality: the ordinary
              -- skip leaves push_error NULL, and NULL = 'text' is NULL, not
              -- false. Plain equality therefore split every already-present row
              -- into its own NULL group and made the flag three-valued.
              (push_status = 'skipped' AND push_error IS NOT DISTINCT FROM $2::text) AS unrouted,
              (push_status = 'skipped' AND push_error IS NOT DISTINCT FROM $3::text) AS "representedElsewhere",
              count(*) AS count
         FROM ci_import.staged_items
        WHERE run_id = $1::uuid
        GROUP BY 1, 2, 3, 4`,
      [runId, NO_DESTINATION_REASON, REPRESENTED_ELSEWHERE_REASON],
    );

    const entityRows = await this.dataSource.query<
      Array<{ status: string; reason: string | null; count: string }>
    >(
      `SELECT push_status AS status, push_error AS reason, count(*) AS count
         FROM ci_import.staged_entities
        WHERE run_id = $1::uuid
        GROUP BY 1, 2`,
      [runId],
    );

    const perSource = new Map<string, { produced: number; drops: Record<string, number> }>();

    for (const row of itemRows) {
      const unit = row.dataSource ?? '(unknown)';
      const count = Number(row.count);
      const entry = perSource.get(unit) ?? { produced: 0, drops: {} };

      if (row.status === 'pushed') {
        entry.produced += count;
      } else if (row.status === 'failed') {
        entry.drops.row_push_failed = (entry.drops.row_push_failed ?? 0) + count;
      } else if (row.status === 'skipped') {
        // Three things share `skipped`, and only the first is a loss: routed
        // nowhere because nothing claimed the record, routed nowhere because
        // another lane already carries it, and already in the destination.
        const slug = row.unrouted
          ? 'no_destination'
          : row.representedElsewhere === true
            ? 'represented_elsewhere'
            : 'already_in_destination';

        entry.drops[slug] = (entry.drops[slug] ?? 0) + count;
      } else {
        // Still 'pending': the stage stopped early (out of disk) or is being
        // summarized mid-flight. Counted so `consumed` is the whole run rather
        // than the part that got looked at, and named so the remainder is not
        // mistaken for a loss.
        entry.drops.not_yet_attempted = (entry.drops.not_yet_attempted ?? 0) + count;
      }

      perSource.set(unit, entry);
    }

    let entitiesResolved = 0;
    const entityDrops: Record<string, number> = {};

    for (const row of entityRows) {
      const count = Number(row.count);

      if (row.status === 'pushed') {
        entitiesResolved += count;
      } else if (row.status === 'failed') {
        entityDrops.row_push_failed = (entityDrops.row_push_failed ?? 0) + count;
      } else if (row.status === 'skipped') {
        // The one entity-skip reason that is a GAP rather than bookkeeping:
        // an entity with neither a handle nor a name will not resolve on a
        // retry either. Everything else skipped here is `isGraphExcluded`
        // doing its job — an `email_thread` row per gmail thread — or a person
        // the owner asked to forget, and must not be reported as a loss.
        const slug: DropReason =
          row.reason === UNRESOLVED_ENTITY_REASON ? UNRESOLVED_ENTITY_SLUG : 'entity_excluded';

        entityDrops[slug] = (entityDrops[slug] ?? 0) + count;
      } else {
        entityDrops.not_yet_attempted = (entityDrops.not_yet_attempted ?? 0) + count;
      }
    }

    // Up to five quarantined rows, one per data source, with what they are and
    // why they would not go. Never one per row — see the class comment on
    // scale. `push_error` is the exception's own message, which is the only
    // thing that says WHY, so it is kept verbatim and clipped.
    const samples = await this.dataSource.query<
      Array<{ dataSource: string | null; id: string; error: string | null }>
    >(
      `SELECT DISTINCT ON (data_source) data_source AS "dataSource", id::text AS id,
              left(push_error, 200) AS error
         FROM ci_import.staged_items
        WHERE run_id = $1::uuid AND push_status = 'failed'
        ORDER BY data_source, id
        LIMIT 5`,
      [runId],
    );

    return buildStageSummary({
      stage: 'push',
      unitKind: 'data_source',
      units: [
        ...[...perSource.entries()].map(([unit, entry]) => ({
          unit,
          produced: entry.produced,
          drops: entry.drops,
        })),
        ...(entitiesResolved > 0 || Object.keys(entityDrops).length > 0
          ? [{ unit: '(entities)', produced: entitiesResolved, drops: entityDrops }]
          : []),
      ],
      // A push unit exists because rows were staged for it, so it always had
      // input. A zero here means every one of those rows settled without a
      // write, and the drop ledger says under which reason.
      zeroInputReason: 'nothing_pending',
      samples: samples.map((row) => ({
        reason: dropReasonFor('row_push_failed'),
        slug: 'row_push_failed',
        detail: `${row.dataSource ?? '(unknown)'} ${row.id}: ${row.error ?? '(no message recorded)'}`,
      })),
    });
  }

  /**
   * Post-push search-index kick: request pipeline sweeps of the `index.embed_*`
   * and `index.vector*` stages for exactly the entity types this push wrote, so
   * imported rows become searchable (embeddings + keyword tsvectors) with every
   * row's outcome recorded in `ci.pipeline_state`. Requested over pg-boss
   * ({@link SearchIndexBackfillRequestEvent}, consumed by the pipeline domain's
   * `SearchIndexSweepRequestListener`) rather than by injecting a service: the
   * module dependency would close the cycle maintenance → llm → tools → import,
   * and the queued job survives a process killed between the push completing
   * and the sweeps starting.
   *
   * `person` rides along whenever the entity lane resolved anything: pushed
   * people are raw `GraphIngestService` upserts that emit no `PersonCreatedEvent`,
   * so without the sweep they are never searchable. `entities.resolved` is the
   * CUMULATIVE count (prior attempts included) because a resumed push may be
   * re-running precisely because the attempt that resolved them died before
   * this kick.
   *
   * Fail-soft by design: the rows are safely in `ci.*` and the sweep is
   * idempotent, so a failure to enqueue the request must not fail — or retry —
   * the push stage. It is reported in the stage detail instead, and the missing
   * rows remain exactly what the next sweep (or a manual orchestrate) picks up.
   *
   * Scope caveat, deliberate: destination counts exist for THIS attempt only
   * (the ledger records that a row settled, not where it landed), so a resumed
   * push whose earlier attempt wrote rows and died before kicking requests only
   * what the resume itself wrote. Widening that would mean sweeping every type
   * on every resume; the un-swept remainder is what `/v1/ingest/finish` and the
   * CLI `backfill` command exist for.
   */
  private async kickSearchIndexBackfill(
    context: StageRunContext,
    counts: DestinationCounts,
    entitiesResolved: number,
  ): Promise<Record<string, unknown> | null> {
    const wrote = (Object.entries(counts) as Array<[Destination, number]>)
      .filter(([, count]) => count > 0)
      .map(([destination]) => destination);

    const entityTypes: string[] = [...backfillEntityTypesFor(wrote)];
    if (entitiesResolved > 0) {
      entityTypes.push('person');
    }

    if (entityTypes.length === 0) {
      return null;
    }

    try {
      await this.signals.send(
        SearchIndexBackfillRequestEvent,
        // userId scopes the pipeline sweeps the listener starts — they are
        // per-user by design, like everything on the ledger.
        { userId: context.userId, entityTypes, requestedBy: `import-run:${context.runId}` },
        { queue: SEARCH_INDEX_BACKFILL_QUEUE },
      );
      this.logger.log('Post-push search-index backfill requested', {
        runId: context.runId,
        entityTypes,
      });

      return { requested: entityTypes };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('Post-push search-index request failed; rows remain for the next sweep', {
        runId: context.runId,
        entityTypes,
        error: message,
      });

      return { requested: entityTypes, error: message };
    }
  }

  /**
   * Post-push GRAPH-EDGE kick: request pipeline sweeps of the `promote.edge_*`
   * legs for exactly the source tables this push wrote, so imported rows are
   * reachable in the graph rather than merely findable in search.
   *
   * ── Why it is a separate kick from the search one ──────────────────────────
   *
   * They answer different questions and they fail independently. Search asks
   * "can I find this row?" and is served by `ci_search.*`; the graph asks "what
   * is this row connected to?" and is served by `ci.relationships`, which the
   * traversal reads and nothing else writes but these legs. Until this existed,
   * a push kicked only the first, and the result was exactly what you would
   * predict: a corpus that was 100% searchable and 0.3% connected.
   *
   * The linkage columns the legs project from — `communications.from_entity_id`
   * / `to_entity_ids`, `content.event_id`, `events.location_entity_id` — are
   * written by THIS STAGE at ingest, not by a nightly linker. That is what makes
   * the kick worth having rather than redundant: the input is complete the
   * moment the push commits.
   *
   * ── Scope, and the empty case ──────────────────────────────────────────────
   *
   * {@link edgeProjectionSourcesFor} maps only the destinations the matrix has a
   * rule for, so a push that wrote nothing but browser activity requests
   * nothing — and requests nothing EXPLICITLY, by returning early, rather than
   * sending a scope-less payload that the listener would read as "every source".
   *
   * Same delivery and same failure policy as its sibling: over pg-boss (a direct
   * `PipelineDispatchService` injection would close the module cycle maintenance
   * → llm → tools → import, and the queued job survives a process killed between
   * the push committing and the sweep starting), and fail-soft — the rows are
   * safely in `ci.*` and the sweep is idempotent, so a failure to enqueue must
   * not fail or retry the push. It is reported in the stage detail instead, and
   * the hourly cadence on these legs picks up whatever the kick did not.
   */
  private async kickGraphEdgeProjection(
    context: StageRunContext,
    counts: DestinationCounts,
  ): Promise<Record<string, unknown> | null> {
    const wrote = (Object.entries(counts) as Array<[Destination, number]>)
      .filter(([, count]) => count > 0)
      .map(([destination]) => destination);

    const sources = edgeProjectionSourcesFor(wrote);

    if (sources.length === 0) {
      return null;
    }

    try {
      await this.signals.send(
        GraphEdgeBackfillRequestEvent,
        { userId: context.userId, sources, requestedBy: `import-run:${context.runId}` },
        { queue: GRAPH_EDGE_BACKFILL_QUEUE },
      );
      this.logger.log('Post-push graph-edge projection requested', {
        runId: context.runId,
        sources,
      });

      return { requested: sources };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('Post-push graph-edge request failed; edges remain for the next sweep', {
        runId: context.runId,
        sources,
        error: message,
      });

      return { requested: sources, error: message };
    }
  }

  /**
   * Post-push people pass: ask maintenance to create a stub Person (and its
   * identifier) for every participant this push's communications name that
   * the index does not know yet. Fail-soft like the sibling kicks — the rows
   * are in `ci.*`, the pass is idempotent, and an operator can still run it
   * by hand — so a failure to enqueue is reported in the stage detail, never
   * thrown.
   *
   * Only when communications were written: events carry their own people and
   * the other destinations name nobody. `singletonKey` collapses a burst of
   * pushes for one owner into one pass; the pass walks the whole corpus, so a
   * second one queued behind the first would only re-read what the first
   * already covered.
   */
  private async kickPersonStubs(
    context: StageRunContext,
    counts: DestinationCounts,
  ): Promise<Record<string, unknown> | null> {
    if ((counts.communications ?? 0) === 0) {
      return null;
    }

    try {
      await this.signals.send(
        PersonStubBackfillRequestEvent,
        { userId: context.userId, requestedBy: `import-run:${context.runId}` },
        { queue: PERSON_STUB_BACKFILL_QUEUE, singletonKey: `person-stubs:${context.userId}` },
      );
      this.logger.log('Post-push people-stub pass requested', {
        runId: context.runId,
        communications: counts.communications,
      });

      return { requested: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      this.logger.warn('Post-push people-stub request failed; people wait for the operator pass', {
        runId: context.runId,
        error: message,
      });

      return { requested: true, error: message };
    }
  }

  /**
   * Ask the pipeline to unfurl what this push just wrote. Fail-soft like the
   * two kicks above: the rows are in `ci.*`, the sweep is idempotent, and the
   * weekly cadence covers whatever a failed enqueue left behind.
   */
  private async kickUnfurlSweep(
    context: StageRunContext,
    counts: DestinationCounts,
    contentHandled: number,
  ): Promise<Record<string, unknown> | null> {
    // Handled, not written: a re-import of an archive dedups every row and
    // writes nothing, and that is precisely when someone pressing Sync expects
    // enrichment to catch up. The sweep costs one query when nothing is stale.
    if (contentHandled === 0) {
      return null;
    }

    try {
      await this.signals.send(
        UnfurlSweepRequestEvent,
        { userId: context.userId, requestedBy: `import-run:${context.runId}` },
        // One pending sweep per user at a time: a multi-part Takeout pushes in
        // several runs and each would otherwise queue its own identical sweep.
        { queue: UNFURL_SWEEP_QUEUE, singletonKey: `unfurl-sweep:${context.userId}` },
      );
      this.logger.log('Post-push unfurl sweep requested', { runId: context.runId, content: contentHandled });

      return { requested: true, content: contentHandled };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('Post-push unfurl request failed; previews wait for the scheduled sweep', {
        runId: context.runId,
        error: message,
      });

      return { requested: false, error: message };
    }
  }

  /**
   * Post-push location kick: tell the pipeline which stretch of time this run
   * brought locations for, so events that found none nearby when they were
   * estimated are looked at again.
   *
   * `enrich.estimate_location` gives a photo with no GPS the coordinate of the
   * nearest position or located event within a day. A photo with nothing that
   * close it records as answered (`no_donor_in_window`). Photos imported
   * before the location history that covers them would stay off the map for
   * good. The pipeline re-opens those answers near what this run wrote; this
   * only says what that was.
   *
   * Read back from the ledger, like {@link summarize}, rather than from this
   * attempt's counters: a push resumed after a crash wrote part of its
   * positions in the earlier attempt. The span has to cover those too.
   * Keyed on what the rows BECAME (a `position` row, or an `events` row with a
   * coordinate) and not on which datasource parsed them, so every location
   * importer is covered, today's and the next one.
   *
   * Only asked when something here could have written a location: this
   * attempt wrote positions or events, or an earlier attempt settled rows
   * (pushed, or failed after a partial write) whose destinations this one
   * cannot see. Fail-soft like the kicks above; the read is a push step and
   * fails the stage like any other.
   */
  private async kickLocationEstimateReopen(
    context: StageRunContext,
    counts: DestinationCounts,
    settledEarlier: number,
  ): Promise<Record<string, unknown> | null> {
    if ((counts.position ?? 0) === 0 && (counts.events ?? 0) === 0 && settledEarlier === 0) {
      return null;
    }

    const span = await this.retrying(context, 'reading when the pushed locations were', () =>
      this.locationSpan(context.runId),
    );

    if (span == null) {
      return null;
    }

    try {
      await this.signals.send(
        EstimateLocationReopenRequestEvent,
        { userId: context.userId, from: span.from, to: span.to, requestedBy: `import-run:${context.runId}` },
        // No singletonKey: two runs pushing at once carry two different spans,
        // and collapsing them would drop one.
        { queue: ESTIMATE_LOCATION_REOPEN_QUEUE },
      );
      this.logger.log('Post-push location-estimate re-open requested', { runId: context.runId, ...span });

      return { requested: span };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      this.logger.warn(
        'Post-push location-estimate request failed; unplaced events wait for a version bump',
        {
          runId: context.runId,
          error: message,
        },
      );

      return { requested: span, error: message };
    }
  }

  /**
   * The first and last instant of every location this run's push wrote, or
   * null when it wrote none. A location is a row that reached `position`, or
   * one that reached `events` carrying a coordinate: the two donors
   * `enrich.estimate_location` reads. The instant is the one the destination
   * row got (`toCanonical`'s `startTime`), in UTC to the microsecond.
   *
   * Only dated rows. An undated labeled place still reaches `events` with its
   * coordinate, but its `start_time` is the import moment, which says nothing
   * about when anyone was there. Counting it would stretch the span from the
   * real history to today and re-open the photos taken around the import
   * against a pin that was never a fix.
   *
   * A row that FAILED counts when it carries a coordinate. `pushed_ref` is
   * written only for pushed rows, yet a failed row may already have written
   * its located event before a later destination refused it (`events` comes
   * before `content` and `position` in {@link DESTINATION_ORDER}). A wider
   * span costs only a longer walk: the pipeline re-opens a row only when it
   * has a donor now.
   */
  private async locationSpan(runId: string): Promise<{ from: string; to: string } | null> {
    const [row] = await this.dataSource.query<Array<{ from: string | null; to: string | null }>>(
      `SELECT to_char(min(l.at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "from",
              to_char(max(l.at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "to"
         FROM (SELECT occurred_at AS at
                 FROM ci_import.staged_items
                WHERE run_id = $1::uuid
                  AND occurred_at IS NOT NULL
                  AND ((push_status = 'pushed'
                        AND (pushed_ref -> 'destinations' ? 'position'
                             OR (pushed_ref -> 'destinations' ? 'events'
                                 AND latitude IS NOT NULL
                                 AND longitude IS NOT NULL)))
                       OR (push_status = 'failed'
                           AND latitude IS NOT NULL
                           AND longitude IS NOT NULL))) l`,
      [runId],
    );

    if (row?.from == null || row.to == null) {
      return null;
    }

    return { from: row.from, to: row.to };
  }

  /**
   * Stop before the database volume runs out, rather than after.
   *
   * Returns the reading so the caller can report it. Throttled to
   * {@link SPACE_CHECK_INTERVAL_MS}: passing the previous reading in means a
   * mid-push call inside the window returns it unchanged instead of paying for
   * another `pg_database_size`. The first call of a stage always measures.
   *
   * A volume this process cannot see (`freeBytes: null` — the api and the
   * database in separate containers with no shared mount, and
   * `CI_IMPORT_DB_DATA_DIR` unset) is not treated as full: the push proceeds
   * and relies on {@link isOutOfDiskError} to turn the eventual write failure
   * into the same message. Guessing "full" from an unreadable probe would
   * refuse every import on the shipped topology.
   */
  private async assertDatabaseHasRoom(
    context: StageRunContext,
    previous?: DatabaseSpace,
  ): Promise<DatabaseSpace> {
    const now = Date.now();

    if (previous != null && now - this.lastSpaceCheck < SPACE_CHECK_INTERVAL_MS) {
      return previous;
    }

    this.lastSpaceCheck = now;

    const space = await readDatabaseSpace(this.dataSource);

    if (space.freeBytes != null && space.freeBytes < DATABASE_FREE_FLOOR_BYTES) {
      const error = new DatabaseVolumeFullError(
        space,
        `the push stops while at least ${DATABASE_FREE_FLOOR_BYTES / 1024 ** 3}GiB of headroom is ` +
          `required for the database to stay recoverable`,
      );

      this.logger.error(error, { runId: context.runId });

      throw error;
    }

    return space;
  }

  /**
   * Resolve every staged entity to a `ci.entities` row, and remember what it
   * became.
   *
   * Resolution goes through `GraphIngestService`, which upserts on
   * `(owner_user_id, entity_type, 'import:<sourceSystem>', uuidv5(key))` — so
   * this is cheap to repeat and safe to resume: the second run of a stage that
   * died halfway re-resolves the entities it already did and gets the same ids
   * back. It also indexes each entity's emails and phones into
   * `ci.entity_identifiers`, which is how a person imported from one export is
   * later matched to the same person in another.
   *
   * Only an entity with neither a handle nor a name is SKIPPED — there is
   * nothing to key it on, so every run would mint another row for it.
   *
   * Batched deliberately: `ingest` resolves a whole array in a bounded number of
   * statements, and entity counts here are small next to item counts (82 against
   * 10,808 in a real Amazon archive), so one call covers the run.
   */
  private async pushEntities(
    context: StageRunContext,
    trustMode: TrustMode,
    selfEntityId: string | null,
  ): Promise<{ resolved: number; skipped: number; unresolved: number; failed: number; forgotten: number }> {
    // Outcomes and mappings are collected as the pass goes and written as two
    // set-based statements (`flush`), where there used to be two single-row
    // statements per entity — an archive stages five figures of them. Both
    // writes are by row id and idempotent, so a flush is safe to repeat across
    // a database restart (see `retrying`), and one that never happens leaves
    // every row pending for the next attempt, which re-resolves them.
    const outcomes: EntityOutcome[] = [];
    const mappings: EntityMapping[] = [];
    const mark = (stagedEntityId: string, status: EntityOutcome['status'], error: string | null): void => {
      outcomes.push({ stagedEntityId, status, error });
    };

    const map = (stagedEntityId: string, serverEntityId: string): void => {
      mappings.push({ stagedEntityId, serverEntityId });
    };

    const flush = async (): Promise<void> => {
      // Taken out before the retry loop, so a repeated attempt writes the same rows.
      const pendingMappings = mappings.splice(0);
      const pendingOutcomes = outcomes.splice(0);

      await this.retrying(context, 'recording entity mappings', () =>
        this.recordEntityMappings(context.userId, pendingMappings),
      );
      await this.retrying(context, 'recording entity outcomes', () => this.markEntities(pendingOutcomes));
    };

    await this.retrying(context, 'recording progress', () =>
      context.progress({ processed: 0, total: null, phase: 'resolving people' }),
    );

    const staged = await this.retrying(context, 'reading the staged entities', () =>
      this.dataSource.query<StagedEntity[]>(
        `SELECT id, run_id AS "runId", user_id AS "userId", type, name, metadata,
                identity_key AS "identityKey", data_source AS "dataSource",
                legacy_identity_key AS "legacyIdentityKey", accumulate
           FROM ci_import.staged_entities
          WHERE run_id = $1::uuid AND push_status = 'pending'
          ORDER BY id`,
        [context.runId],
      ),
    );

    // Fail-safe to "nobody is the owner" — but not when the reason is that the
    // database was away. Swallowing THAT would mint the owner's own contact
    // card as a stranger for the rest of this run, which no retry undoes.
    const identity = await this.retrying(context, 'reading the owner identity', () =>
      readSelfIdentity(this.dataSource, context.userId).catch((err: unknown): SelfIdentity => {
        if (isTransientDatabaseError(err)) {
          throw err;
        }

        return { names: [], email: null, phones: [] };
      }),
    );
    // The addresses the owner's own Sent mail in this run went out from. Fail-safe
    // to none, as the identity above is: they only add owner addresses.
    const sentFrom = await this.retrying(context, 'reading the owner’s sent addresses', () =>
      readSentLabelSenders(this.dataSource, context.runId).catch((err: unknown): string[] => {
        if (isTransientDatabaseError(err)) {
          throw err;
        }

        return [];
      }),
    );
    identity.emails = [...new Set([...(identity.emails ?? []), ...sentFrom])];

    // Several staged rows can share a natural key — the same artist reached by
    // two parsers in one archive — so the key maps to a LIST. Ingest is given
    // each key once, and every staged row holding it gets the resulting id.
    const byKey = new Map<string, StagedEntity[]>();
    const inputs: GraphEntityInputDto[] = [];
    let skipped = 0;
    let unresolved = 0;
    let resolved = 0;

    for (const row of staged) {
      // Bookkeeping types never reach the graph — see isGraphExcluded. This is
      // a DELIBERATE exclusion, not a gap: gmail stages an `email_thread` entity
      // per thread, so a plain email import would report `skipped` on every
      // single run if this counted the same as `unresolved` below. Marked
      // `skipped` rather than left pending so the row reaches a terminal state
      // and a resumed push does not reconsider it.
      if (isGraphExcluded(row)) {
        skipped += 1;
        mark(row.id, 'skipped', null);
        continue;
      }

      const input = toGraphEntity(row);

      if (input == null) {
        // No handle AND no name — nothing about this row will ever have a
        // stable key, so it can never resolve on a later attempt either. This
        // one IS a gap: something the run was handed never made it into the
        // graph, and `unresolved` is what rolls the run up to `partial` for it.
        skipped += 1;
        unresolved += 1;
        mark(row.id, 'skipped', UNRESOLVED_ENTITY_REASON);
        continue;
      }

      // Owner-representing contacts map onto the self Person instead of minting
      // a duplicate "bennett" / email-as-name stub.
      if (
        selfEntityId != null &&
        input.entityType === 'Person' &&
        this.isOwnerContactInput(identity, input, trustMode)
      ) {
        map(row.id, selfEntityId);
        mark(row.id, 'pushed', null);
        resolved += 1;
        continue;
      }

      const sharing = byKey.get(input.key);

      if (sharing) {
        sharing.push(row);
        continue;
      }

      byKey.set(input.key, [row]);
      inputs.push(input);
    }

    if (inputs.length === 0) {
      this.logger.log('Resolved staged entities', {
        runId: context.runId,
        resolved,
        skipped,
        unresolved,
        failed: 0,
      });
      await flush();

      return { resolved, skipped, unresolved, failed: 0, forgotten: 0 };
    }

    await this.moveLegacyKeys(context, inputs, byKey);
    await this.repairTruncatedPhoneKeys(context, inputs, byKey);

    // After the moves, so that somebody who was there under an old key still is.
    const forgottenKeys = await this.retrying(context, 'looking for people the owner asked to forget', () =>
      this.forgottenPeople(context, inputs, byKey),
    );
    let forgotten = 0;

    for (const key of forgottenKeys) {
      for (const row of byKey.get(key) ?? []) {
        map(row.id, NOBODY_ENTITY_ID);
        mark(row.id, 'skipped', FORGOTTEN_PERSON_REASON);
        skipped += 1;
        forgotten += 1;
      }

      byKey.delete(key);
    }

    // Keys ingest refused for a reason that was about the ENTITY. The rest of
    // what ingest does not echo back — the database being away — is never
    // recorded here: a database that was not ready is waited out and the open
    // entities re-sent; one that crashed under the batch fails the stage.
    const refused = new Map<string, string>();

    const operation = `resolving ${inputs.length} staged entities`;

    await this.retrying(context, operation, async () => {
      // Each attempt sends only what is still open, so a retry after a partial
      // success does not re-resolve (and re-count) the entities it already has.
      const open = inputs.filter((input) => byKey.has(input.key) && !refused.has(input.key));
      const result = await this.graph.ingest(
        { userId: context.userId },
        { entities: open, relationships: [] },
      );

      for (const mapping of result.entities) {
        for (const row of byKey.get(mapping.key) ?? []) {
          map(row.id, mapping.entityId);
          mark(row.id, 'pushed', null);
          resolved += 1;
        }

        byKey.delete(mapping.key);
      }

      // Whatever ingest did not echo back failed. Ingest reports each failure as
      // `entity <key>: <message>`, so each row is given ITS OWN entry. It used to
      // get the whole list joined: a batch-level failure yields one entry per
      // input, so a 4,873-entity Takeout push wrote a ~500KB reason into every
      // failed row and every log line below — quadratic in the batch, 552MB of
      // log, and a worker that died mid-loop with the run stuck at 'running'.
      const reasonByKey = entityErrorsByKey(result.errors);
      const messageByKey = entityErrorMessagesByKey(result.errors);
      const fallback = boundedReason(
        result.errors.length > 0 ? result.errors[0] : 'entity not resolved by graph ingest',
      );
      const openKeys = new Set(open.map((input) => input.key));
      const fallbackMessage =
        result.errors.length > 0
          ? entityErrorMessage(result.errors[0], openKeys)
          : 'entity not resolved by graph ingest';
      let notReady: string | null = null;
      let crashed: string | null = null;

      for (const input of open) {
        if (!byKey.has(input.key)) {
          continue;
        }

        const reason = reasonByKey.get(input.key) ?? fallback;
        const message = messageByKey.get(input.key) ?? fallbackMessage;

        // Ingest catches a batch-level failure and reports it per entity as
        // TEXT, so the error object — and its SQLSTATE — is gone by the time it
        // gets here. The wording is all that is left to tell "the database was
        // restarting" from "this entity cannot be written", and only the second
        // belongs in the ledger.
        //
        // The MESSAGE half only. The key is the entity's handle or name — data
        // — and a contact keyed `contact:EPIPE Crew` would otherwise read as a
        // socket error and be retried until the stage failed over a refusal
        // that had nothing to do with the database.
        switch (classifyDatabaseMessage(message)) {
          case 'crashed':
            crashed ??= message;
            break;
          case 'not_ready':
            notReady ??= reason;
            break;
          default:
            refused.set(input.key, reason);
        }
      }

      // The database went down with the batch in flight — and the batch may be
      // what took it down. Never re-sent: `retrying` fails the stage with it.
      // (Checked first: a batch that met both was in flight for the crash.)
      if (crashed != null) {
        throw new DatabaseCrashedError(operation, new Error(crashed));
      }

      // It never took the batch. Waited out, and only the open entities re-sent.
      if (notReady != null) {
        throw new DatabaseNotReadyError(notReady);
      }
    });

    let failed = 0;

    for (const [key, reason] of refused) {
      for (const row of byKey.get(key) ?? []) {
        mark(row.id, 'failed', reason);
        failed += 1;

        // Logged, not just recorded: an entity that will not resolve costs every
        // record that names it its participants, so it is worth seeing in the
        // log rather than only in a column someone has to go looking for.
        this.logger.warn('Staged entity failed to resolve; continuing', {
          runId: context.runId,
          stagedEntityId: row.id,
          identityKey: row.identityKey,
          error: reason,
        });
      }
    }

    await flush();

    this.logger.log('Resolved staged entities', {
      runId: context.runId,
      resolved,
      skipped,
      unresolved,
      failed,
    });

    return { resolved, skipped, unresolved, failed, forgotten };
  }

  /**
   * The people of this run that must not be created again, by key: the owner asked
   * `memory.forget` to erase them, and a message, a call or a synced file still
   * names them.
   *
   * An address book the owner imports is left as it is. That adds everybody in it
   * on purpose, the way adding one of them by hand does. An address book that a
   * connected account sends by itself is not on purpose.
   */
  private async forgottenPeople(
    context: StageRunContext,
    inputs: GraphEntityInputDto[],
    byKey: Map<string, StagedEntity[]>,
  ): Promise<string[]> {
    const forgotten = await this.graph.findForgottenPeople({ userId: context.userId }, inputs);

    if (forgotten.size === 0) {
      return [];
    }

    const [run] = await this.dataSource.query<Array<{ source: ImportRunSource }>>(
      `SELECT source FROM ci_import.import_runs WHERE id = $1::uuid`,
      [context.runId],
    );

    return [...forgotten].filter(
      (key) => run?.source === 'connections' || !byKey.get(key)?.some(isAddressBookEntry),
    );
  }

  /**
   * Move the `ci.entities` rows minted under contacts' OLD keys onto their new
   * ones, before ingest looks them up.
   *
   * The re-key half of `entityIdentityKey` passing over shared handles: a
   * contact whose smallest handle was an office line or a fax now resolves
   * under another key, and ingest finds rows by key alone, so without this
   * every such contact would be minted a second time beside its old row on the
   * next import of the same export. Moving the row keeps its id, and the
   * ingest right after rewrites it with what the card now says — which is also
   * what takes the other colleagues' names off a Person that had collapsed
   * several of them. See `push/legacyKeys.ts` for who inherits a row.
   *
   * Idempotent: a row moves only while it still sits on the old key and the
   * new one is free, so a retried push, or the next import, finds nothing left
   * to do.
   */
  private async moveLegacyKeys(
    context: StageRunContext,
    inputs: GraphEntityInputDto[],
    byKey: Map<string, StagedEntity[]>,
  ): Promise<void> {
    const claims = legacyKeyClaims(inputs.map((input) => ({ input, rows: byKey.get(input.key) ?? [] })));

    if (claims.length === 0) {
      return;
    }

    const scope = { userId: context.userId };
    const found = await this.retrying(context, 'reading entities under their old keys', () =>
      this.graph.findImportedEntities(scope, claimedCoordinates(claims)),
    );
    const plan = planLegacyKeyMoves(claims, found);
    const moved =
      plan.moves.length > 0
        ? await this.retrying(context, 'moving entities onto their new keys', () =>
            this.graph.rekeyImportedEntities(scope, plan.moves),
          )
        : [];

    this.logger.log('Moved entities onto their new keys', {
      runId: context.runId,
      claimed: claims.length,
      moved: moved.length,
      kept: plan.kept,
      // Rows merged into a collapsed Person that were a colleague, not its
      // heir: the reset dropped their values, and the merges still stand.
      mergesOfSomeoneElse: moved.reduce((count, move) => count + (move.dropMergedFrom?.length ?? 0), 0),
    });
  }

  /**
   * Undo what a contact's TRUNCATED phone key had reached, now that its row
   * sits under the card's own key — see `push/truncatedPhoneKeys.ts`.
   *
   * `moveLegacyKeys` just above put the row there. This is the half a key moved
   * by the phone-extension fix needs and one moved by shared handles does not:
   * a shared line is somebody's real number, while `(212) 555-0147;229` keyed as
   * `5550147229` belongs to nobody on the card — and its identifier, self claim
   * and every call matched to it came along with the row.
   *
   * Best effort. A failure that is about the rows rather than the database is
   * logged and the push goes on, the row keeping what it had, as before this
   * existed. A database that is away fails here the way it would fail the
   * ingest a line later.
   */
  private async repairTruncatedPhoneKeys(
    context: StageRunContext,
    inputs: GraphEntityInputDto[],
    byKey: Map<string, StagedEntity[]>,
  ): Promise<void> {
    const repairs: TruncatedPhoneRepair[] = [];

    for (const input of inputs) {
      if (input.entityType !== 'Person') {
        continue;
      }

      for (const row of byKey.get(input.key) ?? []) {
        // A row of another source riding on this input names a coordinate the
        // ingest never looks at — the rule `legacyKeyClaims` applies too.
        if ((row.dataSource ?? 'unknown') !== input.sourceSystem) {
          continue;
        }

        const proof = truncatedPhoneKeyFor(row);

        if (proof != null) {
          repairs.push({ input, stagedType: row.type, dataSource: row.dataSource, proof });
        }
      }
    }

    if (repairs.length === 0) {
      return;
    }

    try {
      const result = await this.retrying(context, 'undoing what truncated phone keys reached', () =>
        repairTruncatedPhoneKeys(this.dataSource, context, repairs),
      );

      this.logger.log('Undid what truncated phone keys had reached', {
        runId: context.runId,
        candidates: repairs.length,
        repaired: result.repaired.length,
        repairedEntityIds: result.repaired,
        skipped: result.skipped,
        rewritten: result.rewritten,
        identifiersDeleted: result.identifiersDeleted,
        selfClaimsDeleted: result.selfClaimsDeleted,
        linksWithdrawn: result.linksWithdrawn,
        edgesDeleted: result.edgesDeleted,
        freedIdentifiersIndexed: result.freedIdentifiersIndexed,
      });
    } catch (err) {
      // Every verdict class (not ready, unavailable, crashed) and every coded
      // absence: the database being away is the stage's to handle, not ours.
      if (isTransientDatabaseError(err)) {
        throw err;
      }

      this.logger.warn('Could not undo what truncated phone keys had reached; the rows keep it', {
        runId: context.runId,
        candidates: repairs.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Where each staged entity went, for a whole pass at once. `ON CONFLICT`
   * cannot touch one row twice in a statement, so the last mapping offered for
   * a row is the one written.
   */
  private async recordEntityMappings(userId: string, mappings: EntityMapping[]): Promise<void> {
    const latest = new Map(mappings.map((mapping) => [mapping.stagedEntityId, mapping.serverEntityId]));

    if (latest.size === 0) {
      return;
    }

    await this.dataSource.query(
      `INSERT INTO ci_import.entity_mappings (staged_entity_id, user_id, server_entity_id)
       SELECT t.staged_entity_id, $2::uuid, t.server_entity_id
         FROM unnest($1::uuid[], $3::uuid[]) AS t(staged_entity_id, server_entity_id)
       ON CONFLICT (staged_entity_id) DO UPDATE
            SET server_entity_id = EXCLUDED.server_entity_id, synced_at = now()`,
      [[...latest.keys()], userId, [...latest.values()]],
    );
  }

  /** Each staged entity's outcome, for a whole pass at once; the last outcome offered for a row wins. */
  private async markEntities(outcomes: EntityOutcome[]): Promise<void> {
    const latest = new Map(outcomes.map((outcome) => [outcome.stagedEntityId, outcome]));

    if (latest.size === 0) {
      return;
    }

    const rows = [...latest.values()];

    await this.dataSource.query(
      `UPDATE ci_import.staged_entities AS se
          SET push_status = t.status,
              push_error = t.error,
              pushed_at = CASE WHEN t.status = 'pushed' THEN now() END
         FROM unnest($1::uuid[], $2::text[], $3::text[]) AS t(id, status, error)
        WHERE se.id = t.id`,
      [rows.map((row) => row.stagedEntityId), rows.map((row) => row.status), rows.map((row) => row.error)],
    );
  }

  /**
   * WHERE each receipt in a batch happened, as a `ci.entities` Location id.
   *
   * `ci.receipts.place_entity_id` was populated by NO import path — the column
   * that makes a purchase mappable, and the `place_prior` rung
   * `ObjectResolutionService` leans on, were both dead for imported data. It is
   * resolved the two ways a record can state a place, in the order of how much
   * the parser committed to:
   *
   *   1. a STAGED EDGE naming a place entity (relations in
   *      {@link PLACE_RELATIONS}) — read through `ci_import.entity_mappings`,
   *      the same join `resolveCorrespondents` uses for a message's from/to, so
   *      a place the parser already staged needs nothing new;
   *   2. failing that, the record's own `locationName` (the allow-listed
   *      `Location`/`Place`/`Venue`/`Address` metadata keys — see
   *      `canonical.locationNameFor`), resolved-or-created through
   *      `GraphIngestService` under the SAME natural key a staged `place`
   *      entity would have taken ({@link placeKeyFor}), so the two can never
   *      become two nodes for one location.
   *
   * ONE `ingest` call for the whole batch, and none at all when nothing in it
   * names a place — which today is the common case: no commerce parser states
   * an address yet, so this fires for a receipt whose source does (and every
   * one that later does costs nothing more to wire).
   *
   * A place the parser staged and the owner deleted after the run resolved it is not
   * looked up again by name. The receipt is written without a place, so Retry does
   * not bring back what the owner deleted.
   *
   * A failure to resolve is not a failure to import: the receipt is written
   * without a place, which is what it had before — for a refusal about the
   * place itself, and never for the database being away. `ingest` catches a
   * batch-level failure and reports it per entity as text (`entity <key>:
   * <message>`), so a crash met by this lookup arrives as data, not as a throw,
   * and reading only `entities` would carry on to `upsertFromExtraction`, meet
   * the recovering server there (57P03, "not ready"), wait, and resend the
   * whole group — this lookup included — crashing the database again for the
   * whole retry budget. So the errors are read the way the entity lane reads
   * its own: a crash fails the stage without a resend, a server that was not
   * ready is waited out and the group sent again
   * ({@link throwIfIngestFoundDatabaseAway}).
   */
  private async receiptPlacesFor(
    ctx: { userId: string; importRunId?: string },
    rows: ReadonlyArray<{ record: CanonicalRecord; participants: Map<string, string[]> }>,
  ): Promise<ReceiptEntityLinks[]> {
    const links: ReceiptEntityLinks[] = rows.map(() => ({}));
    // key -> the row indices waiting on it, so one name is ingested once.
    const pending = new Map<string, { name: string; sourceSystem: string; indices: number[] }>();

    rows.forEach(({ record, participants }, index) => {
      for (const relation of PLACE_RELATIONS) {
        const [staged] = participants.get(relation) ?? [];

        if (staged) {
          links[index] = { placeEntityId: staged };

          return;
        }
      }

      // The run staged a place and the owner has deleted it since. The receipt goes
      // without one rather than making the place again from its own location name.
      if (PLACE_RELATIONS.some((relation) => participants.has(deletedLinkKey(relation)))) {
        return;
      }

      const name = record.locationName;

      if (!name) {
        return;
      }

      const key = placeKeyFor(name);

      if (!key) {
        return;
      }

      const waiting = pending.get(key);

      if (waiting) {
        waiting.indices.push(index);
      } else {
        pending.set(key, { name, sourceSystem: record.sourceSystem, indices: [index] });
      }
    });

    if (pending.size === 0) {
      return links;
    }

    const result = await this.graph.ingest(
      { userId: ctx.userId },
      {
        entities: [...pending].map(([key, { name, sourceSystem }]) => ({
          key,
          entityType: PLACE_ENTITY_TYPE,
          name,
          sourceSystem,
        })),
        relationships: [],
      },
    );

    // Before anything is read from the result: a batch that met the database
    // going away resolved nothing, and carrying on would send the very next
    // statement (the receipt write) into a server that is still recovering.
    throwIfIngestFoundDatabaseAway(
      `resolving ${pending.size} receipt place(s)`,
      result.errors,
      new Set(pending.keys()),
    );

    for (const mapping of result.entities) {
      for (const index of pending.get(mapping.key)?.indices ?? []) {
        links[index] = { placeEntityId: mapping.entityId };
      }
    }

    return links;
  }

  /**
   * The same lookup for a whole batch, in ONE query.
   *
   * Asked per row, this was the first of the three round trips every staged row
   * cost — 704,226 of them on the import that prompted the change. Rows with no
   * edges are simply absent from the result map, which callers read as an empty
   * Map, so the query returns only what exists rather than one row per id.
   */
  private async participantsForMany(
    stagedItemIds: readonly string[],
    runId?: string,
  ): Promise<Map<string, Map<string, string[]>>> {
    const byItem = new Map<string, Map<string, string[]>>();

    if (stagedItemIds.length === 0) {
      return byItem;
    }

    const rows = await this.dataSource.query<
      Array<{
        item_id: string;
        relation: string | null;
        server_entity_id: string;
        owner_id: string;
        depicts?: boolean;
      }>
    >(
      `SELECT r.item_id, r.relation, m.server_entity_id, m.user_id AS owner_id,
              (r.relation = 'includes' AND s.type = 'person') AS depicts
         FROM ci_import.staged_relationships r
         JOIN ci_import.entity_mappings m ON m.staged_entity_id = r.entity_id
         JOIN ci_import.staged_entities s ON s.id = r.entity_id
        WHERE r.item_id = ANY($1::uuid[])`,
      [stagedItemIds],
    );
    const live = await this.mappedEntitiesStillThere(rows);
    let leftOut = 0;

    for (const row of rows) {
      let relations: string[];

      if (live.has(`${row.owner_id}:${row.server_entity_id}`)) {
        relations = [row.relation ?? 'participant', ...(row.depicts ? [DEPICTED_PEOPLE] : [])];
      } else {
        leftOut += 1;
        // A deleted sender or place is kept apart rather than dropped. The message
        // still reads as sent by somebody (DELETED_SENDER) and the receipt does not
        // make the place again from its name (receiptPlacesFor).
        relations =
          row.relation != null && (row.relation === 'from' || PLACE_RELATIONS.includes(row.relation))
            ? [deletedLinkKey(row.relation)]
            : [];
      }

      if (relations.length === 0) {
        continue;
      }

      let byRelation = byItem.get(row.item_id);

      if (!byRelation) {
        byRelation = new Map<string, string[]>();
        byItem.set(row.item_id, byRelation);
      }

      for (const relation of relations) {
        const existing = byRelation.get(relation);

        if (existing) {
          existing.push(row.server_entity_id);
        } else {
          byRelation.set(relation, [row.server_entity_id]);
        }
      }
    }

    if (leftOut > 0) {
      this.logger.log('Left out links to people or places that were deleted or forgotten', {
        runId,
        links: leftOut,
      });
    }

    return byItem;
  }

  /**
   * The mapped entities that are still rows of their owner, as `owner:entity` keys.
   *
   * A forgotten person's mapping names no row ({@link NOBODY_ENTITY_ID}), and any
   * mapping can outlive the row it names. Deleting a person or place from its page
   * (`PersonService.remove`, `PlaceService.remove`) leaves the run's mapping behind.
   * Only the permanent purge (`purgeGraphEntities`) takes it back. The delete can come
   * while the push runs on or before Retry re-sends the rows an earlier attempt could
   * not write (Retry re-resolves only the entities that failed). The services take
   * only the owner's own rows as a sender, recipient, participant or place
   * (`refuseForeignLinks`), so a record that still named the deleted row was refused
   * on every retry.
   *
   * The test is that check's own: the row exists and is the owner's. A person who was
   * merged into another one or archived still has a row, so the link to it stays as before.
   * The owner is the mapping's `user_id`, which {@link recordEntityMappings} writes as the
   * run's user, so it is the account the push writes for.
   *
   * Read in a statement of its own so the participant query is left as it was. That
   * query has no ORDER BY, so recipients come in whatever order Postgres returns the
   * edges. This lookup does not change that.
   */
  private async mappedEntitiesStillThere(
    rows: ReadonlyArray<{ server_entity_id: string; owner_id: string }>,
  ): Promise<Set<string>> {
    const pairs = [...new Map(rows.map((row) => [`${row.owner_id}:${row.server_entity_id}`, row])).values()];

    if (pairs.length === 0) {
      return new Set();
    }

    const found = await this.dataSource.query<Array<{ entity_id: string; owner_id: string }>>(
      `SELECT t.entity_id::text AS entity_id, t.owner_id::text AS owner_id
         FROM unnest($1::uuid[], $2::uuid[]) AS t(entity_id, owner_id)
        WHERE EXISTS (SELECT 1 FROM ci.entities e
                       WHERE e.entity_id = t.entity_id AND e.owner_user_id = t.owner_id)`,
      [pairs.map((row) => row.server_entity_id), pairs.map((row) => row.owner_id)],
    );

    return new Set(found.map((row) => `${row.owner_id}:${row.entity_id}`));
  }

  private async pendingCount(runId: string): Promise<number> {
    const [{ count }] = await this.dataSource.query<Array<{ count: string }>>(
      `SELECT count(*) FROM ci_import.staged_items
        WHERE run_id = $1::uuid AND push_status = 'pending'`,
      [runId],
    );

    return Number(count);
  }

  /**
   * The unresolved entities, named — reason, data sources, and enough of each
   * record to go and look at it.
   *
   * The reason was always recorded; it was never reachable. `push_error` on a
   * `staged_entities` row is excellent prose — "no stable name or handle to
   * resolve by" says exactly what happened and implies what to do about it —
   * and the only way to read it was to write the join against `import_runs` by
   * hand. What the run surfaced instead was the word `partial` and a count of
   * skipped groups that lumped this together with the `email_thread` exclusions
   * a gmail import produces by design.
   *
   * Read from the ledger rather than from this attempt's counters for the same
   * reason {@link settledCounts} is: on a resumed push the rows in question were
   * settled by the attempt that died, and in-process counters would report none
   * of them.
   *
   * `examples` are drawn from the staged metadata — the FILE a record came from
   * is what makes it findable in the export, and these rows have no name by
   * definition. Bounded: a corpus that unresolves ten thousand rows is a bug to
   * be counted, not a list to be pasted into a JSONB column.
   */
  private async unresolvedEntityReport(runId: string): Promise<UnresolvedEntityReport> {
    const [sources, samples] = await Promise.all([
      this.dataSource.query<Array<{ dataSource: string | null; count: string }>>(
        `SELECT data_source AS "dataSource", count(*) AS count
           FROM ci_import.staged_entities
          WHERE run_id = $1::uuid AND push_status = 'skipped' AND push_error = $2
          GROUP BY data_source
          ORDER BY count(*) DESC`,
        [runId, UNRESOLVED_ENTITY_REASON],
      ),
      this.dataSource.query<
        Array<{ id: string; dataSource: string | null; metadata: Record<string, unknown> | null }>
      >(
        `SELECT id, data_source AS "dataSource", metadata
           FROM ci_import.staged_entities
          WHERE run_id = $1::uuid AND push_status = 'skipped' AND push_error = $2
          ORDER BY id
          LIMIT $3`,
        [runId, UNRESOLVED_ENTITY_REASON, UNRESOLVED_EXAMPLE_LIMIT],
      ),
    ]);

    const bySource: Record<string, number> = {};
    let count = 0;

    for (const row of sources) {
      const rows = Number(row.count);
      bySource[row.dataSource ?? 'unknown'] = rows;
      count += rows;
    }

    return {
      reason: UNRESOLVED_ENTITY_SLUG,
      message: UNRESOLVED_ENTITY_REASON,
      count,
      sources: bySource,
      examples: samples.map((row) => describeUnresolved(row)),
    };
  }

  /**
   * What earlier attempts of this stage settled, straight from the ledger.
   *
   * A resumed or retried push seeds its counters here rather than at zero, so
   * `processed` and `total` describe the RUN, not the attempt: a push killed at
   * 50k/305k resumes at 50k/305k instead of restarting the arithmetic against
   * the 255k remainder. On a first attempt every count is zero.
   */
  private async settledCounts(runId: string): Promise<{
    items: { pushed: number; deduped: number; failed: number };
    entities: { resolved: number; skipped: number; unresolved: number; failed: number; forgotten: number };
  }> {
    const rows = await this.dataSource.query<
      Array<{ kind: string; status: string; reason: string | null; count: string }>
    >(
      `SELECT 'item' AS kind, push_status AS status, NULL::text AS reason, count(*) AS count
         FROM ci_import.staged_items
        WHERE run_id = $1::uuid AND push_status <> 'pending'
        GROUP BY push_status
       UNION ALL
       -- push_error joins the group so a resumed push can still tell a
       -- bookkeeping-type exclusion apart from a genuinely unresolved entity,
       -- among rows an EARLIER attempt already settled (see
       -- UNRESOLVED_ENTITY_REASON). skipped sums across every reason either way.
       SELECT 'entity' AS kind, push_status AS status, push_error AS reason, count(*) AS count
         FROM ci_import.staged_entities
        WHERE run_id = $1::uuid AND push_status <> 'pending'
        GROUP BY push_status, push_error`,
      [runId],
    );

    const items = { pushed: 0, deduped: 0, failed: 0 };
    const entities = { resolved: 0, skipped: 0, unresolved: 0, failed: 0, forgotten: 0 };

    for (const row of rows) {
      const count = Number(row.count);

      if (row.kind === 'item') {
        if (row.status === 'pushed') {
          items.pushed += count;
        } else if (row.status === 'skipped') {
          items.deduped += count;
        } else if (row.status === 'failed') {
          items.failed += count;
        }
      } else {
        if (row.status === 'pushed') {
          entities.resolved += count;
        } else if (row.status === 'skipped') {
          entities.skipped += count;

          if (row.reason === UNRESOLVED_ENTITY_REASON) {
            entities.unresolved += count;
          } else if (row.reason === FORGOTTEN_PERSON_REASON) {
            entities.forgotten += count;
          }
        } else if (row.status === 'failed') {
          entities.failed += count;
        }
      }
    }

    return { items, entities };
  }

  /**
   * The next slice of unpushed rows.
   *
   * Ordered by id, which is a v7 uuid — so this walks the run in the order the
   * parser staged it, and a record's participants and its edges stay near each
   * other rather than being scattered across batches.
   */
  /**
   * The next rows to push, each carrying its run's `origin_platform` — the
   * platform a connection fetched the run's bytes from, if one did (see
   * `withOrigin`). Read with the batch rather than in a query of its
   * own so it shares the batch read's retry and adds no round trip.
   */
  private async nextBatch(runId: string): Promise<Array<StagedItem & RunOrigin>> {
    return this.dataSource.query<Array<StagedItem & RunOrigin>>(
      `SELECT ${STAGED_ITEM_COLUMNS},
              (SELECT r.origin_platform FROM ci_import.import_runs r
                WHERE r.id = staged_items.run_id) AS "originPlatform",
              (SELECT r.origin_connection_id FROM ci_import.import_runs r
                WHERE r.id = staged_items.run_id) AS "originConnectionId"
         FROM ci_import.staged_items
        WHERE run_id = $1::uuid AND push_status = 'pending'
        ORDER BY id
        LIMIT $2`,
      [runId, PUSH_BATCH],
    );
  }

  /**
   * Re-file, under today's rule, the rows an EARLIER attempt of this push
   * routed nowhere.
   *
   * Before {@link REPRESENTED_ELSEWHERE_REASON} existed every routed-nowhere row
   * was written as {@link NO_DESTINATION_REASON}, so a run pushed then carries
   * its contact cards as a gap for good. A push that runs again over such a run
   * — `retryFailedPush` re-driving its failed rows, or a resume — settles only
   * `pending` rows, and would summarize those old ones unchanged: the run would
   * come back from its retry still reporting 341 "lost" contact cards beside
   * the 337 Persons it resolved.
   *
   * So the rows are re-decided here, from what they are, by the same
   * `destinationsFor` + `isRepresentedElsewhere` the batch path uses. Only the
   * reason moves — the row stays `skipped` and keeps its settle time — and only
   * for rows that still route nowhere; one whose routing has changed since is
   * left alone, because re-pushing it is a different decision from re-filing
   * it. Keyset-paged by id so a run of any size is read a batch at a time, and
   * cheap in practice: only rows already filed as unrouted are read.
   */
  private async refileUnrouted(context: StageRunContext): Promise<number> {
    let after = '00000000-0000-0000-0000-000000000000';
    let refiled = 0;

    for (;;) {
      const cursor = after;
      const rows = await this.retrying(context, 'reading rows an earlier push routed nowhere', () =>
        this.dataSource.query<StagedItem[]>(
          `SELECT ${STAGED_ITEM_COLUMNS}
             FROM ci_import.staged_items
            WHERE run_id = $1::uuid AND push_status = 'skipped' AND push_error = $2::text
              AND id > $3::uuid
            ORDER BY id
            LIMIT $4`,
          [context.runId, NO_DESTINATION_REASON, cursor, PUSH_BATCH],
        ),
      );

      if (rows.length === 0) {
        break;
      }

      after = rows[rows.length - 1].id;

      const elsewhere = rows
        .filter((row) => {
          const record = toCanonical(row);

          return destinationsFor(record).length === 0 && isRepresentedElsewhere(record);
        })
        .map((row) => row.id);

      if (elsewhere.length > 0) {
        await this.retrying(context, 'refiling rows carried elsewhere', () =>
          this.dataSource.query(
            `UPDATE ci_import.staged_items
                SET push_error = $2::text
              WHERE id = ANY($1::uuid[]) AND push_status = 'skipped'`,
            [elsewhere, REPRESENTED_ELSEWHERE_REASON],
          ),
        );
        refiled += elsewhere.length;
      }

      if (rows.length < PUSH_BATCH) {
        break;
      }
    }

    return refiled;
  }

  /**
   * Whether the owner has an address Memory knows, the account's or one on their
   * own Person: the only way a mail's sender maps to the owner. Without one,
   * {@link directionAfterSender} must not read a relayed mail as somebody
   * else's, since the owner's own would read so too. Fail-safe to `false`, as
   * the owner reads in `pushEntities` are, except while the database is away.
   */
  private async resolveOwnerAddressKnown(context: StageRunContext): Promise<boolean> {
    return this.retrying(context, 'reading the owner’s addresses', () =>
      readSelfIdentity(this.dataSource, context.userId).then(hasOwnerAddress, (err: unknown) => {
        if (isTransientDatabaseError(err)) {
          throw err;
        }

        return false;
      }),
    );
  }

  /**
   * The owner's own display names, as a predicate — one query for the run.
   *
   * FAIL SAFE, deliberately: a lookup that finds nothing, or one that throws
   * for any reason but the database being away (that one is waited out and,
   * past the budget, fails the stage), yields {@link NOBODY_IS_SELF}, so every
   * WhatsApp/Messenger message keeps
   * the `inbound` default this repo shipped before the mappers were wired in.
   * The alternatives are both worse than a blank — failing the push over a
   * missing display name strands an import that is otherwise fine, and
   * guessing writes a false authorship claim into somebody's memory. Logged at
   * warn either way, because a corpus that silently classifies every message
   * inbound is the bug this change exists to fix.
   */
  private async resolveIsSelf(context: StageRunContext): Promise<IsSelf> {
    try {
      const identity = await this.retrying(context, 'reading the owner identity', () =>
        readSelfIdentity(this.dataSource, context.userId),
      );
      const isSelf = makeIsSelf(identity);

      if (isSelf === NOBODY_IS_SELF) {
        this.logger.warn('No owner name resolved; chat messages stay inbound', {
          runId: context.runId,
          userId: context.userId,
        });
      }

      return isSelf;
    } catch (err) {
      // Not while the database is away. The fail-safe exists for an owner with
      // no name on file; applied to an outage it would stamp every WhatsApp and
      // Messenger message in this run `inbound` for good.
      if (isTransientDatabaseError(err)) {
        throw err;
      }

      this.logger.warn('Owner lookup failed; chat messages stay inbound', {
        runId: context.runId,
        userId: context.userId,
        error: (err as Error).message,
      });

      return NOBODY_IS_SELF;
    }
  }

  /**
   * The owner's self Person, made first when the account has none yet.
   *
   * `ci.users.entity_id` stays NULL until onboarding finishes (or something
   * self-anchored is ingested), and an import can start before that. Left
   * NULL, the whole run treats the owner as nobody — see the call in `run`.
   * {@link GraphIngestService.ensureSelfEntityForOwner} is the one place the
   * server makes that Person: a set-based upsert on a stable key, a pointer only
   * set while still NULL, and a re-read so a concurrent winner is honoured, so
   * the several workers of one import end on ONE Person, and onboarding
   * finishing afterwards finds the pointer and reuses that Person
   * (`OnboardingService.createPersonForUser`). Onboarding running at the same
   * time creates its self Person under the same key, so it is handed that same
   * row rather than making a second; and an account left with an `is_self`
   * Person but no pointer has that Person adopted, not joined by another. An
   * account that already has a pointer is returned as it is, untouched: nothing
   * is provisioned, claimed or re-marked for it.
   *
   * Fail-soft on anything but the database being away: a provisioning error
   * leaves the run on the null-owner behaviour it always had, logged, rather
   * than stranding an import that is otherwise fine. The outage case is
   * rethrown for {@link retrying} to wait out.
   */
  private async resolveSelfEntityId(context: StageRunContext): Promise<string | null> {
    const rows: Array<{ entity_id: string | null }> = await this.dataSource.query(
      `SELECT entity_id FROM ci.users WHERE id = $1::uuid`,
      [context.userId],
    );
    const existing = rows[0]?.entity_id ?? null;

    if (existing != null) {
      return existing;
    }

    try {
      const provisioned = await this.graph.ensureSelfEntityForOwner({ userId: context.userId });

      return provisioned?.id ?? null;
    } catch (err) {
      if (isTransientDatabaseError(err)) {
        throw err;
      }

      this.logger.warn('Could not provision the owner; mail from their own address stays unattributed', {
        runId: context.runId,
        userId: context.userId,
        error: (err as Error).message,
      });

      return null;
    }
  }

  /**
   * Read Autonomy trust from the self Person planner — same source as
   * PersonalizationService.getTrustMode, without importing that module (avoids
   * import ↔ personalization ↔ llm ↔ tools cycles).
   */
  private async resolveTrustMode(userId: string): Promise<TrustMode> {
    const rows: Array<{ trust_mode: string | null }> = await this.dataSource.query(
      `SELECT e.properties -> 'planner' ->> 'trust_mode' AS trust_mode
         FROM ci.users u
         JOIN ci.entities e ON e.entity_id = u.entity_id
        WHERE u.id = $1::uuid
        LIMIT 1`,
      [userId],
    );

    const raw = rows[0]?.trust_mode;

    return raw === 'cautious' || raw === 'balanced' || raw === 'hands_off' ? raw : 'balanced';
  }

  private isOwnerContactInput(
    identity: SelfIdentity,
    input: GraphEntityInputDto,
    trustMode: TrustMode,
  ): boolean {
    const props = input.properties ?? {};
    const strings = (single: unknown, list: unknown): string[] =>
      [single, ...(Array.isArray(list) ? list : [])].filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0,
      );

    return isOwnerContact(
      identity,
      {
        name: typeof input.name === 'string' ? input.name : null,
        emails: strings(props.email, props.emails),
        phones: strings(props.phone, props.phones),
      },
      trustMode,
    );
  }

  /**
   * Push one batch, row by row.
   *
   * Per-row rather than per-destination-bulk deliberately: a single malformed
   * record must not fail the 499 staged beside it, and the only way to know
   * WHICH row a bulk rejection belonged to is not to bulk it. The destinations
   * are the expensive part of an import only in aggregate; a batch of 500 is
   * where the cost actually lives, and that is still batched.
   */
  private async pushBatch(
    context: StageRunContext,
    batch: Array<StagedItem & RunOrigin>,
    counts: DestinationCounts,
    isSelf: IsSelf,
    selfEntityId: string | null,
    ownerAddressKnown: boolean,
  ): Promise<{ pushed: number; failed: number; deduped: number; unrouted: number; contentHandled: number }> {
    // importRunId rides the context so every ledger row this push writes is
    // attributed to this run (ci.record_sources.import_run_id).
    const ctx = { userId: context.userId, importRunId: context.runId };

    // ONE query for the batch's edges, not one per row.
    const participantsByItem = await this.retrying(context, 'reading the batch’s participants', () =>
      this.participantsForMany(
        batch.map((row) => row.id),
        context.runId,
      ),
    );

    const plans: RowPlan[] = batch.map((row) => {
      const record = withOrigin(toCanonical(row), {
        platform: row.originPlatform,
        connectionId: row.originConnectionId,
      });

      return {
        row,
        record,
        destinations: destinationsFor(record),
        participants: participantsByItem.get(row.id) ?? new Map<string, string[]>(),
        wrote: false,
        failure: null,
      };
    });

    await this.retrying(context, 'looking for photos another import saved', () =>
      recognizeSavedPhotos(
        this.dataSource,
        context,
        plans.map((plan) => plan.record),
      ),
    );
    await this.retrying(context, 'looking for texts an earlier import saved', () =>
      recognizeSavedTexts(
        this.dataSource,
        context,
        plans.map((plan) => plan.record),
      ),
    );

    // One call per DESTINATION for the whole batch, rather than one call per
    // row per destination. Ordering across destinations is preserved from the
    // per-row loop: a row reaching several still reaches them in this order.
    for (const destination of DESTINATION_ORDER) {
      const group = plans.filter((plan) => plan.failure == null && plan.destinations.includes(destination));

      if (group.length === 0) {
        continue;
      }

      await this.sendGroup(ctx, destination, group, counts, isSelf, selfEntityId, ownerAddressKnown, context);
    }

    await this.completeSavedPhotos(ctx, plans, counts, context);
    await this.linkSharedContent(ctx, plans, context);

    return {
      ...(await this.recordOutcomes(context, plans)),
      // Routed to content at all — written, deduped or failed — for the unfurl kick.
      contentHandled: plans.filter((plan) => plan.destinations.includes('content')).length,
    };
  }

  /**
   * Give the photos another import saved without their .json what it says
   * (see {@link recognizeSavedPhotos}).
   *
   * The time, the title and the place go through the merge that any source's
   * second delivery takes (`CalendarEventService.create`), so what a person
   * changed stands. That merge leaves the rest of an event alone. Its people
   * are added to the ones it has, a description only where it has none, and
   * its metadata is brought up to date, so that the next import finds the
   * photo complete and leaves it alone.
   */
  private async completeSavedPhotos(
    ctx: { userId: string; importRunId?: string },
    plans: RowPlan[],
    counts: DestinationCounts,
    context: StageRunContext,
  ): Promise<void> {
    const people: Array<{ personId: string; eventId: string }> = [];

    for (const plan of plans) {
      if (!plan.record.completesSaved || plan.failure != null) {
        continue;
      }

      const input = withDepictedPeople(toEventInput(plan.record), plan.participants);
      const depicted = input.participant_entity_ids ?? [];

      try {
        await this.retrying(context, `completing photo ${plan.row.id}`, async () => {
          const [event] = await this.events.create(ctx, input);
          const metadata: Record<string, unknown> = { ...event.metadata, ...input.metadata };

          delete metadata[TIMESTAMP_SOURCE];

          await this.events.update(ctx, event.id, {
            metadata,
            ...(depicted.length > 0
              ? { participant_entity_ids: [...new Set([...(event.participantEntityIds ?? []), ...depicted])] }
              : {}),
            ...(event.description ? {} : { description: input.description }),
          });
          people.push(...depicted.map((personId) => ({ personId, eventId: event.id })));
        });
      } catch (err) {
        // Not the photo's fault. The stage fails, and starts here again.
        if (isOutOfDiskError(err) || isTransientDatabaseError(err)) {
          throw err;
        }

        plan.failure = (err as Error).message;
        continue;
      }

      counts.events = (counts.events ?? 0) + 1;
      plan.wrote = true;
    }

    if (people.length === 0) {
      return;
    }

    // The projection reads an event's people once, and has read these events.
    await this.ingestEdges(
      ctx,
      context,
      people.map(({ personId, eventId }) => ({
        fromKey: `person:${personId}`,
        toKey: `event:${eventId}`,
        fromEntityId: personId,
        fromEntityType: 'Person',
        toEntityId: eventId,
        toEntityType: 'Event',
        type: 'PARTICIPATED_IN',
        properties: { derived_from: 'events.participant_entity_ids' },
      })),
      `linking ${people.length} people to the photos they are in`,
      'Linking people to the photos they are in failed',
    );
  }

  /**
   * `Content -DOCUMENTS-> Event` for every record whose content row ALREADY
   * EXISTED when this push reached it. A work-keyed content row has one
   * `event_id` and it belongs to the first play; the second and every later
   * play of the same track/book/title can only reach their content through
   * the edge. (An inserted row carries its event in the column, and the
   * `promote.edge_content` stage projects that into the same edge — so those
   * are left to it, and the edge upsert makes the two paths converge anyway.)
   * Fail-soft: the rows are in ci.*, and a missed edge is what the edge sweep
   * exists to catch.
   *
   * Except for a database that CRASHED under the edge write. Swallowing that
   * would carry the push on to the next batch — and to the next crash, if the
   * edge write is what takes the server down — so it fails the stage like a
   * crash anywhere else (see {@link DatabaseCrashedDuringPushError}). Ingest
   * reports a failed edge batch as text, `relationship <from>-><to>: <message>`,
   * so the message half is read the same way the entity lane reads its own.
   */
  private async linkSharedContent(
    ctx: { userId: string; importRunId?: string },
    plans: RowPlan[],
    context: StageRunContext,
  ): Promise<void> {
    const relationships = plans
      .filter(
        (plan) => plan.contentId && plan.eventId && plan.contentInserted === false && plan.failure == null,
      )
      .map((plan) => ({
        fromKey: `content:${plan.contentId}`,
        toKey: `event:${plan.eventId}`,
        fromEntityId: plan.contentId!,
        fromEntityType: 'Content',
        toEntityId: plan.eventId!,
        toEntityType: 'Event',
        type: 'DOCUMENTS',
        properties: { derived_from: 'import_push' },
      }));

    if (relationships.length === 0) {
      return;
    }

    await this.ingestEdges(
      ctx,
      context,
      relationships,
      `linking ${relationships.length} shared content row(s) to their events`,
      'Linking shared content rows to their events failed; the edge sweep will retry',
    );
  }

  /**
   * Write graph edges between rows this push already wrote, fail-soft except
   * for a database that crashed under the write (see {@link linkSharedContent}
   * for why that one fails the stage). Returns how many edges ingest reports
   * processed; 0 when the write failed softly.
   *
   * Ingest catches a failed edge write and reports it per edge as text rather
   * than throwing, so a refusal that is not a crash (a constraint, a server
   * that was not ready) arrives in `errors`. Those are logged with the same
   * message as a thrown failure: read alone, they would leave the edges
   * missing with nothing in the log to say so.
   */
  private async ingestEdges(
    ctx: { userId: string; importRunId?: string },
    context: StageRunContext,
    relationships: Array<{
      fromKey: string;
      toKey: string;
      fromEntityId: string;
      fromEntityType: string;
      toEntityId: string;
      toEntityType: string;
      type: string;
      properties: Record<string, unknown>;
    }>,
    operation: string,
    softFailure: string,
  ): Promise<number> {
    let crashed: unknown = null;
    let processed = 0;

    try {
      const result = await this.graph.ingest(ctx, { entities: [], relationships });
      const message = result.errors
        .map(relationshipErrorMessage)
        .find((text) => classifyDatabaseMessage(text) === 'crashed');

      if (message != null) {
        crashed = new Error(message);
      } else if (result.errors.length > 0) {
        this.logger.warn(softFailure, {
          runId: context.runId,
          edges: relationships.length,
          failed: result.errors.length,
          error: result.errors[0],
        });
      }

      processed = result.relationshipsProcessed ?? 0;
    } catch (err) {
      if (isDatabaseCrashError(err)) {
        crashed = err;
      } else {
        this.logger.warn(softFailure, {
          runId: context.runId,
          edges: relationships.length,
          error: (err as Error).message,
        });
      }
    }

    if (crashed != null) {
      throw new DatabaseCrashedDuringPushError(context.runId, operation, crashed);
    }

    return processed;
  }

  /**
   * The links a parser staged between two ITEMS, written as graph edges between
   * the content rows the two became: a photo `PART_OF` its album, an edited copy
   * `DERIVED_FROM` its original, a motion photo's clip `DERIVED_FROM` its still
   * ({@link ITEM_LINKS}).
   *
   * The photo importers have always staged these. Nothing read them back:
   * {@link participantsForMany} joins only the edges that point at an entity, so
   * every album membership, edit and Live Photo pair stopped in staging.
   *
   * Run once after the last batch, because the two ends of a link can be pushed
   * in different batches (an album is staged once, beside the first of its
   * photos). Each end is found under the identity its content row is written
   * with ({@link toContentInput}), so an end that an earlier import already
   * wrote (and this push deduped) is found too. An end with no content row
   * (failed, or routed nowhere) leaves its link out. Keyset-paged by edge id.
   */
  private async linkStagedItems(context: StageRunContext): Promise<number> {
    const ctx = { userId: context.userId, importRunId: context.runId };
    let after = '00000000-0000-0000-0000-000000000000';
    let linked = 0;

    for (;;) {
      const cursor = after;
      const edges = await this.retrying(context, 'reading the links between staged items', () =>
        this.dataSource.query<Array<{ id: string; itemId: string; relatedItemId: string; relation: string }>>(
          `SELECT id, item_id AS "itemId", related_item_id AS "relatedItemId", relation
             FROM ci_import.staged_relationships
            WHERE run_id = $1::uuid AND related_item_id IS NOT NULL AND relation = ANY($2::text[])
              AND id > $3::uuid
            ORDER BY id
            LIMIT $4`,
          [context.runId, Object.keys(ITEM_LINKS), cursor, PUSH_BATCH],
        ),
      );

      const linkable = edges.filter((edge) => edge.itemId && edge.relatedItemId && ITEM_LINKS[edge.relation]);

      if (linkable.length > 0) {
        const contentIds = await this.contentRowsFor(context, [
          ...new Set(linkable.flatMap((edge) => [edge.itemId, edge.relatedItemId])),
        ]);
        const relationships = linkable.flatMap((edge) => {
          const link = ITEM_LINKS[edge.relation];
          const [from, to] = link.reverse
            ? [edge.relatedItemId, edge.itemId]
            : [edge.itemId, edge.relatedItemId];
          const fromId = contentIds.get(from);
          const toId = contentIds.get(to);

          // A content row keys on its file's hash, so two ends with the same
          // bytes are one row. Ingest refuses a self-edge, which the log would
          // then report as a failed write.
          return fromId && toId && fromId !== toId
            ? [
                {
                  fromKey: `content:${fromId}`,
                  toKey: `content:${toId}`,
                  fromEntityId: fromId,
                  fromEntityType: 'Content',
                  toEntityId: toId,
                  toEntityType: 'Content',
                  type: link.type,
                  properties: { derived_from: 'import_push', relation: edge.relation },
                },
              ]
            : [];
        });

        if (relationships.length > 0) {
          linked += await this.ingestEdges(
            ctx,
            context,
            relationships,
            `linking ${relationships.length} staged item(s) to the items they belong to`,
            'Linking staged items to each other failed; importing the export again writes the links',
          );
        }
      }

      if (edges.length < PUSH_BATCH) {
        break;
      }

      after = edges[edges.length - 1].id;
    }

    return linked;
  }

  /**
   * The `ci.content` row each staged item became, by staged item id. Rows that
   * reached no content row (failed, routed nowhere, or routed elsewhere) are
   * absent.
   */
  private async contentRowsFor(
    context: StageRunContext,
    stagedItemIds: string[],
  ): Promise<Map<string, string>> {
    const rows = await this.retrying(context, 'reading the linked staged items', () =>
      this.dataSource.query<StagedItem[]>(
        `SELECT ${STAGED_ITEM_COLUMNS}
           FROM ci_import.staged_items
          WHERE run_id = $1::uuid AND id = ANY($2::uuid[]) AND push_status IN ('pushed', 'skipped')`,
        [context.runId, stagedItemIds],
      ),
    );

    const identities = rows.flatMap((row) => {
      const record = toCanonical(row);

      if (!destinationsFor(record).includes('content')) {
        return [];
      }

      const { source_system: system, source_id: sourceId } = toContentInput(record);

      return system && sourceId ? [{ stagedId: row.id, system, sourceId }] : [];
    });

    if (identities.length === 0) {
      return new Map();
    }

    const found = await this.retrying(context, 'finding the linked content rows', () =>
      this.dataSource.query<Array<{ staged_id: string; content_id: string }>>(
        `SELECT t.staged_id, c.id AS content_id
           FROM unnest($2::text[], $3::text[], $4::text[]) AS t(staged_id, source_system, source_id)
           JOIN ci.content c
             ON c.user_id = $1::uuid AND c.source_system = t.source_system AND c.source_id = t.source_id`,
        [
          context.userId,
          identities.map((identity) => identity.stagedId),
          identities.map((identity) => identity.system),
          identities.map((identity) => identity.sourceId),
        ],
      ),
    );

    return new Map(found.map((row) => [row.staged_id, row.content_id]));
  }

  /**
   * Send one destination's share of a batch, degrading to per-row on failure.
   *
   * The batch call is ONE transaction, so a single unacceptable row would roll
   * back every other row with it — and the per-row quarantine this stage is
   * built on (a bad record is marked `failed` and the import continues) would
   * become "one bad record fails 500 good ones". So a failed group is retried
   * row by row through the original {@link send}, which reaches exactly the
   * outcomes it always did: a duplicate key is `skipped`, anything else is that
   * ONE row `failed`.
   *
   * Out of disk is rethrown without the retry: nothing about the next row
   * avoids it, and 500 more attempts only delay the stage failing with a cause.
   *
   * The database being AWAY is neither of those, and never degrades the batch.
   * A database that was not ready is waited out — batch and row alike, see
   * {@link retrying} — and if it outlasts the wait the stage fails with the rows
   * still `pending`. A database that crashed with the write in flight fails
   * the stage on the spot, the write not resent, the rows still `pending` —
   * see {@link DatabaseCrashedDuringPushError}. A row is only ever marked
   * `failed` for something the database said about that row.
   */
  private async sendGroup(
    ctx: { userId: string; importRunId?: string },
    destination: Destination,
    group: RowPlan[],
    counts: DestinationCounts,
    isSelf: IsSelf,
    selfEntityId: string | null,
    ownerAddressKnown: boolean,
    context: StageRunContext,
  ): Promise<void> {
    try {
      // A batch that failed because the database was not READY is sent again as
      // a batch once it is — the rows were never the problem, and degrading to
      // per-row would only multiply the statements aimed at a server that is
      // still recovering.
      const wrote = await this.retrying(context, `writing ${group.length} ${destination} record(s)`, () =>
        this.sendMany(ctx, destination, group, counts, isSelf, selfEntityId, ownerAddressKnown),
      );

      for (const [index, plan] of group.entries()) {
        if (wrote[index]) {
          counts[destination] = (counts[destination] ?? 0) + 1;
          plan.wrote = true;
        }
      }

      return;
    } catch (err) {
      if (isOutOfDiskError(err)) {
        throw new DatabaseVolumeFullError(
          await readDatabaseSpace(this.dataSource),
          `the database refused a write while saving ${group.length} ${destination} record(s)`,
        );
      }

      // Away past the whole wait, or crashed with the batch in flight. Not the
      // rows' fault, so none of them is quarantined: the stage fails with every
      // one of them still `pending`, which is exactly the state a re-driven push
      // resumes from.
      if (isTransientDatabaseError(err)) {
        this.logIfCrashed(context, destination, group, err);

        throw err;
      }

      this.logger.warn('Batched push failed; retrying the group row by row', {
        runId: context.runId,
        destination,
        rows: group.length,
        error: (err as Error).message,
      });
    }

    for (const plan of group) {
      try {
        const wrote = await this.retrying(
          context,
          `writing ${plan.record.sourceSystem} record ${plan.row.id} to ${destination}`,
          () =>
            this.send(
              ctx,
              destination,
              plan.record,
              plan.participants,
              counts,
              isSelf,
              selfEntityId,
              ownerAddressKnown,
            ),
        );

        if (wrote) {
          counts[destination] = (counts[destination] ?? 0) + 1;
          plan.wrote = true;
        }
      } catch (err) {
        if (isDuplicateKey(err)) {
          // The dedup working, not a failure: something already in ci.* carries
          // this identity. Leaving `wrote` false lands the row in `skipped`,
          // which is terminal, so a resumed push does not reconsider it.
          continue;
        }

        if (isOutOfDiskError(err)) {
          throw new DatabaseVolumeFullError(
            await readDatabaseSpace(this.dataSource),
            `the database refused a write while saving ${plan.record.sourceSystem} record ${plan.row.id}`,
          );
        }

        // The per-row quarantine is for a record the database REJECTED. One it
        // could not take because it was restarting is not poisoned, and marking
        // it `failed` is what stranded 437 good rows behind a crash recovery.
        // One it was writing when the database crashed MIGHT be poisoned — but
        // might as well be the neighbour of a crash elsewhere, and a person
        // re-driving the push tells those apart better than a guess here.
        if (isTransientDatabaseError(err)) {
          this.logIfCrashed(context, destination, [plan], err);

          throw err;
        }

        plan.failure = (err as Error).message;

        this.logger.warn('Staged row failed to push; continuing', {
          runId: context.runId,
          stagedItemId: plan.row.id,
          dataSource: plan.record.sourceSystem,
          kind: plan.record.kind,
          error: plan.failure,
        });
      }
    }
  }

  /**
   * Name the staged rows a crash caught in flight.
   *
   * The stage fails with them `pending` and nothing in the ledger marks them,
   * so this line is where a person looks when a re-driven push crashes the
   * database again at the same place — that is the batch to suspect. Bounded:
   * the id range and the data sources, not 500 ids.
   */
  private logIfCrashed(
    context: StageRunContext,
    destination: Destination,
    plans: readonly RowPlan[],
    err: unknown,
  ): void {
    if (!isDatabaseCrashError(err)) {
      return;
    }

    const ids = plans.map((plan) => plan.row.id).sort();

    this.logger.error('The database crashed with these staged rows in flight; the push stops here', {
      runId: context.runId,
      destination,
      rows: plans.length,
      firstStagedItemId: ids[0],
      lastStagedItemId: ids[ids.length - 1],
      dataSources: [...new Set(plans.map((plan) => plan.record.sourceSystem))],
      error: (err as Error).message,
    });
  }

  /**
   * Write the batch's outcomes to the ledger in three statements, not 500.
   *
   * Rows are grouped by the destination set they reached, because `pushed_ref`
   * carries it — typically one or two distinct sets in a batch, since a batch
   * of Google Voice messages all take the same lane.
   */
  private async recordOutcomes(
    context: StageRunContext,
    plans: RowPlan[],
  ): Promise<{ pushed: number; failed: number; deduped: number; unrouted: number }> {
    const pushedByDestinations = new Map<string, string[]>();
    const skipped: string[] = [];
    // Rows `destinationsFor` routed nowhere. Kept apart from `skipped` from
    // here down — see NO_DESTINATION_REASON.
    const unrouted: string[] = [];
    // …and the ones it routed nowhere because another lane carries them. See
    // REPRESENTED_ELSEWHERE_REASON.
    const elsewhere: string[] = [];
    const failures: Array<{ id: string; error: string }> = [];

    for (const plan of plans) {
      if (plan.failure != null) {
        failures.push({ id: plan.row.id, error: plan.failure });
        continue;
      }

      // `wrote` is per DESTINATION, and a row can reach several. It counts as a
      // write if ANY destination wrote it: an Audible listen whose audiobook
      // already exists still produces a new event, so calling the whole row a
      // duplicate would lose the event it did create.
      if (plan.wrote) {
        const key = JSON.stringify(plan.destinations);
        const existing = pushedByDestinations.get(key);

        if (existing) {
          existing.push(plan.row.id);
        } else {
          pushedByDestinations.set(key, [plan.row.id]);
        }

        continue;
      }

      // A row with NO destinations was never offered to anything, so "already
      // there" is not what happened to it. Both are terminal and neither is a
      // failure, but only one of them means the record exists.
      //
      // And "never offered" is itself two things. A contact card goes nowhere
      // because its person arrived on the entity lane; that is the design, not
      // a loss, and must not read as one on every address-book import.
      if (plan.destinations.length === 0) {
        (isRepresentedElsewhere(plan.record) ? elsewhere : unrouted).push(plan.row.id);

        continue;
      }

      // Marked the same way as a row whose duplicate surfaced as a 23505,
      // because it is the same outcome reached by a quieter route: every
      // destination already held this record.
      skipped.push(plan.row.id);
    }

    let pushed = 0;

    // Every write below is an UPDATE by id to a terminal state, so repeating
    // one after the database comes back is exact.
    for (const [key, ids] of pushedByDestinations) {
      await this.retrying(context, 'recording pushed rows', () =>
        this.markPushedMany(ids, JSON.parse(key) as Destination[]),
      );
      pushed += ids.length;
    }

    await this.retrying(context, 'recording skipped rows', () => this.markSkippedMany(skipped, null));
    await this.retrying(context, 'recording unrouted rows', () =>
      this.markSkippedMany(unrouted, NO_DESTINATION_REASON),
    );
    await this.retrying(context, 'recording rows carried elsewhere', () =>
      this.markSkippedMany(elsewhere, REPRESENTED_ELSEWHERE_REASON),
    );

    for (const failure of failures) {
      await this.retrying(context, 'recording a failed row', () =>
        this.markFailed(failure.id, failure.error),
      );
    }

    if (failures.length > 0) {
      this.logger.warn('Batch finished with failed rows', {
        runId: context.runId,
        failed: failures.length,
      });
    }

    // `deduped` keeps its old meaning for the caller's counters and for
    // `detail.deduped`, which RunPipeline renders: both outcomes are "the row
    // settled without a write". The summary is where they are told apart.
    return {
      pushed,
      failed: failures.length,
      deduped: skipped.length + unrouted.length + elsewhere.length,
      unrouted: unrouted.length,
    };
  }

  /**
   * Decide a communication's sender and recipients from its staged edges.
   *
   * Importers stage edges under three vocabularies, and this used to honour
   * only one. `from`/`to`/`cc` is the mail-shaped vocabulary the email
   * importers emit. A CHAT importer has no such split — a 1:1 conversation has
   * one other party — so imessage and whatsapp stage `participant` instead, and
   * record which way the message went in the edge's own metadata.
   *
   * Reading only from/to left every chat message with no sender at all. On a
   * real import that was 432,173 iMessages — every message the owner has ever
   * exchanged, staged WITH 290,043 resolved participant edges, and connected to
   * nobody. The Person entities existed; the messages simply never pointed at
   * them.
   *
   * The direction is what disambiguates a `participant`: on an inbound message
   * the other party is the SENDER, on an outbound one they are the RECIPIENT.
   * An explicit from/to edge always wins, so nothing about the mail path
   * changes.
   */
  private resolveCorrespondents(
    participants: Map<string, string[]>,
    direction: string | undefined,
    selfEntityId: string | null,
  ): { from?: string; to: string[] } {
    const stripSelf = (ids: string[]) =>
      selfEntityId == null ? ids : ids.filter((id) => id !== selfEntityId);

    const [explicitFrom] = participants.get('from') ?? [];
    const explicitTo = [...(participants.get('to') ?? []), ...(participants.get('cc') ?? [])];

    // A sender deleted after the run resolved them still makes this a message with a
    // stated sender. Falling through to the `participant` reading below would take an
    // outbound message with nobody left on it as sent by the owner.
    if (explicitFrom != null || explicitTo.length > 0 || participants.has(DELETED_SENDER)) {
      return {
        from: explicitFrom === selfEntityId ? selfEntityId : explicitFrom,
        to: stripSelf(explicitTo),
      };
    }

    const others = participants.get('participant') ?? [];

    if (others.length === 0) {
      return {
        from: direction === 'outbound' ? (selfEntityId ?? undefined) : undefined,
        to: [],
      };
    }

    // Outbound: the owner sent it — from=self, recipients are everyone else.
    if (direction === 'outbound') {
      return { from: selfEntityId ?? undefined, to: stripSelf(others) };
    }

    const [first, ...rest] = others;
    if (first === selfEntityId) {
      return { from: undefined, to: stripSelf(rest) };
    }

    return { from: first, to: stripSelf(rest) };
  }

  /**
   * Put a communication's sender and recipients on it, and correct the
   * direction of header-less mail once the sender is known
   * ({@link directionAfterSender}). The one place `sendMany` and its per-row
   * retry `send` decide this, so a retried row cannot come out different.
   */
  private applyCorrespondents(
    input: CreateCommunicationDto,
    record: CanonicalRecord,
    participants: Map<string, string[]>,
    selfEntityId: string | null,
    ownerAddressKnown: boolean,
  ): void {
    const { from, to } = this.resolveCorrespondents(participants, input.direction, selfEntityId);
    // A deleted sender is left off the message, but it still decides the direction.
    const [deletedSender] = participants.get(DELETED_SENDER) ?? [];

    input.direction = directionAfterSender(
      input.direction,
      record,
      participants,
      from ?? deletedSender,
      selfEntityId,
      ownerAddressKnown,
    );

    if (from) {
      input.from_entity_id = from;
    }

    if (to.length) {
      input.to_entity_ids = to;
    }
  }

  /**
   * Catalogue the attachments a message LINKS to rather than carries.
   *
   * The other shape of the communication-attachment lane. Sources whose export
   * ships the bytes are handled upstream by MediaStage, which uploads each file
   * and stamps `metadata.AttachmentContentIds` before the push ever runs.
   * Discord ships no bytes at all: every upload survives in the package only as
   * a signed cdn.discordapp.com URL in the message's `Attachments` field,
   * space-separated when a message carries several. There is nothing to upload,
   * so there is nothing for MediaStage to do — and the rows still have to be
   * written by something.
   *
   * ## Why here, and not as a `content` destination
   *
   * Two reasons, and the first is fatal on its own.
   *
   * `attachmentsFor` builds `communications.attachments` out of the ids in
   * metadata, so the content rows have to EXIST before the message that points
   * at them is built. {@link DESTINATION_ORDER} writes `communications` first;
   * anything the `content` destination wrote would land after the row that was
   * supposed to reference it, and the column would stay empty. The `content`
   * destination is also strictly one input per record — `sendMany` maps
   * `group` through {@link toContentInput} and {@link aligned} rejects any
   * length mismatch — and a message with three attachment links needs three
   * rows, not one. So this is a pre-step of the communications lane rather than
   * a destination of its own, which is exactly what the mapping has always said
   * it was (see `discordAttachmentUrls`).
   *
   * ## What it writes
   *
   * One row per link, from {@link discordAttachmentContentInputs}: the
   * uploaded filename decoded out of the signed URL, a mimetype only when the
   * extension gives one honestly, and the message's provenance triple with an
   * `:attachment:<n>` suffix on the sourceId — the same identity convention
   * MediaStage uses for the bytes-bearing half, so the two halves of the lane
   * cannot mint colliding or differently-shaped rows. The triple makes the
   * write idempotent: a re-import, or the row-by-row retry of a failed batch,
   * resolves onto the same ids rather than duplicating them.
   *
   * `AttachmentFileIds` is deliberately NOT written. `attachmentsFor` documents
   * the two arrays as index-aligned pairs of `{ file, content }`, and there is
   * no file half here — a link is all the package gave us. It concatenates the
   * two lists independently, so a content-only list arrives as
   * `[{ type: 'content', id }, …]`, which is the honest description of a
   * message whose attachments live on someone else's CDN.
   *
   * Counted under `content` because that is the table it wrote, which is what
   * makes the post-push search-index and graph-edge kicks fire for these rows
   * — a Discord-only import writes to no other content lane, so without the
   * tally the rows would sit unindexed until the next hourly sweep. The unit is
   * a ROW here, not a staged record: one message can produce several.
   */
  private async catalogueLinkAttachments(
    ctx: { userId: string; importRunId?: string },
    records: CanonicalRecord[],
    counts: DestinationCounts,
  ): Promise<void> {
    // One call for the whole batch, so a 500-message batch is one round trip
    // rather than 500. `plans` keeps each record's slice of the flattened
    // input list, because the ids come back in input order and have to be
    // stamped back onto the record that produced them.
    const inputs: CreateContentDto[] = [];
    const plans: Array<{ record: CanonicalRecord; start: number; length: number }> = [];

    for (const record of records) {
      const built = discordAttachmentContentInputs(record);

      if (built.length === 0) {
        continue;
      }

      plans.push({ record, start: inputs.length, length: built.length });
      inputs.push(...built);
    }

    if (inputs.length === 0) {
      return;
    }

    // emitCreated:false, like every other destination on this path: bulk ingest
    // defers indexing to the post-load batch machinery kicked at the end of the
    // stage.
    const results = await this.contents.createManyDetailed(ctx, inputs, { emitCreated: false });

    // Same contract, and the same reason to check it, as `aligned`: a short
    // result array would silently re-pair every attachment after the gap onto
    // the wrong message. Throwing hands the group to the row-by-row retry,
    // which asks the same question one message at a time.
    if (results.length !== inputs.length) {
      throw new Error(
        `content returned ${results.length} result(s) for ${inputs.length} attachment input(s); ` +
          'the batched write cannot be attributed to messages',
      );
    }

    for (const plan of plans) {
      const slice = results.slice(plan.start, plan.start + plan.length);

      plan.record.metadata.AttachmentContentIds = slice.map((result) => result.entity.id);
    }

    const inserted = results.filter((result) => result.inserted).length;

    if (inserted > 0) {
      counts.content = (counts.content ?? 0) + inserted;
    }
  }

  /**
   * Hand a whole batch's share of ONE destination to the service that owns it,
   * and report per row whether that destination actually wrote.
   *
   * The services have always taken arrays — `createManyDetailed` returns one
   * {@link BulkInsertResult} per input, in input order, and chunks internally
   * against the bind-param limit. The per-row path called them with
   * single-element arrays, so a 704,226-row import made 704,226 round trips
   * where it could have made ~1,400. Nothing about the mapping changes here;
   * only how many rows travel per call.
   *
   * The returned array is aligned with `group`, index for index. A service that
   * returns fewer results than inputs would silently mark the tail as
   * not-written, so the length is checked rather than trusted.
   */
  private async sendMany(
    ctx: { userId: string; importRunId?: string },
    destination: Destination,
    group: RowPlan[],
    counts: DestinationCounts,
    isSelf: IsSelf,
    selfEntityId: string | null,
    ownerAddressKnown: boolean,
  ): Promise<boolean[]> {
    switch (destination) {
      case 'communications': {
        // Before the messages, not after: the ids these rows resolve to ride in
        // the message's own `attachments` column, and this lane is the only
        // chance to put them there. See `catalogueLinkAttachments`.
        await this.catalogueLinkAttachments(
          ctx,
          group.map((plan) => plan.record),
          counts,
        );

        const inputs = group.map((plan) => {
          // WhatsApp and Messenger get their own mappers — see `send`.
          const input = isWhatsAppRecord(plan.record)
            ? toWhatsAppCommunicationInput(plan.record, isSelf)
            : isFacebookMessengerRecord(plan.record)
              ? toFacebookMessengerCommunicationInput(plan.record, isSelf)
              : toCommunicationInput(plan.record);

          this.applyCorrespondents(input, plan.record, plan.participants, selfEntityId, ownerAddressKnown);

          return input;
        });

        let suppressed: ReadonlySet<number> = new Set();
        const results = await this.communications.createManyDetailed(ctx, inputs, {
          onSuppressed: (indices) => {
            suppressed = indices;
          },
        });
        const written = aligned(
          results,
          group.filter((_, index) => !suppressed.has(index)),
          destination,
        );
        let at = 0;

        return group.map((_, index) => (suppressed.has(index) ? false : written[at++]));
      }

      case 'content': {
        const results = await this.contents.createManyDetailed(
          ctx,
          group.map((plan) => withEvent(toContentInput(plan.record), plan.eventId)),
        );
        group.forEach((plan, index) => {
          plan.contentId = results[index]?.entity?.id;
          plan.contentInserted = results[index]?.inserted ?? false;
        });

        return aligned(results, group, destination);
      }

      case 'events': {
        const results = await this.events.createDetailed(
          ctx,
          group.map((plan) => withDepictedPeople(toEventInput(plan.record), plan.participants)),
        );
        group.forEach((plan, index) => {
          plan.eventId = results[index]?.entity?.id;
        });

        return aligned(results, group, destination);
      }

      case 'things':
        return aligned(
          await this.items.createManyDetailed(
            ctx,
            group.map((plan) => toThingInput(plan.record)),
          ),
          group,
          destination,
        );

      case 'product_models': {
        // Sparse by construction: `destinationsFor` routes a record here on its
        // identifiers, and the mapper still refuses one that names nothing.
        const planned = group.flatMap((plan, index) => {
          const input = toProductModelInput(plan.record);

          return input ? [{ index, input, record: plan.record }] : [];
        });

        const wrote = group.map(() => false);

        if (planned.length === 0) {
          return wrote;
        }

        // Idempotent on the IDENTITY triple (see toProductModelInput), so the
        // same ISBN arriving from Goodreads and from an Amazon order is one
        // catalogue row and the second push reports `inserted: false`.
        const results = await this.productModels.createManyDetailed(
          ctx,
          planned.map(({ input }) => input),
        );

        if (results.length !== planned.length) {
          throw new Error(
            `${destination} returned ${results.length} result(s) for ${planned.length} input(s); ` +
              `the batched write cannot be attributed to rows`,
          );
        }

        // Claim the barcodes for every catalogued row, not only the newly
        // inserted ones. The claim index is first-writer-wins, so re-asserting
        // an existing claim is a no-op — while skipping the call for a row that
        // was already present would leave anything minted by an earlier,
        // claim-less push permanently unreachable by barcode.
        const claims = planned.flatMap(({ record }, i) => {
          const identifiers = productModelIdentifiers(record);

          if (identifiers.length === 0) {
            return [];
          }

          return [
            {
              subjectType: 'product_model' as const,
              subjectId: results[i].entity.id,
              identifiers: identifiers.map((identifier) => ({
                namespace: identifier.namespace,
                value: identifier.value,
                ...(identifier.confidence != null ? { confidence: identifier.confidence } : {}),
              })),
              source: PRODUCT_IDENTIFIER_SOURCE,
            },
          ];
        });

        if (claims.length > 0) {
          await this.objectIdentifiers.upsertForSubjects(ctx.userId, claims);
        }

        planned.forEach(({ index }, i) => {
          wrote[index] = results[i].inserted;
        });

        return wrote;
      }

      case 'receipts': {
        // One transaction per receipt, deliberately. `upsertFromExtraction` is
        // header + lines + product resolution + identifier promotion as a unit,
        // and the unit is the point: a claim inserted outside the transaction
        // that created its product survives that product's rollback, and
        // first-writer-wins makes the orphan permanent. Receipts are a small
        // fraction of any import, so the round trips are affordable in a way
        // they would not be for events or content.
        const wrote: boolean[] = [];
        // Batched, so the whole group costs at most ONE graph round trip.
        const places = await this.receiptPlacesFor(ctx, group);

        for (const [index, plan] of group.entries()) {
          await this.receipts.upsertFromExtraction(
            ctx,
            toReceiptInput(plan.record, toReceiptLineItemInputs(plan.record), places[index]),
          );
          // `upsertFromExtraction` has no inserted/found signal — it patches a
          // matched header rather than reporting one — so this counts receipts
          // WRITTEN, not receipts new. Same honest limitation `position` carries.
          wrote.push(true);
        }

        return wrote;
      }

      case 'observations': {
        const built = group.map((plan) => toObservationInput(plan.record));
        const rows = built.filter((row): row is NonNullable<typeof row> => row != null);

        if (rows.length > 0) {
          // Keyed on the provenance triple (every row here carries one), so a
          // re-import updates rather than duplicating. The write result counts
          // rows, not inputs, so it cannot be aligned per row — see below.
          await this.observations.createMany(ctx, rows);
        }

        // A row that produced an input reached the service; one that produced
        // none never did. `createMany` reports batch totals rather than a
        // per-input verdict, so this is "offered", not "inserted" — the same
        // shape `position` uses.
        return built.map((row) => row != null);
      }

      case 'browser_activity':
        return aligned(
          await this.browserActivity.createManyDetailed(
            ctx,
            group.map((plan) => toBrowserActivityInput(plan.record)),
          ),
          group,
          destination,
        );

      case 'position': {
        // `destinationsFor` routes on `rec.coordinates`, and so does this
        // builder — but it returns null rather than throwing, so a disagreement
        // between the two skips the row instead of failing the import.
        const built = group.map((plan) => toPositionInput(plan.record));
        const positions = built.filter(
          (position): position is NonNullable<typeof position> => position != null,
        );

        if (positions.length > 0) {
          // PositionService has no upsert-reporting variant: positions carry no
          // provenance triple, so every call writes.
          //
          // emitCreated:false, like every other destination on this path: bulk
          // ingest defers indexing to the post-load batch machinery, and the
          // default would emit one position.created per GPS point.
          await this.positions.create(ctx, positions, { emitCreated: false });
        }

        return built.map((position) => position != null);
      }
    }
  }

  /**
   * Hand one record to the service that owns its destination, and report whether
   * that destination actually WROTE a row.
   *
   * Every destination upserts, so a collision is absorbed silently rather than
   * raised — which is correct for ingest and useless for reporting. Counting
   * sends instead of writes claimed 7,339 content records for an archive that
   * produced 2,354: content is keyed on the work, so 4,443 Audible listening
   * sessions collapse onto 88 audiobooks. The `*Detailed` variants exist to tell
   * the two apart.
   */
  private async send(
    ctx: { userId: string; importRunId?: string },
    destination: Destination,
    record: CanonicalRecord,
    participants: Map<string, string[]>,
    counts: DestinationCounts,
    isSelf: IsSelf,
    selfEntityId: string | null,
    ownerAddressKnown: boolean,
  ): Promise<boolean> {
    switch (destination) {
      case 'communications': {
        // Same pre-step as the batch path, for the same reason — and re-running
        // it after a failed batch is free: the content rows dedup on their
        // provenance triple, so the record resolves onto the ids it already had.
        await this.catalogueLinkAttachments(ctx, [record], counts);

        // WhatsApp and Messenger get their own mappers, because their exports
        // carry no "this one is me" signal for the generic path to read: a
        // `_chat.txt` line is a display name and a body, so `directionFor`
        // returns null and every message — the owner's own included — takes
        // toCommunicationInput's `inbound` default. Both mappers decide
        // direction by matching the sender against the owner instead, and the
        // WhatsApp one also reads thread_id off `Conversation`, which the
        // generic path never looks at (it reads ThreadId/Thread/MessageID), so
        // without this branch every WhatsApp message also loses its chat
        // grouping. Everything else is unchanged.
        const input = isWhatsAppRecord(record)
          ? toWhatsAppCommunicationInput(record, isSelf)
          : isFacebookMessengerRecord(record)
            ? toFacebookMessengerCommunicationInput(record, isSelf)
            : toCommunicationInput(record);

        // The whole point of staging edges: a message reaches ci.* with a sender
        // and recipients rather than as text from nobody. `from` is single by
        // definition; everything else addressed is a recipient.
        //
        // `selfEntityId` is threaded through rather than passed as null. This is
        // the row-by-row RETRY of a batch that failed, so it must decide
        // correspondents identically to `sendMany` — and with null it did not:
        // an outbound message got `from` undefined instead of the owner, and a
        // group chat kept the owner's own entity in `to_entity_ids` because
        // `stripSelf` had nothing to strip. A retried batch produced quietly
        // different rows from a batch that happened to succeed.
        this.applyCorrespondents(input, record, participants, selfEntityId, ownerAddressKnown);

        return wroteAnything(await this.communications.createManyDetailed(ctx, [input]));
      }

      case 'content':
        return wroteAnything(await this.contents.createManyDetailed(ctx, [toContentInput(record)]));
      // (The per-row retry carries no plan, so it cannot pass the event; the
      // batched path above is the one that links, and the edge sweep covers it.)
      case 'events':
        // An ARRAY, deliberately: `createDetailed` is the batched path, and only
        // the batched path is idempotent. A bare object takes `createOne`, which
        // inserts unconditionally.
        return wroteAnything(
          await this.events.createDetailed(ctx, [withDepictedPeople(toEventInput(record), participants)]),
        );
      case 'things':
        return wroteAnything(await this.items.createManyDetailed(ctx, [toThingInput(record)]));
      case 'product_models': {
        const input = toProductModelInput(record);

        if (input == null) {
          return false;
        }

        const [result] = await this.productModels.createManyDetailed(ctx, [input]);
        const identifiers = productModelIdentifiers(record);

        if (result != null && identifiers.length > 0) {
          await this.objectIdentifiers.upsertForSubjects(ctx.userId, [
            {
              subjectType: 'product_model',
              subjectId: result.entity.id,
              identifiers: identifiers.map((identifier) => ({
                namespace: identifier.namespace,
                value: identifier.value,
                ...(identifier.confidence != null ? { confidence: identifier.confidence } : {}),
              })),
              source: PRODUCT_IDENTIFIER_SOURCE,
            },
          ]);
        }

        return result?.inserted ?? false;
      }

      case 'receipts': {
        const [place] = await this.receiptPlacesFor(ctx, [{ record, participants }]);

        await this.receipts.upsertFromExtraction(
          ctx,
          toReceiptInput(record, toReceiptLineItemInputs(record), place),
        );

        // Written, not necessarily new — `upsertFromExtraction` patches a
        // matched header rather than reporting one. See `sendMany`.
        return true;
      }

      case 'observations': {
        const input = toObservationInput(record);

        // `destinationsFor` routes on the record's identifiers and so does this
        // builder — but it returns null rather than throwing, so a disagreement
        // between the two skips the row instead of failing the import.
        if (input == null) {
          return false;
        }

        await this.observations.createMany(ctx, [input]);

        return true;
      }

      case 'browser_activity':
        return wroteAnything(
          await this.browserActivity.createManyDetailed(ctx, [toBrowserActivityInput(record)]),
        );
      case 'position': {
        const position = toPositionInput(record);

        // `destinationsFor` routes on `rec.coordinates`, and so does this
        // builder — but it returns null rather than throwing, so a disagreement
        // between the two skips the row instead of failing the import.
        if (position == null) {
          return false;
        }

        // PositionService has no upsert-reporting variant: positions carry no
        // provenance triple, so every call writes.
        //
        // emitCreated:false, like every other destination on this path: bulk
        // ingest defers indexing to the post-load batch machinery, and the
        // default would emit one position.created per GPS point — a Location
        // History import is hundreds of thousands of them, each a warning when
        // nothing listens on that queue.
        await this.positions.create(ctx, [position], { emitCreated: false });

        return true;
      }
    }
  }

  /**
   * Record where a row went.
   *
   * `pushed_ref` holds the destinations rather than the created ids: a row can
   * reach several, the services return differently-shaped rows, and what the
   * relationship wiring needs to know is which lane a record took.
   */
  private async markPushedMany(stagedItemIds: string[], destinations: Destination[]): Promise<void> {
    if (stagedItemIds.length === 0) {
      return;
    }

    await this.dataSource.query(
      `UPDATE ci_import.staged_items
          SET push_status = 'pushed', pushed_at = now(), push_error = NULL, pushed_ref = $2::jsonb
        WHERE id = ANY($1::uuid[])`,
      [stagedItemIds, JSON.stringify({ destinations })],
    );
  }

  /**
   * Considered and deliberately not written.
   *
   * `reason` is NULL for the ordinary case — the destination already held the
   * record — {@link NO_DESTINATION_REASON} for a row nothing was willing to
   * take, and {@link REPRESENTED_ELSEWHERE_REASON} for one another lane already
   * carries. All are `skipped`, because all are terminal and none is a
   * failure; the reason is what lets a resumed push, and the stage summary,
   * tell "already there" from "never offered to anything" from "arrived by
   * another route".
   */
  private async markSkippedMany(stagedItemIds: string[], reason: string | null): Promise<void> {
    if (stagedItemIds.length === 0) {
      return;
    }

    await this.dataSource.query(
      `UPDATE ci_import.staged_items
          SET push_status = 'skipped', pushed_at = now(), push_error = $2::text
        WHERE id = ANY($1::uuid[])`,
      [stagedItemIds, reason],
    );
  }

  private async markFailed(stagedItemId: string, error: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE ci_import.staged_items
          SET push_status = 'failed', push_error = $2
        WHERE id = $1::uuid`,
      [stagedItemId, error],
    );
  }
}

/**
 * Postgres 23505 — unique violation — however the driver wrapped it.
 *
 * Checked on both the error and its `driverError`, because TypeORM surfaces the
 * code in different places depending on which query path raised it.
 */
/** Whether a batch ingest call wrote at least one row, rather than finding them all. */
/**
 * Read a batched service's results back onto the rows that produced them.
 *
 * The contract is one result per input in input order; a shorter array would
 * quietly report the tail as "already there" and mark real writes as skipped,
 * so a mismatch fails the group instead — the caller's row-by-row retry then
 * gets the honest per-row answer.
 */
/** The content input with its record's event attached, unless the record named one itself. */
function withEvent<T extends { event?: { id: string } }>(input: T, eventId: string | undefined): T {
  if (input.event || !eventId) {
    return input;
  }

  return { ...input, event: { id: eventId } };
}

function aligned<Entity>(
  results: Array<{ inserted: boolean; entity: Entity }>,
  group: RowPlan[],
  destination: Destination,
): boolean[] {
  if (results.length !== group.length) {
    throw new Error(
      `${destination} returned ${results.length} result(s) for ${group.length} input(s); ` +
        `the batched write cannot be attributed to rows`,
    );
  }

  return results.map((result) => result.inserted);
}

function wroteAnything(results: ReadonlyArray<{ inserted: boolean }>): boolean {
  return results.some((result) => result.inserted);
}

function isDuplicateKey(err: unknown): boolean {
  const wrapped = err as { code?: string; driverError?: { code?: string } };

  return wrapped?.code === '23505' || wrapped?.driverError?.code === '23505';
}

/** Longest reason recorded against one staged entity or logged for it. */
const MAX_ENTITY_REASON_CHARS = 1_000;

function boundedReason(reason: string): string {
  return reason.length > MAX_ENTITY_REASON_CHARS ? `${reason.slice(0, MAX_ENTITY_REASON_CHARS)}…` : reason;
}

/**
 * GraphIngestService reports a failed entity as `entity <key>: <message>`; map
 * each key to its own (bounded) message so a row is never charged with every
 * other entity's failure. Keys can contain `: ` (a contact named "a: b"), so the
 * split is on the LAST `: ` whose left side is a key ingest was actually given —
 * callers look keys up in their own map, and an unmatched key simply misses.
 */
export function entityErrorsByKey(errors: readonly string[]): Map<string, string> {
  const byKey = new Map<string, string>();

  for (const error of errors) {
    for (const { key } of entityErrorSplits(error)) {
      if (!byKey.has(key)) {
        byKey.set(key, boundedReason(error));
      }
    }
  }

  return byKey;
}

/**
 * The same map as {@link entityErrorsByKey}, but to the MESSAGE half of each
 * error — the text after `entity <key>: `, unbounded.
 *
 * What a classifier must read. The key is the entity's handle or name, which
 * is user data, and asking "is this the database being away?" of the whole
 * string asks it of that data too: a contact keyed `contact:EPIPE Crew` matched
 * the socket-code pattern and turned a plain refusal into an outage.
 */
export function entityErrorMessagesByKey(errors: readonly string[]): Map<string, string> {
  const byKey = new Map<string, string>();

  for (const error of errors) {
    for (const { key, messageAt } of entityErrorSplits(error)) {
      if (!byKey.has(key)) {
        byKey.set(key, error.slice(messageAt));
      }
    }
  }

  return byKey;
}

/**
 * Raise the database verdict that `GraphIngestService.ingest` reported as TEXT.
 *
 * `ingest` catches a batch-level failure — including the database crashing
 * under it — and returns it as `entity <key>: <message>` in `errors` rather
 * than throwing, so the SQLSTATE is gone and only the wording is left. A
 * caller that inspects `entities` and ignores `errors` treats a crash as "this
 * name did not resolve" and carries on. So a caller inside {@link
 * PushStage.retrying} that wants a refusal to be fail-soft calls this first:
 *
 *  - a message that reads as a CRASH (`Connection terminated unexpectedly`,
 *    57P01/57P02 wording, a reset socket…) throws {@link DatabaseCrashedError},
 *    which `retrying` turns into a {@link DatabaseCrashedDuringPushError} — the
 *    operation is never resent, whatever else is in the list;
 *  - one that reads as NOT READY (recovery mode, too many clients, a refused
 *    socket) throws {@link DatabaseNotReadyError}, so `retrying` waits and
 *    sends the operation again;
 *  - anything else — a refusal about the entity itself — returns, and the
 *    caller keeps its own policy for it.
 *
 * `keys` are the entity keys the call sent, and the MESSAGE half is what is
 * classified: a key is a name or a handle, which is data, and a venue named
 * after a not-ready message must not turn a plain refusal into an outage (see
 * {@link entityErrorMessage}).
 */
export function throwIfIngestFoundDatabaseAway(
  operation: string,
  errors: readonly string[],
  keys: ReadonlySet<string>,
): void {
  let notReady: string | null = null;

  for (const error of errors) {
    // Classified whole, bounded only for what is carried out: the wording that
    // names the crash can sit anywhere in a long message.
    const message = entityErrorMessage(error, keys);

    switch (classifyDatabaseMessage(message)) {
      case 'crashed':
        // Checked across the whole list before any not-ready verdict is
        // raised: a batch that met both was in flight for the crash.
        throw new DatabaseCrashedError(operation, new Error(boundedReason(message)));
      case 'not_ready':
        notReady ??= boundedReason(message);
        break;
      default:
    }
  }

  if (notReady != null) {
    throw new DatabaseNotReadyError(notReady);
  }
}

/**
 * The message half of ONE ingest error, when the entity it names is among
 * `keys` — the longest such key, so as little of a key as possible is left in
 * the message. An error naming none of them is returned whole.
 */
export function entityErrorMessage(error: string, keys: ReadonlySet<string>): string {
  let messageAt: number | null = null;

  for (const split of entityErrorSplits(error)) {
    if (keys.has(split.key)) {
      messageAt = split.messageAt;
    }
  }

  return messageAt == null ? error : error.slice(messageAt);
}

/**
 * The message half of an ingest RELATIONSHIP error, `relationship <from>-><to>:
 * <message>`. Only for edges whose keys hold no `: ` — the push's own
 * `content:<uuid>` / `event:<uuid>` — so the first `: ` ends the keys. A string
 * of any other shape is returned whole.
 */
export function relationshipErrorMessage(error: string): string {
  const prefix = 'relationship ';
  const at = error.startsWith(prefix) ? error.indexOf(': ', prefix.length) : -1;

  return at === -1 ? error : error.slice(at + 2);
}

/**
 * Every way `entity <key>: <message>` can be split at a `: `, shortest key
 * first, as the key and the offset its message starts at in `error` (an offset,
 * not a slice: a long error with many `: ` would otherwise copy its tail once
 * per split). Keys can themselves contain `: `, so which split is the real one
 * is for the caller to decide against the keys it actually sent.
 */
function entityErrorSplits(error: string): Array<{ key: string; messageAt: number }> {
  const prefix = 'entity ';

  if (!error.startsWith(prefix)) {
    return [];
  }

  const splits: Array<{ key: string; messageAt: number }> = [];
  let at = error.indexOf(': ', prefix.length);

  while (at !== -1) {
    splits.push({ key: error.slice(prefix.length, at), messageAt: at + 2 });
    at = error.indexOf(': ', at + 2);
  }

  return splits;
}
