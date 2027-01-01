import { DEAD_LETTER_QUEUE } from './constants';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * WHAT EACH JOB ACTUALLY DOES.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * The queue is named after its mechanism and the event after its trigger, so a
 * dashboard built from raw names tells an operator that `file.uploaded` is on
 * `image-description` — two facts that, together, still do not say what the
 * appliance is doing or whether it matters. Watching a live box, the entire
 * memory system reads as an undifferentiated wall of `file.uploaded`,
 * `preview.generated` and `smart.rotation.work`.
 *
 * This is the missing layer: for every event the codebase can emit, what it
 * does in plain language, which part of the system it belongs to, and whether a
 * human is waiting on it. The UI groups and filters by `category`, so "what is
 * happening in the memory system right now" becomes a question with an answer.
 *
 * Keeping it as data rather than scattering labels through the frontend means
 * the API can group by category in SQL, and an event that gains a listener
 * without gaining an entry here shows up as `unclassified` rather than silently
 * looking like everything else.
 */

/**
 * The part of the appliance a job belongs to.
 *
 * Deliberately coarse. These are the buckets an operator actually reasons in
 * when something is slow or stuck — not the module layout.
 */
export const JOB_CATEGORIES = {
  /** Making things findable: search index writes and embeddings. */
  search: 'search',
  /** Turning raw captures into memory: parsing, previews, dimensions, detection. */
  ingest: 'ingest',
  /** Adding meaning: descriptions, geocoding, location estimates, inference. */
  enrich: 'enrich',
  /** The life graph: people, places, visits, relationships. */
  graph: 'graph',
  /** The staged pipeline (index → enrich → embed) and its control plane. */
  pipeline: 'pipeline',
  /** Pulling data in from connected accounts. */
  import: 'import',
  /** Talking to a model: chat summaries, answer inference. */
  llm: 'llm',
  /** Feed, questions, dossier — what the companion shows the user. */
  personalization: 'personalization',
  /** Plan automation: memory todo scan, process, event revise, verify-done. */
  planning: 'planning',
  /** Housekeeping: rotation, dead letters, telemetry, backfills. */
  maintenance: 'maintenance',
} as const;

export type JobCategory = (typeof JOB_CATEGORIES)[keyof typeof JOB_CATEGORIES];

export interface JobTypeDescriptor {
  /** Short human name for a table cell. */
  readonly label: string;
  readonly category: JobCategory;
  /** One sentence: what this job does, and why it exists. */
  readonly description: string;
  /**
   * True when a person is plausibly waiting on this right now — a chat turn, an
   * upload showing a spinner. Lets the UI separate "the box is busy" from "the
   * box is busy with something someone asked for".
   */
  readonly interactive?: boolean;
}

/**
 * What {@link describeJob} may report, as opposed to what a table entry may
 * DECLARE.
 *
 * A row can turn out to have no classification at all — no event name, or an
 * event this file has never heard of — and the honest answer for it is
 * {@link UNCLASSIFIED_CATEGORY}. A {@link JobTypeDescriptor} written into
 * {@link JOB_TYPES} still may not say that, which is why the widening lives
 * here on the RESULT type rather than on the table's: `unclassified` is
 * something a row can be found to be, never something an author can choose.
 */
export type JobRowCategory = JobCategory | typeof UNCLASSIFIED_CATEGORY;

export interface ResolvedJobDescriptor extends Omit<JobTypeDescriptor, 'category'> {
  readonly category: JobRowCategory;
}

/**
 * Entity lifecycle events all mean the same thing to the search index, so they
 * are generated rather than written out 40 times.
 */
function searchIndexTypes(entity: string, label: string): Record<string, JobTypeDescriptor> {
  const verbs: Array<[string, string]> = [
    ['created', `Index a new ${label} for search`],
    ['updated', `Re-index an edited ${label}`],
    ['deleted', `Remove a deleted ${label} from the search index`],
  ];

  return Object.fromEntries(
    verbs.map(([verb, description]) => [
      `${entity}.${verb}`,
      {
        label: `${label} ${verb}`,
        category: JOB_CATEGORIES.search,
        description,
      } satisfies JobTypeDescriptor,
    ]),
  );
}

export const JOB_TYPES: Readonly<Record<string, JobTypeDescriptor>> = {
  // ── Search index ────────────────────────────────────────────────────────
  ...searchIndexTypes('note', 'note'),
  ...searchIndexTypes('event', 'calendar event'),
  ...searchIndexTypes('item', 'item'),
  ...searchIndexTypes('place', 'place'),
  ...searchIndexTypes('person', 'person'),
  ...searchIndexTypes('concept', 'concept'),
  ...searchIndexTypes('content', 'content record'),
  ...searchIndexTypes('answer', 'answer'),
  ...searchIndexTypes('thread', 'thread'),
  ...searchIndexTypes('message', 'message'),
  ...searchIndexTypes('communication', 'communication'),
  ...searchIndexTypes('browseractivity', 'browsing record'),
  ...searchIndexTypes('position', 'GPS fix'),
  ...searchIndexTypes('product', 'product'),
  ...searchIndexTypes('receipt', 'receipt'),
  'agent-memory.created': {
    label: 'Agent memory saved',
    category: JOB_CATEGORIES.search,
    description: 'Index something the agent chose to remember so it can be recalled later.',
  },
  'agent-memory.deleted': {
    label: 'Agent memory removed',
    category: JOB_CATEGORIES.search,
    description: 'Drop a forgotten agent memory from the search index.',
  },
  'agent-memory.turn-fragments': {
    label: 'Remember a chat turn',
    category: JOB_CATEGORIES.ingest,
    description:
      'Turn one user\u2019s finished chat turns into raw memory fragments, so what was said in chat can be recalled later and compacted into the graph.',
  },

  // ── Ingest ──────────────────────────────────────────────────────────────
  'file.created': {
    label: 'File registered',
    category: JOB_CATEGORIES.ingest,
    description: 'A file record exists; index it so it is searchable by name and metadata.',
  },
  'file.uploaded': {
    label: 'File uploaded',
    category: JOB_CATEGORIES.ingest,
    description:
      'The fan-out point for everything a new file needs: preview generation, document parsing, thing extraction and search indexing all hang off this one event. By far the highest-volume job on the appliance.',
  },
  'file.updated': {
    label: 'File changed',
    category: JOB_CATEGORIES.ingest,
    description: 'Re-index a file whose metadata changed.',
  },
  'file.deleted': {
    label: 'File removed',
    category: JOB_CATEGORIES.ingest,
    description: 'Drop a deleted file from the search index.',
  },
  'preview.generated': {
    label: 'Preview ready',
    category: JOB_CATEGORIES.ingest,
    description:
      'A thumbnail or preview finished rendering. Triggers image description, so a backlog here stalls every downstream vision job.',
  },
  'document.parsed': {
    label: 'Document parsed',
    category: JOB_CATEGORIES.ingest,
    description: 'Text was extracted from a document; index its chunks so the contents are searchable.',
  },
  'cv.detections.captured': {
    label: 'Objects detected',
    category: JOB_CATEGORIES.ingest,
    description: 'Store what the vision model found in a captured frame.',
  },
  'file.video-playback-request': {
    label: 'Video playback rendition',
    category: JOB_CATEGORIES.ingest,
    description:
      "Transcode one uploaded video into the H.264 rendition browsers play (only when its own codec, usually HEVC, needs it). Runs on the worker, one at a time, at about the clip's own length.",
  },
  'file.media-dimensions-backfill-request': {
    label: 'Backfill media dimensions',
    category: JOB_CATEGORIES.ingest,
    description: 'Fill in width and height for media that was imported without them.',
  },

  // ── Enrichment ──────────────────────────────────────────────────────────
  'event.geocode-batch-request': {
    label: 'Geocode locations',
    category: JOB_CATEGORIES.enrich,
    description:
      'Turn place names and coordinates into structured locations. Egresses to a metered provider, so this is rate-limited on purpose.',
  },
  'event.estimate-location-batch-request': {
    label: 'Estimate locations',
    category: JOB_CATEGORIES.enrich,
    description: 'Infer where something happened when it carries no explicit location.',
  },
  'file.image-description-backfill-request': {
    label: 'Backfill image descriptions',
    category: JOB_CATEGORIES.enrich,
    description:
      'Image description was turned back on; re-fire preview.generated for originals still missing a description (skipped while off, or previously failed on a text-only model).',
  },

  // ── Life graph ──────────────────────────────────────────────────────────
  'graph.person.created': {
    label: 'Person added to graph',
    category: JOB_CATEGORIES.graph,
    description: 'Record a newly recognised person as a node in the life graph.',
  },
  'graph.family.members.added': {
    label: 'Family linked',
    category: JOB_CATEGORIES.graph,
    description: 'Connect family relationships between people in the graph.',
  },
  'graph.preference.added': {
    label: 'Preference recorded',
    category: JOB_CATEGORIES.graph,
    description: 'Store something learned about what the user likes or avoids.',
  },
  'graph.preferences.added': {
    label: 'Preferences recorded',
    category: JOB_CATEGORIES.graph,
    description: 'Store a batch of learned preferences.',
  },
  'graph.location.created': {
    label: 'Location added to graph',
    category: JOB_CATEGORIES.graph,
    description: 'Record a place as a node in the life graph.',
  },
  'graph.visit.recorded': {
    label: 'Visit recorded',
    category: JOB_CATEGORIES.graph,
    description: 'Link a person or place to a point in time they were visited.',
  },
  'graph.connection.created': {
    label: 'Connection recorded',
    category: JOB_CATEGORIES.graph,
    description: 'Record a relationship between two people in the graph.',
  },
  'graph.node.upserted': {
    label: 'Graph node written',
    category: JOB_CATEGORIES.graph,
    description: 'Create or update a node in the life graph.',
  },
  'graph.node.updated': {
    label: 'Graph node updated',
    category: JOB_CATEGORIES.graph,
    description: 'Update an existing life-graph node.',
  },
  'graph.node.deleted': {
    label: 'Graph node deleted',
    category: JOB_CATEGORIES.graph,
    description: 'Remove a node from the life graph.',
  },
  'graph.relationship.upserted': {
    label: 'Graph edge written',
    category: JOB_CATEGORIES.graph,
    description: 'Create or update an edge between two life-graph nodes.',
  },
  'graph.relationship.deleted': {
    label: 'Graph edge deleted',
    category: JOB_CATEGORIES.graph,
    description: 'Remove an edge from the life graph.',
  },
  // Filed here rather than beside the two `maintenance.*-backfill-request`
  // sweep kicks under Pipeline: those only enqueue `pipeline.sweep`, while this
  // one writes the stub Person nodes itself.
  'maintenance.person-stub-backfill-request': {
    label: 'Backfill person stubs',
    category: JOB_CATEGORIES.graph,
    description:
      "Walk one user's communications and create a stub Person, with its identifier, for every participant the identifier index does not know yet, so the person-link stage has someone to resolve against. Requested after a bulk import push; a repeat request costs a scan and creates nothing.",
  },

  // ── Pipeline ────────────────────────────────────────────────────────────
  'pipeline.slice': {
    label: 'Pipeline slice',
    category: JOB_CATEGORIES.pipeline,
    description:
      'One batch of entities through one pipeline stage. The unit of work the staged pipeline actually schedules.',
  },
  'pipeline.sweep': {
    label: 'Pipeline sweep',
    category: JOB_CATEGORIES.pipeline,
    description: 'Look for entities whose stage version is behind and queue slices for them.',
  },
  'pipeline.dead_letter.reap': {
    label: 'Harvest dead letters',
    category: JOB_CATEGORIES.pipeline,
    description:
      'Copy exhausted-retry jobs out of the dead-letter queue into a durable table so the failure survives pg-boss retention.',
  },
  'maintenance.graph-edge-backfill-request': {
    label: 'Kick graph-edge sweep',
    category: JOB_CATEGORIES.pipeline,
    description:
      "Start an immediate promote.edge_* sweep for the requesting user so a bulk load's rows reach the graph without waiting for the next scheduled sweep.",
  },
  'maintenance.search-index-backfill-request': {
    label: 'Kick search-index sweep',
    category: JOB_CATEGORIES.pipeline,
    description:
      "Start an immediate embed+vector sweep of the requested entity types for the requesting user so a bulk load's rows become searchable without waiting for the next scheduled sweep.",
  },
  'ingest.coalesce': {
    label: 'Coalesce ingest',
    category: JOB_CATEGORIES.pipeline,
    description:
      'Server-side finish for a bulk /v1 push: a delayed singleton that runs enrichment even if the client never calls finish.',
  },

  // ── Import / ETL ────────────────────────────────────────────────────────
  'connectionSyncJob.execute': {
    label: 'Sync connected account',
    category: JOB_CATEGORIES.import,
    description:
      'Fetch a page of data from a connected provider (mail, calendar, photos). Rate-limited to one endpoint per connection at a time.',
  },
  'connectionSyncJob.transform': {
    label: 'Transform synced data',
    category: JOB_CATEGORIES.import,
    description: 'Map a provider payload into the appliance memory model.',
  },
  'import.stage': {
    label: 'Import stage',
    category: JOB_CATEGORIES.import,
    description: 'One stage of a bulk archive import. Long-running; runs in the worker process.',
  },

  // ── LLM ─────────────────────────────────────────────────────────────────
  'chat.generate': {
    label: 'Generate chat reply',
    category: JOB_CATEGORIES.llm,
    description: 'Run one chat turn on the model. Survives leaving the page; Stop cancels it.',
    interactive: true,
  },
  'chat.summarization': {
    label: 'Summarize conversation',
    category: JOB_CATEGORIES.llm,
    description: 'Condense a chat thread so it fits future prompts.',
  },
  'infer.question.answer': {
    label: 'Infer an answer',
    category: JOB_CATEGORIES.llm,
    description:
      'Answer an open question about the user from what the appliance already knows, rather than asking them.',
  },
  'python.function.run': {
    label: 'Run analysis function',
    category: JOB_CATEGORIES.llm,
    description:
      'Hand work to the Python sidecar (summaries, behavioural pattern extraction). Completion is reported back by webhook, so these sit `active` while the sidecar works.',
  },

  // ── Personalization ─────────────────────────────────────────────────────
  'action.created': {
    label: 'Action suggested',
    category: JOB_CATEGORIES.personalization,
    description: 'A suggested action was generated; queue it for the feed.',
  },
  'summary.created': {
    label: 'Summary ready',
    category: JOB_CATEGORIES.personalization,
    description: 'A summary was generated; queue it for the feed.',
  },
  'context.prompt.persist': {
    label: 'Persist context prompt',
    category: JOB_CATEGORIES.personalization,
    description: 'Save the generated dossier the companion uses to sound like it knows the user.',
  },
  'question.created': {
    label: 'Question raised',
    category: JOB_CATEGORIES.personalization,
    description: 'A new question about the user was raised for the feed.',
  },
  'user.created': {
    label: 'Default searches seeded',
    category: JOB_CATEGORIES.personalization,
    description:
      'Seed the starter saved-search library for a new account so the catalog exists before the first visit to Saved Searches.',
  },

  // ── Planning ────────────────────────────────────────────────────────────
  'planning.todo_scan': {
    label: 'Scan memory for to-dos',
    category: JOB_CATEGORIES.planning,
    description:
      'Recall the last stretch of memory, surface possible to-dos, dedupe against the backlog, and auto-add or propose based on the trust dial.',
  },
  'planning.inbox_scan': {
    label: 'Triage inbox into to-dos',
    category: JOB_CATEGORIES.planning,
    description:
      'Read recent inbound email and messages, surface possible to-dos, and auto-add or propose based on the trust dial. Hands-off may also place them on the calendar.',
  },
  'planning.todo_process': {
    label: 'Process open to-dos',
    category: JOB_CATEGORIES.planning,
    description:
      'Append knowledge, revise, reparent, or close open tasks from stream evidence — or ask on Plan when confidence is low.',
  },
  'planning.event_now': {
    label: 'Revise planned events now',
    category: JOB_CATEGORIES.planning,
    description:
      'As planned blocks enter the present, revise or cancel them when memory shows plans changed.',
  },
  'planning.verify_done': {
    label: 'Verify scheduled work done',
    category: JOB_CATEGORIES.planning,
    description:
      'After a scheduled block ends, look for completion evidence and auto-complete or ask the user on Plan.',
  },
  'planning.fire_reminders': {
    label: 'Fire due reminders',
    category: JOB_CATEGORIES.planning,
    description:
      'Once a minute, claim the reminders that have come due for one user and deliver each as a Web Push notification. A reminder on a task or planned block that is already done, skipped or cancelled is held back, not sent.',
  },
  'task.created': {
    label: 'Task created',
    category: JOB_CATEGORIES.planning,
    description: 'A planning task was created (manual or automation).',
  },
  'task.updated': {
    label: 'Task updated',
    category: JOB_CATEGORIES.planning,
    description: 'A planning task was updated.',
  },
  'task.deleted': {
    label: 'Task deleted',
    category: JOB_CATEGORIES.planning,
    description: 'A planning task was deleted.',
  },
  'agent.task.dispatch': {
    label: 'Dispatch to OpenClaw',
    category: JOB_CATEGORIES.planning,
    description:
      'Memory handed a task to OpenClaw: packet snapshot, dispatch thread, and a doorbell through Hub.',
    interactive: true,
  },
  'agent.task.checkpoint': {
    label: 'OpenClaw checkpoint',
    category: JOB_CATEGORIES.planning,
    description: 'OpenClaw pushed a batch of turns and thoughts back onto the dispatch job.',
    interactive: true,
  },
  'agent.task.completed': {
    label: 'OpenClaw dispatch done',
    category: JOB_CATEGORIES.planning,
    description: 'OpenClaw finished the delegated task. Memory closes the job and the task row.',
    interactive: true,
  },
  'agent.task.blocked': {
    label: 'OpenClaw dispatch blocked',
    category: JOB_CATEGORIES.planning,
    description: 'OpenClaw stopped: two hard fails on the same step, or it needs the user. Memory counters.',
    interactive: true,
  },
  'planning.task_result': {
    label: 'Delegated task result',
    category: JOB_CATEGORIES.planning,
    description: 'A dispatch job completed or blocked, and Memory recorded the outcome on the task.',
    interactive: true,
  },

  // ── Maintenance ─────────────────────────────────────────────────────────
  'smart.rotation.work': {
    label: 'Scheduled upkeep',
    category: JOB_CATEGORIES.maintenance,
    description:
      'The rotating maintenance job. What it actually does depends on its work type — feed questions, dossier summaries, graph linking and so on.',
  },
  'tool.invoked': {
    label: 'Tool telemetry',
    category: JOB_CATEGORIES.maintenance,
    description: 'Record that an agent tool ran, for usage reporting.',
  },
  'retrieval.query': {
    label: 'Retrieval telemetry',
    category: JOB_CATEGORIES.maintenance,
    description:
      'Record one search or recall — its query, mode and result count — so retrieval health can be measured over time. Fires once per real retrieval, so it is the highest-volume job on an idle appliance.',
  },

  // ── Sweep requests ──────────────────────────────────────────────────────
  //
  // Each of these is a one-shot "go and start a sweep" job: it validates a
  // request, resolves it to pipeline stages, and enqueues `pipeline.sweep`.
  // They are pipeline control, not the work itself — the work lands as
  // `pipeline.slice`. Their two siblings (`maintenance.search-index-backfill-request`
  // and `maintenance.graph-edge-backfill-request`) are already classified up in
  // the Pipeline block; these three were missed, which is why they rendered as
  // "Unclassified job" on the dashboard.
  'embed.unfurl-sweep-request': {
    label: 'Kick unfurl sweep',
    category: JOB_CATEGORIES.pipeline,
    description:
      "Start an immediate enrich.unfurl sweep for the requesting user, so a bulk load's links get their titles and posters without waiting for the next scheduled sweep.",
  },
  'file.preview-sweep-request': {
    label: 'Kick preview sweep',
    category: JOB_CATEGORIES.pipeline,
    description:
      'Start an immediate enrich.file_preview sweep for the requesting user, regenerating thumbnails for originals that have none.',
  },
  'file.video-playback-sweep-request': {
    label: 'Kick video playback sweep',
    category: JOB_CATEGORIES.pipeline,
    description:
      'Start an immediate enrich.video_playback sweep for the requesting user, transcoding a browser-playable H.264 rendition for every stored video whose codec (HEVC and the like) browsers cannot be relied on to decode.',
  },
  'event.estimate-location-reopen-request': {
    label: 'Re-check unplaced events',
    category: JOB_CATEGORIES.pipeline,
    description:
      'An import brought GPS positions or located events; give the events near them that found no location earlier another enrich.estimate_location pass, so older photos land on the map.',
  },
  'maintenance.derivation-run-request': {
    label: 'Nightly graph derivation',
    category: JOB_CATEGORIES.graph,
    description:
      "One user's nightly graph aggregate — set-based SQL over the relationship table that derives connection strength and household structure. Skipped while an operator orchestration is already running for that user.",
  },
} as const;

/**
 * What each `smart.rotation.work` activity IS.
 *
 * One event covers ten unrelated activities, so the event name explains
 * nothing: a row called "Infer answers" used to expand to the parent's generic
 * sentence plus a restatement of its own label — "…depends on its work type.
 * This run: Infer answers." That is the complaint in #2509, in the issue's own
 * words: you cannot act on the page because you do not know what a job IS.
 *
 * Each description says what the activity does and, where there is one, which
 * surface it fills — because "what did this populate?" is the question that
 * makes a background job worth understanding.
 */
export const SMART_ROTATION_WORK: Readonly<Record<string, { label: string; description: string }>> = {
  question_feed: {
    label: 'Refresh feed questions',
    description:
      'Retire feed questions that have gone stale, top the queue back up from the curated catalogue, and — only if that runs dry — have the model write a new one about a gap in what the appliance knows. Fills the question cards on your feed.',
  },
  answer_infer: {
    label: 'Infer answers',
    description:
      'Take one still-unanswered question about you and try to answer it from what the appliance already knows, instead of asking. Nothing to do is the normal steady state on a small catalogue, not a fault.',
  },
  schedule_sync: {
    label: 'Sync schedule',
    description:
      'Reconcile suggested calendar blocks against what is actually on the calendar, writing the slate that Planning reads.',
  },
  insights: {
    label: 'Generate insights',
    description:
      'If anything new has happened since the last run, hand the Python summary sidecar your life context and let it write proactive insights. Skipped outright when nothing changed, so an idle appliance spends nothing.',
  },
  summaries: {
    label: 'Summaries / dossier',
    description:
      'Dispatch an activity summary to the Python summary sidecar, rate-limited by how long it has been since the last one. Feeds the brief and the dossier the companion uses to sound like it knows you.',
  },
  graph_link: {
    label: 'Link graph entities',
    description:
      'Run the maintenance orchestrator over the life graph: resolve entities that are probably the same, and connect the ones that are related but unlinked.',
  },
  graph_enrich: {
    label: 'Enrich graph entities',
    description:
      'Fill in what is missing on graph entities already present — again only when something new has arrived since the last pass.',
  },
  context_prompt: {
    label: 'Rebuild context prompt',
    description:
      'Generate the dossier prompt the companion is given about you, but only when there is not one already. This is what makes chat sound like it has met you before.',
  },
  hydrate_answers: {
    label: 'Hydrate answers',
    description:
      'Cross-reference answers you have given against the rest of the appliance, so a fact stated once is usable everywhere rather than stranded on the question that captured it.',
  },
  hydrate_things: {
    label: 'Hydrate things',
    description:
      'The same cross-referencing for physical things — receipts, products, objects — so a thing known from one source is recognised in another.',
  },
};

/**
 * Labels alone, kept as a derived view because callers that only need a name
 * should not have to know the shape above.
 */
export const SMART_ROTATION_WORK_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SMART_ROTATION_WORK).map(([workType, entry]) => [workType, entry.label]),
);

/**
 * The bucket for an event with no {@link JOB_TYPES} entry.
 *
 * Deliberately NOT a member of {@link JOB_CATEGORIES}: it is not a part of the
 * appliance, it is the absence of a classification, and putting it in the enum
 * would let a descriptor be written against it. It exists as a shared sentinel
 * because the dashboard has to be able to COUNT and FILTER these jobs — on a
 * live appliance they were 587 of 9,557, and 54% of everything not
 * dead-lettered, all rendering as "Unclassified job" with no way to select them.
 *
 * A non-zero count here is a gap in this file, not a category of work.
 */
export const UNCLASSIFIED_CATEGORY = 'unclassified';

const UNCLASSIFIED: ResolvedJobDescriptor = {
  label: 'Unclassified job',
  // Reached only when a row has NO event name at all — a named event with no
  // JOB_TYPES entry is fingerprinted instead. This used to read
  // `JOB_CATEGORIES.maintenance`, which put the row's own Category cell at odds
  // with both the chip that counts it and the filter that returns it: the table
  // said "Maintenance", the Maintenance chip did not count it, and clicking
  // Maintenance did not return it. The displayed category IS the filter's
  // promise, so it has to be the bucket that actually selects the row.
  category: UNCLASSIFIED_CATEGORY,
  description: 'This row has no event name, so there is nothing to look up or fingerprint.',
};

/**
 * Guess a category from the event prefix or the queue when the taxonomy has
 * never seen this name. First match wins.
 *
 * The guess is a HINT ONLY — it goes in the description, never in the category.
 * See {@link fingerprintJob}.
 */
const FINGERPRINT_CATEGORY: ReadonlyArray<readonly [RegExp, JobCategory]> = [
  [
    /^(note|event|item|place|person|concept|content|answer|thread|message|communication|browseractivity|position|product|receipt|agent-memory)\./,
    JOB_CATEGORIES.search,
  ],
  [/^file\.|^preview\.|^ingest\./, JOB_CATEGORIES.ingest],
  [/^infer\.|^chat\.|^hbpe\.|^summary/, JOB_CATEGORIES.llm],
  [/^task\.|^planning\.|^agent\./, JOB_CATEGORIES.planning],
  [/^import\.|^sync/, JOB_CATEGORIES.import],
  [/^graph\.|^visit\./, JOB_CATEGORIES.graph],
  [/^pipeline\./, JOB_CATEGORIES.pipeline],
  [/^tool\.|^maintenance\.|^smart\.rotation/, JOB_CATEGORIES.maintenance],
];

const FINGERPRINT_QUEUE_CATEGORY: Readonly<Record<string, JobCategory>> = {
  'search-index': JOB_CATEGORIES.search,
  'people-linking': JOB_CATEGORIES.graph,
  'pipeline-index': JOB_CATEGORIES.pipeline,
  'file-preview-generation': JOB_CATEGORIES.ingest,
  telemetry: JOB_CATEGORIES.maintenance,
  'import-inbox-provision': JOB_CATEGORIES.import,
};

function sentenceCaseIdentifier(value: string): string {
  const words = value
    .replace(/[._-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();

  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A readable name when JOB_TYPES has no entry. Same idea as `describeCron`:
 * the event / work-type / queue already identify the job; "Unclassified job"
 * throws that away.
 *
 * THE CATEGORY IS NOT FINGERPRINTED — only the label and the description are.
 *
 * This used to return the guessed category, and it put the row's Category cell
 * back into the exact contradiction {@link UNCLASSIFIED_CATEGORY} was
 * introduced to end, one layer up: a category is a FILTERABLE FACT, and
 * {@link jobCategorySelector} unfolds a category into event names out of
 * {@link JOB_TYPES}, which by construction cannot contain an event that got
 * here. So the table rendered "Search index" on a row that selecting the Search
 * index chip could never return, and that the Search index chip did not count
 * either — 587 of 9,557 rows on a live appliance.
 *
 * Reproducing the guess in the filter instead was the other way out, and it is
 * a worse one: half the fingerprint is keyed on the QUEUE, and a dead-lettered
 * row's queue column reads `dead-letter` (43% of rows), so a queue-guessed
 * category would be unreproducible for exactly the rows an operator is most
 * often looking at. The guess survives where a guess belongs — in the prose an
 * operator reads to work out what the job is and what to add to this file.
 */
function fingerprintJob(
  event: string,
  workType?: string | null,
  queue?: string | null,
): ResolvedJobDescriptor {
  const fromQueue = queue ? FINGERPRINT_QUEUE_CATEGORY[queue] : undefined;
  const fromPrefix = FINGERPRINT_CATEGORY.find(([pattern]) => pattern.test(event))?.[1];
  const guess = fromQueue ?? fromPrefix;
  const label = workType
    ? `${sentenceCaseIdentifier(event)} · ${sentenceCaseIdentifier(workType)}`
    : sentenceCaseIdentifier(event);
  const bits = [
    `No taxonomy entry for \`${event}\`.`,
    workType ? `Work type \`${workType}\`.` : null,
    queue ? `Queue \`${queue}\`.` : null,
    // Phrased as a guess on purpose. It is not a category the chips count or
    // the filter can select — it is a pointer at the entry someone should write.
    guess ? `Looks like \`${guess}\` work.` : null,
    'Add it to domains/events/taxonomy.ts to give it a real name and a filterable category.',
  ].filter((bit): bit is string => bit != null);

  return {
    label,
    category: UNCLASSIFIED_CATEGORY,
    description: bits.join(' '),
  };
}

/**
 * JOB_TYPES is keyed by event name only, so a name two independent listeners
 * share on different queues can only carry one description — whichever was
 * registered last wins and the other listener is mislabeled. This is the
 * disambiguation table for the events where that has actually happened: keyed
 * by `${event}::${queue}`, checked before falling back to JOB_TYPES.
 */
export const JOB_TYPES_BY_QUEUE: Readonly<Record<string, JobTypeDescriptor>> = {
  // content.created also drives the pipeline's on-arrival dispatch — a
  // different job from the search-indexing JOB_TYPES entry below.
  'content.created::pipeline-index': {
    label: 'Content staged',
    category: JOB_CATEGORIES.pipeline,
    description: 'New raw content arrived and needs to enter the pipeline.',
  },
  // communication.created also drives on-ingest people-linking, run on its own
  // queue so it never waits behind a search-indexing job.
  'communication.created::people-linking': {
    label: 'Communication participants linked',
    category: JOB_CATEGORIES.graph,
    description:
      "Resolve a communication's participants against the entity-identifier index, minting stub Person entities for anyone not yet known.",
  },
  // user.created also provisions the new account's inbox drop folders, on its
  // own queue so a slow mount can never hold up saved-search seeding.
  'user.created::import-inbox-provision': {
    label: 'Inbox folders provisioned',
    category: JOB_CATEGORIES.import,
    description:
      "Create a new account's inbox drop folders on the mount as soon as the user row exists, rather than waiting for a restart or the first Inbox visit.",
  },
  // browseractivity.created also runs a per-visit Ollama classification, on its
  // own 1-slot queue. Filed under `search` by the generated search-index
  // descriptor it shares a name with, it was invisible to an operator filtering
  // by Model to find out what is queued against a saturated Ollama — and this
  // is the highest-frequency LLM trigger on the box, one job per page visit.
  'browseractivity.created::browser-activity-insight': {
    label: 'Classify a page visit',
    category: JOB_CATEGORIES.llm,
    description:
      'Ask the utility model which of nine fixed categories one browsed page belongs to, and derive its productivity score from that. Fires once per page visit, so it is the highest-volume model call on the appliance — and off by default for exactly that reason.',
  },
  // answer.created also confirms the seeded home question, on the default
  // queue — unrelated to the search-indexing job of the same event name.
  'answer.created::default': {
    label: 'Home confirmed from answer',
    category: JOB_CATEGORIES.graph,
    description:
      'When an answer resolves the seeded home question, write the same LIVES_IN edge the selector persist path uses and refresh daily metrics.',
  },
};

/**
 * Describe a job from its event name and (for rotation work) its work type.
 * `queue` disambiguates the handful of events two unrelated listeners share —
 * see {@link JOB_TYPES_BY_QUEUE} — and is optional because most callers don't
 * need it: JOB_TYPES already covers events with a single listener.
 *
 * Never throws and never returns undefined: an unknown event is a gap in this
 * file, not a reason for the dashboard to fail.
 */
export function describeJob(
  event: string | null,
  workType?: string | null,
  queue?: string | null,
): ResolvedJobDescriptor {
  if (!event) {
    return UNCLASSIFIED;
  }

  const base = (queue != null ? JOB_TYPES_BY_QUEUE[`${event}::${queue}`] : undefined) ?? JOB_TYPES[event];

  if (!base) {
    return fingerprintJob(event, workType, queue);
  }

  // The rotation job is one event covering eleven unrelated activities; naming
  // the activity is the whole point of showing it.
  if (event === 'smart.rotation.work' && workType) {
    return {
      ...base,
      label: SMART_ROTATION_WORK[workType]?.label ?? workType,
      // The activity's OWN description, not the parent's generic sentence with
      // the label appended. An unknown work type still falls back to the parent
      // rather than inventing one.
      description: SMART_ROTATION_WORK[workType]?.description ?? base.description,
    };
  }

  return base;
}

/**
 * The category an event belongs to when the QUEUE IS UNKNOWN OR UNRECOVERABLE.
 *
 * This is the degraded answer, not the general one — {@link categoryOfJob} is
 * what aggregates should call. It exists as its own named function because
 * "unrecoverable queue" is a real and common state, not an edge case: pg-boss
 * copies a job's `data` verbatim onto the dead-letter row but REWRITES the
 * queue column to the literal `dead-letter`, so the queue a job died on is gone
 * forever, and on a live appliance 43% of rows are in that state.
 *
 * Note this is deliberately NOT {@link describeJob}`(event).category`, which
 * fingerprints an unknown event: the fingerprint is a guess for prose, and
 * counting must never follow a guess.
 */
export function categoryOfEvent(event: string | null | undefined): string {
  return (event ? JOB_TYPES[event]?.category : undefined) ?? UNCLASSIFIED_CATEGORY;
}

/**
 * The category ONE ROW belongs to, for COUNTING and GROUPING — the fold that
 * every aggregate on the Jobs page shares.
 *
 * Same rule as the filter, stated as a fold instead of as a selection: resolve
 * the (event, queue) PAIR when the queue is recoverable, and fall back to the
 * event alone when it is not. Both halves matter.
 *
 *  - Pair-resolving is what makes the chip count agree with the row's own
 *    Category cell. This function used to be {@link categoryOfEvent}, keyed on
 *    the event alone, so every `content.created` on `pipeline-index` was counted
 *    under Search index while the table labelled it Pipeline and clicking
 *    Pipeline returned it. The chip's number and the table's total disagreed for
 *    precisely the events that mean different things on different queues.
 *
 *  - Falling back for a dead-lettered row is what keeps it reproducible. Its
 *    queue column reads `dead-letter`, so `${event}::dead-letter` matches no
 *    entry in {@link JOB_TYPES_BY_QUEUE} and the filter's include/exclude lists
 *    cannot touch it either. Both sides degrade to the event, identically, and
 *    the row stays selectable under the category it is shown as.
 *
 * One exported function rather than the same expression in each caller: the
 * aggregates that must agree (the list's category chips, the category chart, and
 * the sampled `ci.job_category_metrics` rows behind it) are written in three
 * different files and computed at three different times.
 */
export function categoryOfJob(event: string | null | undefined, queue?: string | null): string {
  if (event != null && queue != null && queue !== DEAD_LETTER_QUEUE) {
    const pair = JOB_TYPES_BY_QUEUE[`${event}::${queue}`];

    if (pair) {
      return pair.category;
    }
  }

  return categoryOfEvent(event);
}

/**
 * ─────────────────────────────────────────────────────────────────────────
 * TWO functions, because counting and filtering are not the same OPERATION —
 * but they must be the same RULE.
 *
 * {@link categoryOfJob} FOLDS one row into a bucket, in JS, after the database
 * has grouped it. {@link jobCategorySelector} UNFOLDS a bucket into a SQL
 * predicate the database can evaluate before it groups anything. That is why
 * there are two of them and why one cannot simply call the other: a fold reads
 * a row that already exists; a selector has to be expressible over columns.
 *
 * What they may NOT differ on is the answer. Both resolve the (event, queue)
 * PAIR when the queue is recoverable, and both fall back to the event alone
 * when it is not — a dead-lettered row's queue column reads `dead-letter`, so
 * `${event}::dead-letter` is in neither {@link JobCategorySelector.includeQueueKeys}
 * nor {@link JobCategorySelector.excludeQueueKeys}, and the selector degrades to
 * `events` on its own for exactly the rows the fold cannot pair-resolve either.
 * On a live appliance that is 43% of rows, so the fallback is the common path,
 * not a corner.
 *
 * This used to be stated the other way round — the fold was event-only ON
 * PURPOSE, and the divergence was documented as the price of that 43%. It was
 * not: folding by event does not make a dead-lettered row's queue recoverable,
 * it only throws away the queue of the 57% that still have one, and those are
 * the rows where a chip's number stopped matching the table under it.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * How to select a category, given that a category is not just a set of events.
 *
 * `describeJob` resolves a row's category from the (event, queue) PAIR, because
 * a handful of events mean different things on different queues — see
 * {@link JOB_TYPES_BY_QUEUE}. A filter built from {@link JOB_TYPES} alone
 * therefore disagrees with the label the same endpoint puts on the row: asking
 * for `search` returned jobs the response itself called `graph` and `pipeline`
 * (`communication.created` on `people-linking`, `content.created` on
 * `pipeline-index`, `answer.created` on `default`), and asking for `graph`
 * missed them.
 *
 * So a category is its event names, MINUS the pairs a queue moves out of it,
 * PLUS the pairs a queue moves into it. Returned as three lists rather than a
 * predicate because the caller filtering by this is SQL over tens of thousands
 * of rows, not a loop.
 */
export interface JobCategorySelector {
  /** Event names whose base entry is in this category, on any queue. */
  readonly events: readonly string[];
  /** `${event}::${queue}` pairs that resolve INTO this category. */
  readonly includeQueueKeys: readonly string[];
  /** `${event}::${queue}` pairs that resolve OUT of it, despite {@link events}. */
  readonly excludeQueueKeys: readonly string[];
}

export function jobCategorySelector(category: string): JobCategorySelector {
  const events = Object.entries(JOB_TYPES)
    .filter(([, descriptor]) => descriptor.category === category)
    .map(([event]) => event);

  const inCategory = new Set(events);
  const includeQueueKeys: string[] = [];
  const excludeQueueKeys: string[] = [];

  for (const [key, descriptor] of Object.entries(JOB_TYPES_BY_QUEUE)) {
    const [event = ''] = key.split('::');

    if (descriptor.category === category) {
      // Only worth naming when the base entry would not have matched anyway —
      // otherwise `events` already covers this pair on every queue.
      if (!inCategory.has(event)) {
        includeQueueKeys.push(key);
      }

      continue;
    }

    if (inCategory.has(event)) {
      excludeQueueKeys.push(key);
    }
  }

  return { events, includeQueueKeys, excludeQueueKeys };
}

/** Every category, with the event names in it — used to drive the UI filter. */
export function jobCategoryIndex(): Record<JobCategory, string[]> {
  const index = Object.fromEntries(
    Object.values(JOB_CATEGORIES).map((category) => [category, [] as string[]]),
  ) as Record<JobCategory, string[]>;

  for (const [event, descriptor] of Object.entries(JOB_TYPES)) {
    index[descriptor.category].push(event);
  }

  return index;
}
