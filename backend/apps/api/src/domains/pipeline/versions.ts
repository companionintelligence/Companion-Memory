import { STAGE_IDS, type StageId } from './constants';
// The derivation, imported rather than re-implemented. This is the ONLY edge
// from `versions.ts` into `stages/`, and it is deliberately one-way: `EmbedStage`
// must not import this file back, or `no-circular` in `.dependency-cruiser.mjs`
// fails the build. See {@link STAGE_VERSIONS}' entry for `index.embed`.
import { embedStageVersion } from './stages/index/EmbedStage';

/**
 * A declared stage version: a literal integer, or a zero-arg thunk returning one.
 *
 * MOST stages have a version a human bumps by hand, and for those the literal is
 * strictly better — it is one integer in one diff, and reviewing the bump means
 * reading the same line the enricher's change touched.
 *
 * Some stages do not, and `index.embed` is the reason this union exists. Its
 * version is a function of `(config.embedding.model, pgvector width)`, because
 * changing the embedding model MUST make every existing row stale — cosine
 * distance between two models' vectors is meaningless, so a mixed index is
 * silently wrong. No human-maintained integer expresses that: it works only if
 * whoever changes `CI_EMBED_MODEL` also remembers to bump a number in this file,
 * and the whole subsystem exists because "someone will remember" is not a
 * mechanism.
 *
 * A thunk keeps the derivation next to the thing it derives from — in
 * `EmbedStage.ts`, beside the model-generation table it reads — while leaving
 * this map COMPLETE and diff-reviewable. That completeness is not cosmetic:
 * `StageRegistry`'s boot guard compares this map's keys against
 * `STAGE_REGISTRY`'s, so a stage whose version lived only in its own file would
 * have to be omitted here, and the guard would then have to be weakened for
 * every stage.
 *
 * The thunk is resolved — never trusted — by {@link stageVersion}, which applies
 * the same integer >= 1 check a literal gets. A derivation that returns 0 or a
 * fraction is exactly the latent bug the guard below already documents; being
 * computed rather than typed makes it more likely, not less.
 */
export type StageVersion = number | (() => number);

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * THE RE-RUN WATERMARK. THIS FILE IS THE POINT OF THE WHOLE REBUILD.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * **Incrementing an integer in this map re-processes every existing row for
 * that stage.** There is no backfill script, no `DELETE FROM`, no truncate, no
 * `retryNull` flag, no `forced` boolean. One integer, one commit.
 *
 * Why the rebuild exists: before the ledger, every stage encoded "has this
 * run?" as a nullability predicate on the column it writes —
 * `location_coordinates IS NULL`, `width IS NULL`, `LEFT JOIN
 * ci_search.embeddings ... WHERE e.entity_id IS NULL`,
 * `cardinality(to_entity_ids) = 0`. The predicate that FINDS work is the
 * predicate that DECLARES it done, so the first answer an enricher ever
 * produced was permanent and improving the enricher could not repair history. A
 * better geocoder, a better embedding model, a fixed participant matcher: all
 * of them applied only to rows that happened to arrive afterwards.
 *
 * `ci.pipeline_state.stage_version` breaks that. Candidate selection asks the
 * LEDGER (`stage_version < $current`) instead of asking the output column, so
 * the answer already written is irrelevant to whether the row is eligible.
 *
 * ── How to bump ────────────────────────────────────────────────────────────
 *
 * 1. Change the enricher.
 * 2. Increment its integer here, in the same commit. The version and the code
 *    that justifies it must be reviewable together, or nobody can tell which
 *    version produced which answer.
 * 3. Dry-run first. On a single appliance sharing one Ollama host process with
 *    interactive chat, HBPE and the summary sidecar, a careless bump on an
 *    embedding stage is hours of contended GPU time. Get the candidate count
 *    before you get the bill.
 *
 * ── Rules ──────────────────────────────────────────────────────────────────
 *
 * **Versions only ever go UP.** Rolling one back leaves already-processed rows
 * looking stale-forward — their `stage_version` exceeds the current one, so
 * `stage_version < $current` is false and they are never re-selected again,
 * including by the *next* bump until it passes the abandoned high-water mark. A
 * bad version is superseded by v+1; it is never reverted.
 *
 * **Versions start at 1, never 0.** `claim()` deliberately does not stamp
 * `stage_version`, so a row claimed by a worker that then died keeps the
 * INSERT default of 0. With a minimum live version of 1, `stage_version < 1`
 * re-selects that stranded row on the next sweep. A stage at version 0 would
 * make crashed-mid-slice entities permanently invisible — the exact failure
 * mode the ledger exists to eliminate. Enforced at module load below.
 *
 * **Every id here must be in the registry, and vice versa.** Enforced at boot
 * by `StageRegistry` (see `services/StageRegistry.ts`).
 *
 * ── Adding a stage ─────────────────────────────────────────────────────────
 *
 * Four lines in four files: the id in `constants.ts`, the version here, the
 * token in `STAGE_REGISTRY`, and the provider binding in `stageProviders`
 * (`index.ts`). The boot guard names the first three; it structurally cannot see
 * the fourth, because it compares two maps and a stage missing from both looks
 * consistent — so `__tests__/stageWiring.spec.ts` finds stage classes on disk
 * and fails on any that is not wired all the way through.
 */
export const STAGE_VERSIONS: Record<StageId, StageVersion> = {
  /**
   * v1 — initial conversion of `MediaDimensionsBackfillListener` onto the
   * ledger. Probes `ci.files` originals via sharp (images) / ffprobe (video).
   *
   * Bump when the probe can read something it previously could not — HEIC
   * support, a new container, a fixed rotation/EXIF orientation reading. Rows
   * recorded `skipped: probe_failed` under the old version are re-probed, which
   * is precisely what today's `width IS NULL` predicate can never express: it
   * cannot distinguish "not probed yet" from "probed and unreadable".
   *
   * v2 — the probe moved from sharp's bundled libvips to the system `vips`
   * tools (VipsService). HEIC now reads: sharp's libheif had no HEVC decoder,
   * so every iPhone original probed as unreadable.
   *
   * Bump `MEDIA_DIMENSIONS_STAGE_VERSION` in
   * `domains/maintenance/mediaDimensionsCandidates.ts` with it (a spec there
   * fails until you do).
   */
  [STAGE_IDS.ENRICH_MEDIA_DIMENSIONS]: 2,

  /**
   * v1 — first ledger-driven run of the preview generator (`FilePreviewService`,
   * the same sharp / ffmpeg path the upload listener uses).
   *
   * v2 — sharp replaced by the system `vips` tools (VipsService). HEIC decodes
   * now (52 of 53 HEIC originals in the first imported library were recorded
   * `undecodable` under v1 and are re-offered by this bump).
   *
   * Bump when the generator can decode something it previously could not, or
   * when the preview itself changes shape (size, format, frame choice for
   * video). Note the stage's source predicate excludes files that already
   * carry a PREVIEW, so a bump re-offers only the preview-LESS corpus; a
   * change that must re-render existing previews needs the predicate widened
   * too — see FilePreviewStage.
   */
  [STAGE_IDS.ENRICH_FILE_PREVIEW]: 2,

  /**
   * v1 — first run of the playback-rendition generator (`VideoPlaybackService`:
   * software x264 at 1080p max, HDR tone-mapped to BT.709, AAC audio).
   *
   * Bump when the codec rule changes (a codec added to or removed from
   * `BROWSER_SAFE_VIDEO_CODECS`), when ffmpeg can decode something it
   * previously could not (`transcode_failed` skips are re-offered), or when
   * the rendition itself changes shape. As with file_preview, the source
   * predicate excludes originals that already carry a PLAYBACK child, so a
   * bump re-offers only the rendition-less corpus; re-encoding existing
   * renditions needs the predicate widened — see VideoPlaybackStage.
   */
  [STAGE_IDS.ENRICH_VIDEO_PLAYBACK]: 1,

  /**
   * v1 — oEmbed (YouTube/Spotify/Vimeo/SoundCloud/Dailymotion/X), Wikidata +
   * Wikipedia for Netflix + Prime titles, OpenGraph with oEmbed discovery for
   * the rest. Bump when a resolver's ANSWER for an unchanged key changes (new
   * field, better entity pick); the `ci.unfurls` row's expiry — not this —
   * governs re-fetching.
   *
   * v2 — streaming titles moved from TMDB to Wikidata/Wikipedia (licence), and
   * poster copies are real objects now (v1 wrote `ci.files` rows with no bytes).
   * v1 never shipped; its rows were cleared by hand on the one dev database
   * that had them, and this bump re-offers every row so they are re-resolved.
   *
   * v3 — Hulu titles resolve through Wikidata like Netflix's, and the
   * Wikidata answer now carries the providers' own pages (`watch_links`:
   * Hulu / Netflix / Prime Video ids, see embed/watchLinks.ts) — a changed
   * answer for every streaming key. Hulu content rows had already matched the
   * predicate (their `hulu:title:` URI is an external_uri) and were ledgered
   * `skipped / no_resolve_target` at v2 — terminal, so only a bump re-offers
   * them.
   *
   * Disney+ (2026-09) joined at v3 without a bump: its rows are new, so
   * nothing was ledgered terminal, and the Disney+ watch link a shared work's
   * cached answer lacks arrives when that row's expiry refreshes it.
   */
  [STAGE_IDS.ENRICH_UNFURL]: 3,

  /**
   * DERIVED, not chosen — the one entry in this map nobody bumps by hand.
   *
   * `embedStageVersion()` reads `config.embedding.model` and the pgvector column
   * width and looks the pair up in `EMBED_MODEL_GENERATIONS`, so switching
   * `CI_EMBED_MODEL` to a declared model IS the re-embed: every row recorded at
   * the old model's generation fails `stage_version < $current` on the next
   * sweep. Nothing here to bump; the line to add lives beside the derivation, and
   * `embedStageVersion()` throws at boot naming it if the configured model has no
   * generation.
   *
   * A thunk rather than `embedStageVersion()` evaluated here, for one reason
   * that matters and one that does not:
   *
   *  - **Load order.** A call at this line would run while the module graph is
   *    still being built. It happens to be safe today (the import is one-way), but
   *    it makes an ordinary-looking import edge load-bearing, and the failure if
   *    it ever stops being safe is a `ReferenceError` in a constants file at boot.
   *  - It also lets a test resolve the map without a live embedding config —
   *    convenient, not the point.
   */
  [STAGE_IDS.INDEX_EMBED]: () => embedStageVersion(),

  /**
   * DERIVED like `index.embed`, and from the SAME derivation: every dense-embed
   * stage writes the same `vector(768)` column with the same configured model,
   * so they rise together — one `CI_EMBED_MODEL` switch re-embeds every type's
   * corpus, not just content's.
   */
  [STAGE_IDS.INDEX_EMBED_COMMUNICATION]: () => embedStageVersion(),
  [STAGE_IDS.INDEX_EMBED_EVENT]: () => embedStageVersion(),
  [STAGE_IDS.INDEX_EMBED_ITEM]: () => embedStageVersion(),
  [STAGE_IDS.INDEX_EMBED_PERSON]: () => embedStageVersion(),
  [STAGE_IDS.INDEX_EMBED_FILE]: () => embedStageVersion(),
  [STAGE_IDS.INDEX_EMBED_BROWSER_ACTIVITY]: () => embedStageVersion(),

  /**
   * v1 — initial conversion of the listeners' tsvector half onto the ledger.
   *
   * Bump a type's entry when its weighted-text recipe in
   * `search-ingress/searchTexts.ts` changes (a new field indexed, a weight
   * moved): the bump re-vectors that type's corpus — local Postgres work, no
   * provider, no bill — without touching its embeddings.
   */
  /**
   * v2 (every device-indexed type, 2026-10-19) — the statement now also writes
   * the row's plain-text document to `ci_search.mobile_search_documents`
   * (migration 20261019212935). Re-running the stage is how an existing
   * install's corpus gets its documents; nothing else backfills them.
   */
  [STAGE_IDS.INDEX_VECTOR]: 2,
  [STAGE_IDS.INDEX_VECTOR_COMMUNICATION]: 2,
  /**
   * v3 (2026-10-29) — a photo or video event's recipe gained its capture month,
   * year and season (`eventWeightedTexts`), so an ask for "photos from October"
   * finds it. Re-running the stage is how photos already indexed get them.
   */
  [STAGE_IDS.INDEX_VECTOR_EVENT]: 3,
  /** v2 — the recipe gained the last-seen place name (weight 8). v3 — documents, as above. */
  [STAGE_IDS.INDEX_VECTOR_ITEM]: 3,
  [STAGE_IDS.INDEX_VECTOR_PERSON]: 2,
  /**
   * v3 (2026-11-07): the file name is also indexed split into its words
   * (`fileNameWords`), so `lighthouse` finds `os-plan-lighthouse.jpg`.
   * Postgres reads the whole name as one host/file token, so before this only
   * the exact full name matched. The bump rewrites every file's tsvector. It
   * touches no embedding, and no device document: the split words are
   * `vectorOnly`, so the document upsert finds nothing changed and no phone is
   * sent the row again.
   */
  [STAGE_IDS.INDEX_VECTOR_FILE]: 3,
  /**
   * v2 (2026-10-23) — browser activity became a device-indexed type. The
   * statement already wrote documents for the listed types; the bump re-runs
   * the stage so every existing visit gets its record (title, url, a
   * description) without touching its embedding. This is the only backfill
   * for the type: the maintenance sweep skips rows the pipeline ledger covers.
   */
  [STAGE_IDS.INDEX_VECTOR_BROWSER_ACTIVITY]: 2,

  /**
   * v1 — initial writer for `ci.position`'s seven address columns.
   *
   * A LITERAL that mirrors a derivation, which is the third shape and needs its
   * own note. `PositionReverseStage` computes `POSITION_REVERSE_VERSION` from two
   * generations (the reverse-geocode provider, and this stage's
   * component-to-column rule) and cross-checks it against the number here,
   * throwing if they disagree. So the derivation is the authority and this entry
   * is its reviewable mirror — bump a generation there and this line in the same
   * commit.
   *
   * Not a thunk, deliberately: the derivation lives in a file that imports
   * `@ci/domains/geocode`, and a thunk would make every importer of this
   * constants module pull the geocode domain's graph in behind it. The literal
   * costs one line of duplication, guarded by a throw.
   */
  [STAGE_IDS.ENRICH_POSITION_REVERSE]: 1,

  /**
   * v1 — initial conversion of `GeocodeBatchListener`'s forward sweep.
   *
   * A LITERAL mirroring a derivation, the same shape as
   * `enrich.position_reverse`: `GeocodeStage` computes its version from the
   * forward-provider generation plus its own result-rule generation, and throws
   * at module load if this line disagrees. Not a thunk, for the reason given
   * above — that derivation lives in a file importing `@ci/domains/geocode`, and
   * a thunk would drag that whole graph behind every importer of this module.
   */
  [STAGE_IDS.ENRICH_GEOCODE]: 1,

  /**
   * v1 — initial writer for `ci.events.location_name` from a coordinate.
   *
   * A LITERAL mirroring a derivation, the same shape as its two siblings:
   * `EventReverseStage` computes its version from
   * `REVERSE_GEOCODE_PROVIDER_GENERATION` — the SAME term
   * `enrich.position_reverse` derives from, imported rather than re-declared, so
   * a provider swap re-opens both tables or neither — plus its own rule
   * generation, and throws at module load if this line disagrees. Not a thunk,
   * for the reason given above.
   */
  [STAGE_IDS.ENRICH_EVENT_REVERSE]: 1,

  /**
   * v1 — initial conversion of `LocationEstimateService.estimateBatch`.
   *
   * Also a literal mirroring a derivation, and the derivation's second term is
   * the forward-geocode provider generation: an estimate is a COPY of a donor's
   * coordinate, so improving the geocoder makes every estimate stale. Bumping
   * the provider generation therefore bumps BOTH stages — which is the point,
   * and means this line moves whenever `enrich.geocode`'s does.
   *
   * v2 — ESTIMATE_RULE_GENERATION 2: an event with its own `location_name` is
   * skipped (`has_location_name`) instead of borrowing a neighbour's coordinate.
   * The bump re-decides every row under the new rule; the estimates v1 wrote
   * onto named events, and the place links built on them, are withdrawn by
   * migration 20260930035044_clear_estimates_on_events_with_own_location.
   *
   * v3 — ESTIMATE_RULE_GENERATION 3: donors and targets must be events that
   * happened (`eventHappenedSql`). A cancelled, no_show or skipped event, a
   * prediction, or a Takeout reservation marked cancelled no longer lends its
   * coordinate, and no longer receives an estimate. The bump re-derives every
   * earlier estimate from the donors that are left.
   */
  [STAGE_IDS.ENRICH_ESTIMATE_LOCATION]: 3,

  /**
   * v1 — initial conversion of the three participant backfills.
   *
   * Two literals mirroring ONE derivation, which is why they must move
   * together: `PersonLinkStage` computes `PERSON_LINK_VERSION` from three
   * generations (the identifier rule, the match rule, the projection rule) and
   * throws at module load if EITHER of these lines disagrees. So the derivation
   * is the authority and these entries are its reviewable mirror — bump a
   * generation there and both of these lines in the same commit.
   *
   * Not thunks, for the reason `enrich.position_reverse` gives: that file
   * imports `@ci/domains/graph` for the shared normalisation rule, and a thunk
   * would drag the graph domain's whole module graph behind every importer of
   * this constants module.
   *
   * A bump here is the fix for the fill-only-NULL guard all three services
   * shared: it re-opens every row, INCLUDING the ones already carrying a
   * partial link, so a message whose other four recipients finally have
   * contacts gets them.
   *
   * v2 — PERSON_PROJECTION_RULE_GENERATION 2: the plural projection merges into
   * the column instead of replacing it (see PersonLinkStage.ts). The bump
   * re-links every row under the merge, which also repairs the rows v1 cut
   * down to a single recipient.
   *
   * v3 — IDENTIFIER_RULE_GENERATION 2: the shared `normalizePhone` refuses a
   * value carrying an extension. Every claim is re-adjudicated against an index
   * that no longer holds keys truncated from office lines (see migration
   * 20260930020117_refuse_phone_extension_join_keys).
   */
  [STAGE_IDS.ENRICH_PERSON_LINK]: 3,
  [STAGE_IDS.ENRICH_EVENT_PERSON_LINK]: 3,

  /**
   * v2 — self claims track the record (a claim the record no longer states is
   * retracted), and records now state every email and phone a contact card
   * gives (staging's contactIdentifiers; migration 20260930022046 for rows
   * already imported), so every Person is re-read.
   *
   * v3 — PERSON_SELF_CLAIM_GENERATION 3: the shared `normalizePhone` refuses a
   * value carrying an extension. Generation 2 already shipped for the tracking
   * change, so this bump is what re-reads a Person whose claim is still the
   * truncation (migration 20260930020117 deletes those claims).
   *
   * v1 — initial self-claim producer (PERSON_SELF_CLAIM_GENERATION in
   * PersonSelfClaimStage.ts). Bump alongside that generation.
   */
  [STAGE_IDS.ENRICH_PERSON_SELF_CLAIM]: 3,

  /** v2 — reddit added to SOURCE_TIME_SPECS. Bump when it gains a source; only a bump re-opens a skip. */
  [STAGE_IDS.CLEAN_TEMPORAL_REPAIR]: 2,

  /**
   * v8 — DUPLICATE_CANDIDATE_GENERATION bumped to 3: the claim population
   * changed under the detector — self claims now carry every email and phone
   * a contact card states, and stale ones are retracted — so every person is
   * re-examined (behind enrich.person_self_claim, which STAGE_DEPENDENCIES
   * orders first). Released together with v7; both bumps are in the sum.
   *
   * v7 — DUPLICATE_SCORING_GENERATION bumped to 6: a number a Person's record
   * files as a fax (`properties.Faxes`, from the vCard parser's `TEL;TYPE=FAX`)
   * is never phone evidence. One office's fax is on every card from that
   * office, and it had proposed two colleagues as one person at 0.85.
   *
   * v6 — DUPLICATE_SCORING_GENERATION bumped to 5: a properties-based phone
   * tier (memory/utils/phoneIdentity.ts). Person `Phones`/`phones`/`phone` and
   * numeric display names are parsed to E.164 — stated forms, or a valid
   * geographic NANP number under a derived owner region that the corpus
   * corroborates and that yields to any foreign-stated form — and graded by
   * first given name, generational suffix, line census, holder cap and owner
   * and self exclusion: 0.95 only on a clean exact, 0.85 + `phone_check`
   * otherwise. The claim pass's unguarded E.164 tier is capped at 0.85, and
   * the profile veto is still applied last.
   *
   * v5 — DUPLICATE_SCORING_GENERATION bumped to 4: profile_url evidence
   * (LinkedIn /in/ URLs from URL/URLs/Notes `URL:` lines). Equal, corroborated
   * URL sets score 0.95 (folded by MergeCandidateService); a disjoint or
   * partial set vetoes every pair, email pairs included. v4 was token-subset
   * name overlap; v3 phone E.164 adjudication; v2 enrich.person_self_claim
   * widening the evidence set. A bump rescores pending candidates; it never
   * resurrects a rejected pair.
   */
  [STAGE_IDS.CLEAN_DUPLICATE_DETECT]: 8,

  /**
   * v1 — initial owned-unit detector. A literal mirroring the derivation in
   * `ObjectDuplicateDetectStage.ts`, which throws at module load if this line
   * disagrees: OBJECT_DUPLICATE_SCORING_GENERATION (the per-reason scores) +
   * OBJECT_DUPLICATE_CANDIDATE_GENERATION (the applicability predicate AND the
   * `keys` CTE in `ObjectDuplicateService.findDuplicateGroups`, which has no
   * version of its own) - 1.
   */
  [STAGE_IDS.CLEAN_OBJECT_DUPLICATE_DETECT]: 1,

  /**
   * v1 — initial identifier canonicaliser. Deliberately NOT tied to
   * IDENTITY_SPEC_VERSION, which versions the object identity ladder.
   *
   * v3 — a literal mirroring the derivation in `IdentifierNormalizeStage.ts`
   * (IDENTIFIER_RULE_GENERATION + E164_RULE_GENERATION - 1), which throws at
   * module load if this line disagrees. Both generations moved to 2 together:
   * `normalizePhone` and `toE164` refuse a value carrying an extension.
   */
  [STAGE_IDS.CLEAN_IDENTIFIER_NORMALIZE]: 3,

  /**
   * v1 — initial single-valued contradiction audit. A literal mirroring the
   * derivation in `SingleValuedEdgeAuditStage.ts`, which throws at module load
   * if this line disagrees: SINGLE_VALUED_AUDIT_RULE_GENERATION, which versions
   * `SINGLE_VALUED_RELATIONSHIP_TYPES` together with the overlap test.
   *
   * Expect to bump this OFTEN and deliberately. The declared type set starts at
   * one entry (`LIVES_IN`) and the whole purpose of the stage is to tell us
   * which other types belong in it; adding one and bumping here is how the
   * corpus gets re-counted under the wider rule. A bump costs one Postgres
   * group-by per slice and nothing else — no provider, no bill.
   */
  [STAGE_IDS.CLEAN_SINGLE_VALUED_EDGE_AUDIT]: 1,

  /**
   * v1 — place promotion. Derives from the forward-geocode generation: a better
   * provider makes every hierarchy provisional. Cheap to bump — no provider call.
   *
   * Still v1 after events that did not happen left `PROMOTE_PLACE_SOURCE`. That
   * narrowed which rows the sweep offers, and a bump re-offers only rows the
   * predicate admits, so it could not have withdrawn one of the links written
   * earlier. Migration
   * 20261001153044_withdraw_place_links_from_events_that_did_not_happen does.
   */
  [STAGE_IDS.PROMOTE_PLACE]: 1,

  /**
   * v1 — the same promotion over `ci.position`. A literal mirroring the
   * derivation in `PositionPlacePromoteStage.ts`, which throws at module load
   * if this line disagrees: POSITION_PLACE_LINK_RULE_GENERATION (its own rule)
   * + PLACE_PROMOTION_RULE_GENERATION (the clustering key and hierarchy fold it
   * SHARES with `promote.place`, so the two never mint two nodes for one venue)
   * + POSITION_REVERSE_VERSION (which writes both of its inputs — the name, and
   * the cached address components behind the hierarchy) - 2. Bump a generation
   * there and this line in the same commit.
   */
  [STAGE_IDS.PROMOTE_PLACE_POSITION]: 1,

  /** v1 — object promotion. A literal: this stage reads nothing another stage produces. Bump when extractPurchase changes. */
  [STAGE_IDS.PROMOTE_OBJECT]: 1,

  /**
   * v3 — scan-sighting promotion. A literal: this stage reads `capture.scan`
   * metadata, which arrives whole from `/v1/events` and is rewritten by
   * nothing. Bump when `extractScanObjects` or `extractMeshObjects` changes
   * what it pulls out of a scan. v1 read `{label, position}`; v2 also keeps the
   * oriented box Companion Scan now sends for each object
   * (`attributes.scan_box`), and its one re-promotion updates v1's sightings in
   * place. v3 reads `metadata.mesh_objects` (the Tags) as well as `objects`.
   */
  [STAGE_IDS.PROMOTE_OBSERVATION]: 3,

  /**
   * v3 — deterministic edge projection, all legs. Literals mirroring
   * derivations in `EdgePromoteStage.ts`, which throw at module load if any
   * line disagrees. The communication leg derives from the edge-matrix
   * generation + PERSON_LINK_VERSION (its edges are a COPY of the linker's
   * columns, so a linker bump re-projects); the event leg additionally tracks
   * PROMOTE_PLACE_VERSION (`location_entity_id` is that stage's output); the
   * object and observation legs track PROMOTE_OBJECT_VERSION; the position
   * leg tracks PROMOTE_PLACE_POSITION_VERSION (`ci.position.location_entity_id`
   * is that stage's output — it had no writer at all until it landed); the
   * content, receipt and device legs have no versioned producer (importers,
   * extraction and device registration fill their columns), so they are the
   * matrix generation alone. v3 = matrix generation
   * 3: the matrix now covers every entity-linkage pair in the schema —
   * receipts, object observations, positions and devices gained rules. Bump a
   * producer's generation and the matching line here in the same commit.
   *
   * v4 = matrix generation 4: LOCATED_AT/DOCUMENTS canonical storage, Place and
   * File hierarchy legs.
   *
   * v5 = matrix generation 5: communication.has_attachment (File -ATTACHED_TO->
   * Communication).
   *
   * v6 = matrix generation 6: communication.has_content_attachment (Content
   * -ATTACHED_TO-> Communication), the content half of the same column.
   */
  // v7 for the two person-fed legs: PERSON_LINK_VERSION moved 1 -> 2 (the
  // plural projection merges instead of replacing), and these legs derive
  // their version from it, so the edges are re-projected from the repaired
  // link columns. The other legs have no person producer and stay at 6.
  //
  // v8 for the same two legs: PERSON_LINK_VERSION moved 2 -> 3 (the shared
  // phone key refuses extensions). The projection only ever adds edges, so the
  // ones a truncated key had produced are deleted by migration
  // 20260930020117_refuse_phone_extension_join_keys, not by this re-run.
  [STAGE_IDS.PROMOTE_EDGE_COMMUNICATION]: 8,
  [STAGE_IDS.PROMOTE_EDGE_EVENT]: 8,
  [STAGE_IDS.PROMOTE_EDGE_CONTENT]: 6,
  [STAGE_IDS.PROMOTE_EDGE_OBJECT]: 6,
  [STAGE_IDS.PROMOTE_EDGE_RECEIPT]: 6,
  [STAGE_IDS.PROMOTE_EDGE_OBSERVATION]: 6,
  [STAGE_IDS.PROMOTE_EDGE_POSITION]: 6,
  [STAGE_IDS.PROMOTE_EDGE_DEVICE]: 6,
  [STAGE_IDS.PROMOTE_EDGE_FILE]: 6,
  [STAGE_IDS.PROMOTE_EDGE_PLACE]: 6,
};

/**
 * Collapse a declared version — literal or thunk — to the integer the ledger
 * stores, and refuse anything that is not one.
 *
 * The check catches the two mistakes that are invisible until a sweep silently
 * returns nothing: a version of 0 (which makes crash-stranded `running` rows
 * unreclaimable, see above) and a non-integer (`stage_version` is `INTEGER` in
 * Postgres, so `1.5` would silently truncate to 1 and a "bump" would be a
 * no-op).
 *
 * It applies to a THUNK'S RESULT exactly as it applies to a literal, which is
 * the whole reason resolution lives in one function. A literal is wrong only if
 * someone typed it wrong, and a reviewer sees the digit; a derived version is
 * wrong whenever the arithmetic behind it is, and nobody sees anything. Trusting
 * the computed one and checking the typed one would have it backwards.
 */
function resolveDeclaredVersion(stageId: string, declared: StageVersion): number {
  const version = typeof declared === 'function' ? declared() : declared;

  if (!Number.isInteger(version) || version < 1) {
    throw new Error(
      `STAGE_VERSIONS["${stageId}"] must ${typeof declared === 'function' ? 'derive' : 'be'} an ` +
        `integer >= 1, got ${String(version)}. Version 0 makes rows stranded in status='running' ` +
        `unreclaimable by the staleness sweep, and a fractional version truncates to an integer in ` +
        `Postgres so the bump would be a no-op.`,
    );
  }

  return version;
}

/**
 * Boot-time guard: every declared version resolves to a positive integer.
 *
 * Throwing at module load fails the boot loudly rather than degrading the ledger
 * quietly. Thunks are INVOKED here rather than left for the first sweep: a
 * derivation that cannot produce a version is a stage that cannot run, and the
 * appliance should say so at startup — on the operator's terminal — instead of
 * inside a worker on whichever machine reaches that stage first.
 *
 * That does mean an undeclared `CI_EMBED_MODEL` fails the whole boot, not just
 * `index.embed`. Deliberate: `EmbedStage` would have thrown from its constructor
 * during module construction anyway, and a mis-set embedding model is not a
 * condition to run an appliance in.
 */
for (const [stageId, declared] of Object.entries(STAGE_VERSIONS)) {
  resolveDeclaredVersion(stageId, declared);
}

/**
 * The current version of a stage.
 *
 * Throws rather than defaulting, because a missing version is not a version of
 * 0 — it is a stage nothing can ever mark stale, and defaulting would bury that
 * as normal operation.
 *
 * Resolved on every call, not memoised. A thunk is cheap (a map lookup), and
 * caching would quietly re-introduce the drift the union exists to remove: a
 * stage whose derivation changed mid-process would keep reporting the version it
 * happened to be asked for first. Callers that must not see a version move
 * mid-flight — every `Stage` implementation — capture it once at construction,
 * which is a decision about that stage's lifecycle rather than about this map.
 */
export function stageVersion(stageId: string): number {
  const declared = STAGE_VERSIONS[stageId as StageId];

  if (declared == null) {
    throw new Error(
      `No STAGE_VERSIONS entry for stage "${stageId}". Every stage must declare a version; ` +
        `see domains/pipeline/versions.ts.`,
    );
  }

  return resolveDeclaredVersion(stageId, declared);
}
