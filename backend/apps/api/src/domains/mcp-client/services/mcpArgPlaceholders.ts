import { getMcpSuggestedCatalog } from '../catalog/mcpSuggestedCatalog';
import type { McpSecretEntry } from '../types';

import { refusedFilesystemFolder } from './mcpFilesystemFolder';

/**
 * `${NAME}` in the arguments of a server added from the catalog names one of that server's own
 * environment variables, and Memory puts the variable's value there when it starts the server.
 * The catalog relies on this: Filesystem's folder is the last argument of `server-filesystem`, so
 * its entry lists `${ALLOWED_PATH}` as that argument and asks for `ALLOWED_PATH` as a variable.
 * Postgres's connection string is `${DATABASE_URL}` the same way. Nothing used to fill them in:
 * Filesystem was started with the text `${ALLOWED_PATH}` as its folder.
 *
 * Only a server from the catalog (`catalogSlug` set) gets this. A hand-added server's arguments
 * go to it as typed, `${...}` included, as they always have: one that runs a shell may leave
 * `${NAME}` for that shell to read from its environment.
 *
 * There is no shell between Memory and the server, so nothing else expands these.
 */
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const FILESYSTEM_CATALOG_SLUG = 'filesystem-mcp';

const FILESYSTEM_PACKAGE = '@modelcontextprotocol/server-filesystem';

/** A variable an argument needs that has no value, with the label the form showed for it. */
export interface UnfilledArgPlaceholder {
  key: string;
  label?: string;
}

/**
 * A catalog server's arguments that no retry can start: a variable they use has no value, or
 * Filesystem was given a folder it may not have. Only an edit fixes it, and an edit reconnects on
 * its own, so a connect that fails with this is not retried.
 */
export class CatalogArgumentsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogArgumentsError';
  }
}

function hasValue(entry: McpSecretEntry | undefined): boolean {
  return entry?.value != null && entry.value.trim().length > 0;
}

/** Every variable name the arguments refer to, once each, in order. */
export function argPlaceholderNames(args: readonly string[]): string[] {
  const names = new Set<string>();

  for (const arg of args) {
    for (const match of arg.matchAll(PLACEHOLDER)) {
      names.add(match[1]);
    }
  }

  return Array.from(names);
}

/**
 * The variables a catalog server's arguments refer to that have no value, its row removed
 * included. A row the person removed has no label, so the catalog entry's is used.
 */
export function unfilledArgPlaceholders(
  catalogSlug: string,
  args: readonly string[],
  env: readonly McpSecretEntry[],
): UnfilledArgPlaceholder[] {
  const byKey = new Map(env.map((entry) => [entry.key, entry]));
  const { normal, highRisk } = getMcpSuggestedCatalog();
  const specs = [...normal, ...highRisk].find((entry) => entry.slug === catalogSlug)?.env ?? [];

  return argPlaceholderNames(args)
    .filter((key) => !hasValue(byKey.get(key)))
    .map((key) => ({ key, label: byKey.get(key)?.label ?? specs.find((spec) => spec.key === key)?.label }));
}

/** What to tell the person, for the save refusal and for a server that was not started. */
export function unfilledArgPlaceholderMessage(unfilled: readonly UnfilledArgPlaceholder[]): string {
  const join = (parts: string[]) =>
    parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];

  const names = join(
    unfilled.map(({ key, label }) => (label && label.trim() && label !== key ? `${label} (${key})` : key)),
  );
  const refs = join(unfilled.map(({ key }) => `\${${key}}`));
  const it = unfilled.length > 1 ? 'them' : 'it';

  return `Fill in ${names} under Environment variables. The server's arguments use ${refs}, so it can't start without ${it}.`;
}

/** Each `${NAME}` with its variable's value. The value goes in as written and isn't searched again. */
function fill(args: readonly string[], env: readonly McpSecretEntry[]): string[] {
  const byKey = new Map(env.filter(hasValue).map((entry) => [entry.key, entry.value as string]));

  return args.map((arg) => arg.replace(PLACEHOLDER, (whole, key: string) => byKey.get(key) ?? whole));
}

/**
 * Why a catalog server's arguments can't start it, or null: a variable they use has no value, or
 * Filesystem would get a folder it may not have (see `mcpFilesystemFolder`). Checked when the
 * server is saved and again when it starts.
 */
export function catalogArgumentsProblem(
  catalogSlug: string,
  args: readonly string[],
  env: readonly McpSecretEntry[],
): string | null {
  const unfilled = unfilledArgPlaceholders(catalogSlug, args, env);

  if (unfilled.length > 0) {
    return unfilledArgPlaceholderMessage(unfilled);
  }

  if (catalogSlug === FILESYSTEM_CATALOG_SLUG) {
    const filled = fill(args, env);
    // npx's own arguments come before the package. Every one after it is a folder for
    // server-filesystem, or an option to it, whether it came from ALLOWED_PATH or was typed in.
    const first = filled.findIndex((arg) => arg.startsWith(FILESYSTEM_PACKAGE)) + 1;

    for (const arg of filled.slice(first)) {
      const refusal = arg.startsWith('-') ? null : refusedFilesystemFolder(arg);

      if (refusal) {
        return refusal;
      }
    }
  }

  return null;
}

/**
 * The arguments to start a catalog server with, each `${NAME}` replaced by its variable's value.
 * Throws {@link CatalogArgumentsError}, with the message Settings shows, rather than starting a
 * server that would only fail on the placeholder text or open a folder it may not have.
 */
export function resolveCatalogArgs(
  catalogSlug: string,
  args: readonly string[],
  env: readonly McpSecretEntry[],
): string[] {
  const problem = catalogArgumentsProblem(catalogSlug, args, env);

  if (problem) {
    throw new CatalogArgumentsError(problem);
  }

  return fill(args, env);
}
