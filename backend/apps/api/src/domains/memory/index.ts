/**
 * This module is responsible for managing the application's long-term, structured memory.
 * It functions as a knowledge graph, storing and organizing information about various
 * entities such as people, places, events, and content. This allows the AI to build a
 * persistent and interconnected understanding of the user's world.
 *
 * ### Key Components:
 * - **Entities**: A rich set of entities (`PersonEntity`, `EventEntity`, `ContentEntity`,
 *   `GraphNodeEntity`, `RelationshipEntity`, etc.) that define the structure of the
 *   knowledge graph.
 * - **Services**:
 *   - `GraphUtilityService`: Offers tools for traversing and manipulating the graph structure.
 * - **Controllers**: Expose REST API endpoints (`ContentController`, etc.)
 *   for creating, retrieving, and managing memory entities.
 * - **User Integration**: Connects with the `UserModule` to ensure all memory entities are
 *   scoped to the correct user.
 *
 * @module MemoryModule
 */

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BrowserActivityModule, BrowserActivityEntity } from '@ci/domains/browser-activity';
import { EventsModule } from '@ci/domains/events';
import { FileService as FileStorageService, FilesModule } from '@ci/domains/files';
// Deep file imports, NOT `@ci/domains/graph`. GraphModule already imports
// MemoryModule, so pulling the graph BARREL in here would close a CommonJS
// require cycle between the two index files — whichever loaded second would see
// `{}` for the other, and the class symbols in the @Module() arrays below would
// evaluate to undefined. The two files reached here import only entities and
// utils, so they close no cycle.
import { ObjectIdentifierEntity } from '@ci/domains/graph/entities/ObjectIdentifierEntity';
import { ObjectIdentifierService } from '@ci/domains/graph/services/ObjectIdentifierService';
import { SearchNextModule } from '@ci/domains/search-next';
import { UserModule, UserEntity } from '@ci/domains/user';

import { GraphController } from './controllers/GraphController';
import { RoomVisitsController } from './controllers/RoomVisitsController';
import { SpatialActivityController } from './controllers/SpatialActivityController';
import { SpatialVisitController } from './controllers/SpatialVisitController';
import { DeterministicPersonMergeCron } from './cron/DeterministicPersonMergeCron';
import { StoredObjectDeletionSweepCron } from './cron/StoredObjectDeletionSweepCron';
import { BaseEntity } from './entities/BaseEntity';
import { CommunicationBaseEntity } from './entities/CommunicationBaseEntity';
import { type Communication, CommunicationEntity } from './entities/CommunicationEntity';
import { type Concept, ConceptEntity } from './entities/ConceptEntity';
import { ContentBaseEntity } from './entities/ContentBaseEntity';
import { ContentEntity } from './entities/ContentEntity';
import { EntityMergeBlockEntity } from './entities/EntityMergeBlockEntity';
import { EventBaseEntity } from './entities/EventBaseEntity';
import { type Event, EventEntity } from './entities/EventEntity';
import { FileEntity } from './entities/FileEntity';
import { GraphNodeEntity } from './entities/GraphNodeEntity';
import { ItemBaseEntity } from './entities/ItemBaseEntity';
import {
  type Item,
  type ObjectCondition,
  type ObjectIdentityMethod,
  type ObjectLifecycleState,
  ItemEntity,
} from './entities/ItemEntity';
import {
  type ObjectObservation,
  ObjectObservationEntity,
  type ObservationBoundingBox,
  type ObservationLabelSource,
  type ObservationResolutionMethod,
  type ObservationSourceKind,
} from './entities/ObjectObservationEntity';
import { type Person, PersonEntity } from './entities/PersonEntity';
import { type Place, PlaceEntity } from './entities/PlaceEntity';
import { type ProductModel, ProductModelEntity } from './entities/ProductModelEntity';
import {
  type Receipt,
  type ReceiptChannel,
  ReceiptEntity,
  type ReceiptExtractionState,
} from './entities/ReceiptEntity';
import { type ReceiptLineItem, ReceiptLineItemEntity } from './entities/ReceiptLineItemEntity';
import { RelationshipEntity } from './entities/RelationshipEntity';
import { CaptureContentListener } from './listeners/CaptureContentListener';
import { GraphEventListener } from './listeners/GraphEventListener';
import { CalendarEventService } from './services/CalendarEventService';
import { CommunicationService } from './services/CommunicationService';
import { ConceptService } from './services/ConceptService';
import { ContentService } from './services/ContentService';
import { EntityMergeBlockService } from './services/EntityMergeBlockService';
import { STORED_OBJECTS } from './services/filePurge';
import { FileService } from './services/FileService';
import { GraphDeltaWriter } from './services/GraphDeltaWriter';
import { GraphEventService } from './services/GraphEventService';
import { GraphQueryService } from './services/GraphQueryService';
import { GraphReadService } from './services/GraphReadService';
import { GraphUtilityService } from './services/GraphUtilityService';
import { ItemService } from './services/ItemService';
import { KnownPlacesService } from './services/KnownPlacesService';
import { LifeStatsService } from './services/LifeStatsService';
import { MergeCandidateService } from './services/MergeCandidateService';
import { MergedAddressRepairService } from './services/MergedAddressRepairService';
import { ObjectDuplicateService } from './services/ObjectDuplicateService';
import { ObjectMergeService } from './services/ObjectMergeService';
import { ObjectMintService } from './services/ObjectMintService';
import { ObjectObservationService } from './services/ObjectObservationService';
import { ObjectResolutionService } from './services/ObjectResolutionService';
import { PersonActivityService } from './services/PersonActivityService';
import { PersonDuplicateService } from './services/PersonDuplicateService';
import { PersonMergeService } from './services/PersonMergeService';
import { PersonService } from './services/PersonService';
import { PlaceDuplicateService } from './services/PlaceDuplicateService';
import { PlaceMergeService } from './services/PlaceMergeService';
import { PlaceService } from './services/PlaceService';
import { ProductModelService } from './services/ProductModelService';
import { ReceiptService } from './services/ReceiptService';
import { SourceSystemService } from './services/SourceSystemService';
import { SpatialActivityService } from './services/SpatialActivityService';
import { SpatialVisitService } from './services/SpatialVisitService';
import { UserContextService } from './services/UserContextService';
import { SpaceController } from './spaces/SpaceController';

/**
 * @internal
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      EntityMergeBlockEntity,
      CommunicationEntity,
      CommunicationBaseEntity,
      ContentEntity,
      ContentBaseEntity,
      EventEntity,
      EventBaseEntity,
      PersonEntity,
      ConceptEntity,
      PlaceEntity,
      GraphNodeEntity,
      ItemEntity,
      ItemBaseEntity,
      ProductModelEntity,
      ReceiptEntity,
      ReceiptLineItemEntity,
      ObjectObservationEntity,
      // Owned by the graph domain; registered here so MemoryModule can provide
      // its own ObjectIdentifierService instance (see the import note above).
      ObjectIdentifierEntity,
      RelationshipEntity,
      FileEntity,
      BrowserActivityEntity,
      UserEntity,
      RelationshipEntity,
    ]),
    UserModule,
    EventsModule,
    FilesModule,
    BrowserActivityModule,
    SearchNextModule,
  ],
  providers: [
    SpatialActivityService,
    SpatialVisitService,
    GraphDeltaWriter,
    // The object store, for the stored files that a purge of content or of an event deletes with
    // the photo they wrap. Taken by this token, not by the files domain's class, so that the two
    // services that want it do not load that domain's barrel.
    { provide: STORED_OBJECTS, useExisting: FileStorageService },
    CommunicationService,
    ContentService,
    CalendarEventService,
    SourceSystemService,
    GraphEventService,
    GraphUtilityService,
    GraphQueryService,
    GraphReadService,
    ItemService,
    UserContextService,
    GraphEventListener,
    // Turns a phone capture's FileUploadedEvent into a content row.
    CaptureContentListener,
    PersonService,
    PersonActivityService,
    EntityMergeBlockService,
    PersonDuplicateService,
    MergeCandidateService,
    // Hourly, worker-role: drains the deterministic merge-candidate backlog
    // (email / E.164 phone / exact profile URL) with a live re-check per pair.
    DeterministicPersonMergeCron,
    StoredObjectDeletionSweepCron,
    PersonMergeService,
    // Worker-role, once per start: puts back addresses earlier person merges dropped.
    MergedAddressRepairService,
    PlaceMergeService,
    PlaceDuplicateService,
    ConceptService,
    FileService,
    PlaceService,
    KnownPlacesService,
    LifeStatsService,
    ObjectObservationService,
    // The graph's identifier service, provided locally rather than imported —
    // GraphModule imports MemoryModule, so the dependency can only go this way.
    // It is stateless (a repository and a logger), so the second instance is a
    // second pointer, not a second source of truth: `ci.object_identifiers` and
    // its first-writer-wins claim index remain the only arbiter.
    ObjectIdentifierService,
    ProductModelService,
    ObjectMintService,
    ReceiptService,
    ObjectResolutionService,
    ObjectMergeService,
    ObjectDuplicateService,
  ],
  controllers: [
    GraphController,
    SpaceController,
    SpatialActivityController,
    SpatialVisitController,
    RoomVisitsController,
  ],
  exports: [
    CommunicationService,
    ContentService,
    GraphDeltaWriter,
    CalendarEventService,
    SourceSystemService,
    GraphEventService,
    ItemService,
    PersonService,
    PersonActivityService,
    EntityMergeBlockService,
    PersonDuplicateService,
    MergeCandidateService,
    PersonMergeService,
    PlaceMergeService,
    PlaceDuplicateService,
    ConceptService,
    UserContextService,
    GraphUtilityService,
    GraphQueryService,
    GraphReadService,
    FileService,
    PlaceService,
    KnownPlacesService,
    ObjectObservationService,
    // Exported, not just provided: the search-ingress listeners fold an item's
    // and a product's identifier values into their index text, and they reach
    // this domain (not GraphModule) because GraphModule already imports
    // MemoryModule — the dependency can only go this way.
    ObjectIdentifierService,
    ProductModelService,
    ObjectMintService,
    ReceiptService,
    ObjectResolutionService,
    ObjectMergeService,
    ObjectDuplicateService,
  ],
})
export class MemoryModule {}

// FileEntity is deliberately absent: the graph's file row is an internal
// concern maintained by the FileUploadedEvent listener, and re-exporting it
// under that name would collide with the files domain's FileEntity — the
// record it references — at every call site that imports both.
export {
  BaseEntity,
  CommunicationEntity,
  CommunicationBaseEntity,
  ContentEntity,
  ContentBaseEntity,
  EventEntity,
  EventBaseEntity,
  ItemEntity,
  ObjectObservationEntity,
  PersonEntity,
  ConceptEntity,
  PlaceEntity,
  ProductModelEntity,
  ReceiptEntity,
  ReceiptLineItemEntity,
  GraphNodeEntity,
  ItemBaseEntity,
  RelationshipEntity,
};

// Services
export {
  ContentService,
  GraphDeltaWriter,
  CalendarEventService,
  SourceSystemService,
  CommunicationService,
  GraphEventService,
  ItemService,
  PersonService,
  PersonActivityService,
  EntityMergeBlockService,
  PersonDuplicateService,
  MergeCandidateService,
  PersonMergeService,
  PlaceMergeService,
  PlaceDuplicateService,
  ConceptService,
  UserContextService,
  GraphUtilityService,
  GraphQueryService,
  GraphReadService,
  FileService,
  PlaceService,
  KnownPlacesService,
  ObjectObservationService,
  ProductModelService,
  ObjectMintService,
  ReceiptService,
  ObjectResolutionService,
  ObjectMergeService,
  ObjectDuplicateService,
};

export type { Content } from './entities/ContentEntity';
// How a graph write spells `entity_type`; `memory.remember` sends the model's type through these.
export { canonicalEntityType, isStorableEntityType, sameEntityType } from './graph.types';
// Property keys the appliance keeps (settings, the self claim, identity lists); `memory.remember`
// refuses to write or remove them (a new entity may carry the identity lists).
export {
  OWNER_MANAGED_PROPERTY_KEYS,
  isOwnerManagedPropertyKey,
  isOwnerSettingPropertyKey,
} from './ownerManagedProperties';
// Which nodes are a Person, a Place or a Concept, under every spelling `ci.entities` holds them in;
// `memory.forget` sends each to its own purge.
export { GRAPH_ENTITY_TYPES, graphEntityKindOf, type GraphEntityKind } from './graph.types';
export {
  SELF_ENTITY_PROVISIONER,
  ensureSelfEntityId,
  resolveSelfEntityProvisioner,
  type SelfEntityProvisioner,
  type SelfIdentityLookup,
} from './services/selfEntityProvisioner';
export {
  EVENT_TIME_REOPENER,
  type EventTimeReopener,
  resolveEventTimeReopener,
} from './services/eventTimeReopener';
export {
  EVENT_STATUS_REOPENER,
  type EventStatusReopener,
  resolveEventStatusReopener,
} from './services/eventStatusReopener';
export {
  EVENT_LOCATION_REOPENER,
  type EventLocationReopener,
  resolveEventLocationReopener,
} from './services/eventLocationReopener';
// The pipeline's `metadata.location_source` / `promote.stage` vocabulary as the location refresh reads it;
// pipeline/__tests__/sourceLocationVocabulary.spec.ts holds the stages to it.
export { SOURCE_LOCATION_VOCABULARY, coordinatesOf } from './services/sourceLocationMerge';
export { changedFieldsBetween } from './services/GraphDeltaWriter';
export type { MapPin } from './services/CalendarEventService';
// What `FileService.purge` answers with, and the error that says a purge deleted a file's stored
// objects and then could not delete its records.
export { lockFiles, readFileTrail, StoredObjectsDeletedError, type PurgedFiles } from './services/filePurge';
export { clearHbpeLinks, PERSON_REFERENCES, releaseIdentifiers } from './services/purgeTeardown';
// What `ProductModelService.purge` answers with: the models that went and the records only unlinked.
export type { PurgedProducts } from './services/productPurge';
// What a purge of content or of an event did about the stored files it wrapped: the ones it deleted,
// and the ones it kept because something else still uses them.
export type { KeptFile, WrappedFilesPurged } from './services/wrappedFilePurge';
export { DEAD_EVENT_STATUSES, LIVE_EVENT_SQL } from './services/CalendarEventService';
// "This `ci.events` row happened" (alias `event`): the calendar's LIVE_EVENT_SQL plus deleted, predicted
// and cancelled-reservation. What a place's visit count, the Places date browse and Known places apply.
export { EVENT_HAPPENED_SQL } from './services/eventHappened';
export { MAX_EXPANDED_OCCURRENCES, MAX_RECURRING_MASTERS } from './services/CalendarEventService';
// Read-time RRULE expansion. Exported so `peers` can expand the same series for
// free/busy without routing that read through findInRange, which would silently
// impose SCHEDULE_EVENT_TYPES and LIVE_EVENT_SQL on it.
export * from './recurrence';
export type { PlaceKind } from './entities/PlaceEntity';
export type { PhotosAtNamedPlace, PlaceVisitStats } from './services/PlaceService';
export { PHOTO_AT_PLACE_METERS, placeNameWords, queryNamesPlace } from './services/PlaceService';
export { EntityMergeBlockEntity, orderPair, pairKey } from './entities/EntityMergeBlockEntity';
export { previewFromContent } from './entities/CommunicationEntity';
export type { BlockReason } from './services/EntityMergeBlockService';
export type {
  PersonDuplicateGroup,
  PersonDuplicatePage,
  DuplicateReason,
} from './services/PersonDuplicateService';
export type {
  MergeCandidate,
  MergeCandidateEvidence,
  MergeCandidatePage,
  MergeCandidateStatus,
} from './services/MergeCandidateService';
export {
  DETERMINISTIC_MERGE_CRON,
  encodeMergeCandidateCursor,
  hasEmailEvidence,
  isMergeCandidateStatus,
  MERGE_CANDIDATE_STATUSES,
} from './services/MergeCandidateService';
export type { AutoMergeOptions, AutoMergeResult } from './services/MergeCandidateService';
export type { PersonInteractionStats } from './services/PersonActivityService';
export type { MergeCounts } from './services/PersonMergeService';
export type { PlaceMergeCounts } from './services/PlaceMergeService';
export type {
  PlaceDuplicateGroup,
  PlaceDuplicatePage,
  PlaceDuplicateReason,
} from './services/PlaceDuplicateService';
export type {
  CreateEventDto,
  UpdateEventDto,
  CreateContentDto,
  UpdateContentDto,
  SourceAssertedField,
} from './types';
// Cross-pipeline identity: the ONLY constructors of source_system/source_id.
// Every domain that stamps a provenance pair imports the builders from here —
// see docs/design/cross-pipeline-identity.md.
export * from './identity';
// The `content.external_id_kind` vocabulary and the value-shaped test behind
// it. Exported because every domain that writes a content row (import, etl,
// ingest, graphql) has to agree on what the column means — a second
// implementation of the predicate is a second definition of "is this a file id".
export {
  classifyExternalId,
  EXTERNAL_ID_URI_SHAPE,
  EXTERNAL_ID_UUID_SHAPE,
  SOURCE_NATIVE_EXTERNAL_ID_KIND,
} from './externalIdKind';
export type { ExternalIdKind } from './externalIdKind';
// Scanned Places. The peers domain answers a linked Memory's questions about one through these.
export { question as spaceQuestion, SpaceError, SpaceStore } from './spaces/SpaceStore';
// The remaining ingest DTOs, exported for the same reason as the ones above:
// they are the shapes other domains hand to this one's services, so they belong
// on the public surface rather than behind a reach into ./types.
export type {
  CreateItemDto,
  UpdateItemDto,
  PhysicalItemPropertiesDto,
  CreatePersonDto,
  UpdatePersonDto,
} from './types';
// The physical vocabulary of an item. Exported because the API layer needs the
// same enums the CHECK constraints hold, and importers/listeners need the same
// unit parsing the services use — a second implementation of either is a second
// definition of what a millimetre is.
export {
  ACQUISITION_METHODS,
  MAX_ARRAY_TERMS,
  MAX_DIMENSION_MM,
  MAX_MASS_G,
  MAX_VOLUME_ML,
  PhysicalPropertyError,
  UNIT_SYSTEMS,
  normalizeAcquisitionMethod,
  normalizeColorHex,
  normalizeColors,
  normalizeComposition,
  normalizeMaterials,
  normalizePhysicalProperties,
  normalizeUnitSystem,
  parseDimensions,
  parseLengthMm,
  parseMassG,
  parseVolumeMl,
} from './physicalProperties';
export type { AcquisitionMethod, NormalizedPhysicalProperties, UnitSystem } from './physicalProperties';
// Money conversion for the LEGACY decimal columns. Exported because the
// currency-exponent table must have exactly one definition — a second one is a
// second opinion about whether ¥1,200 is 1200 or 12.
export { minorUnitExponent, minorUnitsToDecimal, minorUnitsTransformer } from './entities/minorUnits';
// The observation ingest shapes. Both the CV listener (llm domain) and the
// `capture.scan` promoter (pipeline domain) hand these to
// ObjectObservationService, so they belong on the public surface for exactly
// the reason the item/person DTOs above do.
export type {
  CreateObjectObservationDto,
  FindObjectObservationsFilter,
  ObservationCoordinates,
  ResolveObjectObservationDto,
} from './types';
export type { ObjectObservationWriteResult } from './services/ObjectObservationService';
export { detectionKeyFor } from './services/ObjectObservationService';
export {
  MEDIA_HIT_TYPES,
  eventsForMatchingMedia,
  mergeIdentifiers,
  searchReachesEvents,
  type MediaEventSearchDeps,
} from './services/mediaEventSearch';
// The How filter's rule for content, for the callers that count or filter
// content in their own SQL (the activity heatmap) rather than through
// ContentService.
export { effectiveSourceSystemPredicate } from './services/contentFacetsSql';
// The object-identity service surface. Exported for the same reason the
// observation DTOs above are: the API layer, the maintenance jobs and the
// import path all speak these shapes, and a second definition of any of them is
// a second definition of what a duplicate (or a mint, or a merge) is.
export type {
  CreateProductModelDto,
  UpdateProductModelDto,
  FindProductModelsFilter,
  CreateReceiptDto,
  UpdateReceiptDto,
  FindReceiptsFilter,
  ReceiptExtraction,
  ReceiptLineItemInput,
  FindItemsFilter,
  ItemKeyset,
  ItemPage,
  ItemPosition,
} from './types';
export { FIND_OR_CREATE_IDENTITY_CONFIDENCE } from './services/ProductModelService';
export type { ReceiptExtractionResult, ReceiptPage, ReceiptWithLines } from './services/ReceiptService';
export { OCR_IDENTIFIER_CONFIDENCE, STRUCTURED_IDENTIFIER_CONFIDENCE } from './services/ReceiptService';
export type { MintLineInput, MintReceiptContext, MintResult } from './services/ObjectMintService';
export {
  MINT_ACQUISITION_METHOD,
  MINT_IDENTITY_CONFIDENCE,
  MINT_IDENTITY_METHOD,
  MINT_LIFECYCLE_STATE,
  MINT_SOURCE_TYPE,
} from './services/ObjectMintService';
export type {
  ObjectResolutionCandidate,
  ObjectResolutionOutcome,
  ResolveOptions,
} from './services/ObjectResolutionService';
export {
  AUTO_RESOLVE_CONFIDENCE_THRESHOLD,
  EMBEDDING_DISTANCE_FLOOR,
  IDENTIFIER_CONFIDENCE,
  LABEL_CONFIDENCE,
  PLACE_PRIOR_CONFIDENCE,
} from './services/ObjectResolutionService';
export type { ObjectMergeCounts, ProductMergeCounts } from './services/ObjectMergeService';
export type {
  ObjectDuplicateGroup,
  ObjectDuplicatePage,
  ObjectDuplicateReason,
} from './services/ObjectDuplicateService';
export type {
  KnownPlace,
  KnownPlaceKind,
  KnownPlaceSource,
  KnownPlaceCandidate,
  KnownPlaceSampleEvent,
} from './services/KnownPlacesService';
export type { Concept, Event, Item, ObjectCondition, Person, Communication, Place };
export type {
  ObjectIdentityMethod,
  ObjectLifecycleState,
  ObjectObservation,
  ObservationBoundingBox,
  ObservationLabelSource,
  ObservationResolutionMethod,
  ObservationSourceKind,
  ProductModel,
  Receipt,
  ReceiptChannel,
  ReceiptExtractionState,
  ReceiptLineItem,
};
export {
  AGENT_TURN_MESSAGE_CATEGORY,
  CommunicationDirection,
  CommunicationType,
  CreateCommunicationDto,
  NORMALIZED_PERSON_FIELDS,
  UpdateCommunicationDto,
  ensureSinglePrimary,
  formatPersonAddress,
  isPersonAddressEmpty,
  personAddressMirror,
  readPersonAddresses,
  serializePersonAddress,
} from './types';
export type { PersonAddress } from './types';
export {
  type NameOverlap,
  type NameOverlapKind,
  type NameTokenRole,
  type PersonNameToken,
  type TokenizedPersonName,
  NAME_OVERLAP_SCORES,
  compareTokenizedNames,
  hasFamilyConflict,
  indexableTokens,
  isRelationalDescriptor,
  pickFullerName,
  tokenizePersonName,
} from './utils/personNameTokens';
// LinkedIn profile URLs as duplicate evidence. One adjudicator, read by the
// duplicate detector (pipeline domain) and the auto-merger here — a second
// copy of the rule would be a second definition of "the same person".
export {
  type EvidenceLike,
  type ProfileCheckReason,
  type ProfileCorroboration,
  type ProfileEvidenceItem,
  type ProfileFacts,
  type ProfileFactsCorpusRow,
  type ProfileVerdict,
  PROFILE_FACTS_CORPUS_SQL,
  PROFILE_FACT_PROPERTY_KEYS,
  PROFILE_URL_EVIDENCE,
  PROFILE_URL_MAX_HOLDERS,
  PROFILE_URL_PREFILTER_TOKEN,
  PROFILE_URL_SCORES,
  PROFILE_URL_SQL_PREFILTER,
  ProfileUrlHolders,
  adjudicateProfileUrls,
  applyProfileVerdict,
  canonicalConnectedOn,
  extractProfileFacts,
  isProfileUrlEvidenceKind,
  normalizeProfileUrl,
  profileEvidenceFor,
  profileFactsSqlObject,
  profileUrlSqlPrefilter,
} from './utils/profileUrls';
// A shared email's one guard: never folded into the self Person over a name
// that contradicts the owner's. Read by the detector and the drain.
export {
  type EmailCheckReason,
  type EmailEndpoint,
  EMAIL_EVIDENCE,
  EMAIL_HELD_SCORE,
  emailHoldReason,
  holdEmailEvidence,
} from './utils/emailIdentity';
// What tells one person from others, read off their own row: what a forget
// records, and what a contact sync asks about before it creates anybody.
export { isForgottenPerson, type PersonIdentifier, statedIdentifiers } from './utils/personIdentifiers';
// Phone numbers as duplicate evidence. The same arrangement as profile URLs:
// one adjudicator, read by the duplicate detector and by the auto-merger's
// live re-check, and the only producer of a 0.95 phone item.
export {
  type GivenNameRelation,
  type LivePhoneSupport,
  type NanpNumberClass,
  type ParsedPhone,
  type PhoneBasis,
  type PhoneCheckReason,
  type PhoneClaimE164Row,
  type PhoneEvidenceItem,
  type PhoneFacts,
  type PhoneFactsCorpusRow,
  type PhoneLine,
  type PhoneParseStatus,
  type PhonePlaceholder,
  type PhoneReading,
  type PhoneRegion,
  type PhoneUnusableReason,
  type PhoneVerdict,
  type RevalidatedPhoneEvidence,
  FAX_FACT_PROPERTY_KEYS,
  NANP_TIMEZONES,
  PHONE_CLAIM_E164_SQL,
  PHONE_EVIDENCE,
  PHONE_FACTS_CORPUS_SQL,
  PHONE_FACT_PROPERTY_KEYS,
  PHONE_IDENTITY_SCORES,
  PHONE_LINE_MAX_IDENTITIES,
  PHONE_MAX_HOLDERS,
  PHONE_REGION_CORROBORATION,
  PhoneHolders,
  applyPhoneVerdict,
  capUnadjudicatedPhones,
  carriedPhoneLines,
  classifyPhoneName,
  derivePhoneRegion,
  extractPhoneFacts,
  generationalSuffix,
  givenNameRelation,
  isNanpE164,
  isPhoneEvidenceKind,
  isPlaceholderPersonName,
  nanpNumberClass,
  parsePhone,
  phoneCorpusFacts,
  phoneEvidenceFor,
  phoneEvidenceNumbers,
  phoneFactsSqlObject,
  revalidatePhoneEvidence,
  sharedPhoneLines,
  statedPhoneNumbers,
} from './utils/phoneIdentity';
