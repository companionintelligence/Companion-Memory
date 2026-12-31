import {
  Bot,
  CircleQuestionMark,
  CloudDownload,
  Inbox,
  ListTodo,
  Newspaper,
  Search,
  Share2,
  Sparkles,
  Workflow,
  Wrench,
  type LucideIcon,
} from '@ci/shadcn/icons';

/**
 * One source of truth for how a job CATEGORY is named and coloured.
 *
 * The taxonomy already says which part of the appliance a job belongs to; this
 * turns that into something scannable. A wall of 8,000 identically-styled rows
 * hides exactly the thing an operator is looking for — "which subsystem is
 * busy/stuck?" — so category carries a colour in the table, in the filters and
 * on the schedules.
 *
 * CI-Common's category scale supplies the swatches. Keep the label in the
 * foreground colour so it remains readable in both themes.
 */
export const CATEGORY_LABELS: Record<string, string> = {
  search: 'Search index',
  ingest: 'Ingest',
  enrich: 'Enrichment',
  graph: 'Life graph',
  pipeline: 'Pipeline',
  import: 'Import / sync',
  llm: 'Model',
  personalization: 'Personalization',
  planning: 'Planning',
  maintenance: 'Maintenance',
  unclassified: 'Unclassified',
};

/** One swatch per category for the history plots, legend, queues and rows. */
const CATEGORY_COLOR: Record<string, string> = {
  search: 'var(--category-social)',
  ingest: 'var(--category-data)',
  enrich: 'var(--category-media)',
  graph: 'var(--category-security)',
  pipeline: 'var(--category-automation)',
  import: 'var(--category-finance)',
  llm: 'var(--category-ai)',
  personalization: 'var(--category-photography)',
  planning: 'var(--category-development)',
  maintenance: 'var(--category-utilities)',
  unclassified: 'var(--muted-foreground)',
};

/**
 * One icon per category, so a chip is recognisable before it is read.
 *
 * The icon is a THIRD channel, after the written label and the hue — never a
 * replacement for either. Every chip keeps its text, and each icon is
 * `aria-hidden`; an icon-only category row would be the first WCAG 1.4.1
 * violation on this page (see the note at the top of this file).
 *
 * Chosen for what the subsystem DOES, not for its module name: work arriving
 * (inbox), work being enriched (sparkles), the graph (share), the staged
 * pipeline (workflow), and so on.
 */
export const CATEGORY_ICON: Record<string, LucideIcon> = {
  search: Search,
  ingest: Inbox,
  enrich: Sparkles,
  graph: Share2,
  pipeline: Workflow,
  import: CloudDownload,
  llm: Bot,
  personalization: Newspaper,
  planning: ListTodo,
  maintenance: Wrench,
  unclassified: CircleQuestionMark,
};

/**
 * The bucket the server reports for a job whose event has no taxonomy entry.
 *
 * Mirrors `UNCLASSIFIED_CATEGORY` in the backend taxonomy. It is deliberately
 * not one of the ten real categories: it is the ABSENCE of a classification, and
 * a non-zero count is a gap in `domains/events/taxonomy.ts` rather than a kind
 * of work. It gets a chip anyway, because the alternative — measured live at 587
 * of 9,557 jobs — is a bucket the operator can see in the totals but cannot open.
 */
export const UNCLASSIFIED_CATEGORY = 'unclassified';

/**
 * Categories grouped by the part of the appliance they belong to.
 *
 * Ten flat chips is a wall, and on a real appliance four of them are usually
 * empty — so the row is ordered and separated by SYSTEM, following the data-flow
 * spine the appliance actually has: work arrives, the pipeline processes it, it
 * becomes recallable, the companion surfaces it, and upkeep runs beside all of
 * it. An operator triaging "which part is stuck?" reasons in these five buckets,
 * not in ten module names.
 *
 * This is a presentation grouping, not a second taxonomy: the wire format stays
 * one flat `category` string, so nothing here has to agree with the server
 * beyond the category keys themselves.
 */
export interface JobSystem {
  readonly key: string;
  readonly label: string;
  readonly categories: readonly string[];
}

export const JOB_SYSTEMS: readonly JobSystem[] = [
  { key: 'intake', label: 'Intake', categories: ['ingest', 'import'] },
  { key: 'processing', label: 'Processing', categories: ['pipeline', 'enrich'] },
  { key: 'recall', label: 'Recall', categories: ['search', 'graph'] },
  { key: 'companion', label: 'Companion', categories: ['llm', 'personalization', 'planning'] },
  // `unclassified` is deliberately NOT here. It is not a part of the appliance,
  // it is the absence of a classification, and filing it under Upkeep would say
  // an unknown event is a kind of housekeeping — the exact confusion that let
  // 586 live jobs render as "Maintenance" while the Maintenance filter returned
  // none of them. It gets its own chip after the systems, and only when it is
  // non-empty: a zero there means the taxonomy is complete, which is worth the
  // chip disappearing to say.
  { key: 'upkeep', label: 'Upkeep', categories: ['maintenance'] },
];

/** Every category, in the order the chip row lays them out. */
export const CATEGORIES_IN_SYSTEM_ORDER: readonly string[] = JOB_SYSTEMS.flatMap(
  (system) => system.categories,
);

export function categoryChartColor(category: string | null | undefined): string {
  return CATEGORY_COLOR[category ?? ''] ?? CATEGORY_COLOR.unclassified;
}

export function categoryLabel(category: string | null | undefined): string {
  return CATEGORY_LABELS[category ?? ''] ?? category ?? 'Unclassified';
}

export function categoryIcon(category: string | null | undefined): LucideIcon {
  return CATEGORY_ICON[category ?? ''] ?? CircleQuestionMark;
}
