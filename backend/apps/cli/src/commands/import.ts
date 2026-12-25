import { stat } from 'node:fs/promises';
import path from 'node:path';

import { IMPORT_STAGE_KINDS } from '../wire';
import { CliError, type CliContext } from '../context';
import { bytes, csv, json, table } from '../output';
import { followRuns } from '../wait';

export interface ImportOptions {
  label?: string;
  stages?: string;
  wait?: boolean;
  timeout?: string;
  json?: boolean;
}

interface ImportResult {
  path: string;
  sizeBytes?: number;
  runId?: string;
  label?: string | null;
  error?: string;
}

/**
 * Import archives from this machine.
 *
 * The bytes are UPLOADED, exactly as the web wizard uploads them, and the run
 * then consumes the staged copy. That is a deliberate choice over pointing the
 * appliance at the path in place, and it is what makes this command work with
 * no configuration at all: `CI_IMPORT_ROOTS` gates paths the SERVER reads, and
 * an upload asks the server to read nothing. It also means the CLI is no more
 * privileged than a browser — the same authority, through the same door, which
 * is the property worth keeping when the credential is an api key in an
 * environment variable.
 *
 * Per-path isolation, like the inbox batch: one unreadable archive records its
 * error and its siblings still start. The exit code is non-zero if ANY named
 * path failed, because the caller named each one explicitly.
 *
 * The parts of one Takeout export are not on their own like that. They go into
 * one upload and one run (see {@link importTogether}).
 */
export async function importCommand(
  ctx: CliContext,
  targets: readonly string[],
  options: ImportOptions = {},
): Promise<void> {
  if (targets.length === 0) {
    throw new CliError('usage: ci import <path...>');
  }

  const stages = parseStages(options.stages);
  // Parsed before anything is uploaded. A bad --timeout used to surface only
  // once the runs had started, so the command failed with its imports already
  // under way.
  const timeoutMs = parseTimeout(options.timeout);

  if (stages != null && !stages.includes('media') && stages.includes('parse')) {
    // Worth a warning rather than a refusal: `--stages unpack,parse` is a
    // legitimate "stage it now, push later" request. But a run that parses
    // photos without storing their bytes leaves the scratch tree the only copy,
    // and the scratch tree is reclaimed with the run.
    ctx.term.err(
      `warning: --stages omits 'media'. Photo and video bytes are stored by that stage; ` +
        `without it a completed run has parsed the media and kept none of it.`,
    );
  }

  const results: ImportResult[] = [];
  const groups = new Map<string | number, ImportResult[]>();

  for (const [index, target] of targets.entries()) {
    const result: ImportResult = { path: path.resolve(target) };
    const group = takeoutExportOf(path.basename(result.path)) ?? index;

    results.push(result);
    groups.set(group, [...(groups.get(group) ?? []), result]);
  }

  for (const parts of groups.values()) {
    await importTogether(ctx, parts, { label: options.label, stages });
  }

  const started = [...new Set(results.flatMap((result) => result.runId ?? []))];
  const failed = results.filter((result) => result.error != null);

  if (options.json) {
    json(ctx.term, results);
  } else {
    ctx.term.out(
      table(results, [
        { header: 'archive', value: (result) => path.basename(result.path) },
        { header: 'size', value: (result) => bytes(result.sizeBytes), align: 'right' },
        { header: 'run', value: (result) => result.runId ?? '' },
        { header: 'status', value: (result) => (result.error == null ? 'started' : 'failed') },
      ]),
    );

    for (const result of failed) {
      ctx.term.err(`${result.path}: ${result.error}`);
    }

    if (started.length > 0) {
      ctx.term.out(
        `\n${started.length} run(s) started. They continue in the background — ` +
          `follow one with \`ci runs <id>\`.`,
      );
    }
  }

  const unfinished = await followRuns(ctx.client, ctx.term, options.wait ? started : [], {
    timeoutMs,
    quiet: options.json,
  });

  if (failed.length > 0) {
    throw new CliError(
      `${failed.length} of ${results.length} path(s) could not be imported.` +
        (unfinished == null ? '' : ` ${unfinished}`),
      // A followed run that failed is the appliance's failure, whatever else
      // went wrong, so it decides the code as it does on its own.
      unfinished == null && started.length > 0 ? 2 : 1,
    );
  }

  if (unfinished != null) {
    throw new CliError(unfinished, 1);
  }
}

/**
 * Upload what one run imports, and start it: a single archive, or the parts of
 * one Takeout export.
 *
 * Google puts a photo in one part and its date, place, title and people in
 * another. So the parts are uploaded into one folder, and if one of them cannot
 * be, the others wait for it on the appliance instead of being imported without
 * it. Naming that part again adds it to them.
 */
async function importTogether(
  ctx: CliContext,
  parts: ImportResult[],
  run: { label?: string; stages?: string[] },
): Promise<void> {
  const folder = takeoutExportOf(path.basename(parts[0].path));
  // More than one only when the appliance is older than this command and makes
  // an upload of every part. Each gets a run then, as it used to.
  const drops = new Map<string, ImportResult[]>();

  for (const part of parts) {
    try {
      const sizeBytes = await archiveSize(part.path);
      const dropId = [...drops.keys()][0] ?? (await waitingUpload(ctx, folder));
      const into = folder != null && (parts.length > 1 || dropId != null) ? { folder, dropId } : undefined;
      const [drop] = await ctx.client.upload(part.path, into);

      if (drop == null) {
        throw new Error('the appliance staged no upload for it');
      }

      part.sizeBytes = sizeBytes;
      drops.set(drop.dropId, [...(drops.get(drop.dropId) ?? []), part]);
    } catch (err) {
      part.error = messageOf(err);
    }
  }

  const missing = parts.find((part) => part.error != null);

  if (missing != null) {
    for (const part of parts) {
      part.error ??=
        `is uploaded and waits for ${path.basename(missing.path)}, a part of the same export. ` +
        `Import that part again, and they are imported together.`;
    }

    return;
  }

  for (const [dropId, members] of drops) {
    try {
      const { id, label } = await ctx.client.startRun({ dropId, ...run });

      for (const part of members) {
        part.runId = id;
        part.label = label;
      }
    } catch (err) {
      for (const part of members) {
        part.error = messageOf(err);
      }
    }
  }
}

/** The upload that holds other parts of an export and that no run has imported yet. */
async function waitingUpload(ctx: CliContext, folder: string | null): Promise<string | undefined> {
  if (folder == null) {
    return undefined;
  }

  const uploads = await ctx.client.listUploads();

  return uploads.find(({ originalFilename }) => originalFilename === folder)?.dropId;
}

/** The size of a file that can be uploaded. */
async function archiveSize(file: string): Promise<number> {
  const info = await stat(file);

  if (info.isDirectory()) {
    // An upload is one set of bytes; a directory has none. The inbox is the
    // surface built for trees, and it consumes them in place rather than
    // copying a Takeout across an HTTP connection.
    throw new Error(
      `is a directory. Move it into the import inbox and run \`ci inbox --start\`, ` +
        `or point this at the archive file itself.`,
    );
  }

  if (!info.isFile()) {
    throw new Error('is not a regular file');
  }

  return info.size;
}

// A non-Error rejection would otherwise record `error: undefined`, and the path
// would count as neither started nor failed.
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A part of a Google Takeout export: `takeout-20260406T202814Z-9-001.zip`. The
 * server and the web app share no code with this tool, so they have their own
 * copy of this rule: `takeoutParts.ts` and `groupImportFiles.ts`.
 */
const TAKEOUT_PART = /^takeout-(\d{8}T\d{6}Z)(?:-\d+)+(?: ?\(\d+\))?\.zip$/i;

/**
 * The export a file is a part of, as the name of the folder its parts are put
 * in (`takeout-20260406T202814Z`), or null for any other file.
 */
function takeoutExportOf(name: string): string | null {
  const madeAt = TAKEOUT_PART.exec(name)?.[1];

  return madeAt == null ? null : `takeout-${madeAt.toUpperCase()}`;
}

/** Validate `--stages` here, where a typo is still cheap to fix. */
export function parseStages(value: string | undefined): string[] | undefined {
  const stages = csv(value);

  if (stages == null) {
    return undefined;
  }

  const unknown = stages.filter((stage) => !(IMPORT_STAGE_KINDS as readonly string[]).includes(stage));

  if (unknown.length > 0) {
    throw new CliError(
      `Unknown stage(s): ${unknown.join(', ')}. Valid stages, in order: ${IMPORT_STAGE_KINDS.join(', ')}`,
    );
  }

  return stages;
}

/** `--timeout` in seconds; 0 or absent means wait as long as it takes. */
export function parseTimeout(value: string | undefined): number {
  if (value == null) {
    return 0;
  }

  const seconds = Number(value);

  // `Number('')` is 0, so a blank value (`--timeout "$UNSET"` in a script)
  // would otherwise mean "no limit" without a word.
  if (value.trim() === '' || !Number.isFinite(seconds) || seconds < 0) {
    throw new CliError(`--timeout takes a number of seconds, not "${value}"`);
  }

  // A positive value never rounds down to 0, which would also mean "no limit".
  return seconds > 0 ? Math.max(1, Math.round(seconds * 1000)) : 0;
}
