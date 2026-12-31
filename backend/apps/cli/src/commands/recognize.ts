import { stat } from 'node:fs/promises';
import path from 'node:path';

import { CliError, type CliContext } from '../context';
import { json, table } from '../output';

export interface RecognizeOptions {
  json?: boolean;
}

/**
 * Ask every parser what it makes of a path, without importing anything.
 *
 * The path is resolved on the APPLIANCE, not here — this is a question about
 * the server's disk, and the CLI merely relays it. That distinction matters
 * when the two are not the same filesystem (the API in a container, the CLI on
 * the host): a path that reads fine locally can still be invisible to the
 * appliance, and the refusal says so rather than pretending.
 */
export async function recognizeCommand(
  ctx: CliContext,
  target: string,
  options: RecognizeOptions = {},
): Promise<void> {
  // Resolved locally first only so a relative argument means what the user
  // typed it in; the server resolves and confines it again regardless.
  const result = await ctx.client.recognize(rulesFor(target).resolve(target));

  if (options.json) {
    json(ctx.term, result);

    if (!result.allowed) {
      throw new CliError(result.reason ?? `${target} cannot be read by the appliance`);
    }

    return;
  }

  // What the target is HERE, which is what `ci import` would upload. A folder
  // cannot be uploaded (`ci import` refuses it). Nor can a path that is not on
  // this machine. So only a file is pointed at `ci import`.
  const kind = await localKind(target);

  if (!result.allowed) {
    const reason = result.reason ?? `${target} cannot be read by the appliance.`;

    if (kind === 'file') {
      throw new CliError(
        `${reason}\n` +
          `\nTwo ways forward:\n` +
          `  • put the archive in the import inbox and run \`ci inbox\`\n` +
          `  • or import the file directly with \`ci import ${target}\`, which uploads the\n` +
          `    bytes and needs no configured root at all.`,
      );
    }

    throw new CliError(
      `${reason}\n` +
        (kind === 'directory'
          ? `\nMove the folder into the import inbox and run \`ci inbox --start\`.`
          : `\nPut it in the import inbox and run \`ci inbox --start\`.`),
    );
  }

  if (result.recognized.length === 0) {
    ctx.term.out(`No importer recognizes ${result.path}.`);
    ctx.term.out(
      `\nThat is not always a dead end: ` +
        (kind === 'directory' ? `the inbox (\`ci inbox --start\`)` : `\`ci import\``) +
        ` still stages it, and the parse stage\n` +
        `looks again inside the unpacked tree. Run \`ci datasources --catalog\` to see which\n` +
        `services this appliance knows about.`,
    );

    return;
  }

  const root = result.path ?? '';

  ctx.term.out(
    table(result.recognized, [
      { header: 'dataSource', value: (match) => match.dataSource },
      { header: 'confidence', value: (match) => match.confidence.toFixed(2), align: 'right' },
      { header: 'title', value: (match) => match.title },
      { header: 'matched', value: (match) => relativize(match.matchedPath, root) },
    ]),
  );
  ctx.term.out(`\n${result.recognized.length} match(es) under ${result.path}.`);
}

/**
 * The path rules `target` goes by. One that starts with `/` is on the appliance's
 * disk, whatever this computer runs: Windows' own rules would make
 * `C:\data\imports` of `/data/imports`.
 */
function rulesFor(target: string): typeof path.posix {
  return target.startsWith('/') ? path.posix : path;
}

/** Whether `target` is a file or a folder on this machine, or neither (not here). */
async function localKind(target: string): Promise<'file' | 'directory' | null> {
  try {
    const info = await stat(path.resolve(target));

    return info.isFile() ? 'file' : info.isDirectory() ? 'directory' : null;
  } catch {
    return null;
  }
}

/**
 * A match's path as it reads under the queried root.
 *
 * The absolute path is the same long prefix on every row, and the whole column
 * is then as wide as that prefix — which pushes the confidence and the name a
 * reader is actually comparing off the side of an 80-column terminal. `.` for
 * the root itself; anything genuinely outside it (there should be none) keeps
 * its absolute form rather than growing a run of `../`.
 */
function relativize(matched: string, root: string): string {
  if (root === '' || matched === root) {
    return '.';
  }

  const relative = rulesFor(root).relative(root, matched);

  return relative === '' || relative.startsWith('..') ? matched : relative;
}
