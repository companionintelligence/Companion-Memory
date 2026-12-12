import type { McpSecretEntry } from '../types';

/**
 * `${NAME}` in a stdio server's arguments names one of that server's own environment variables,
 * and Memory puts the variable's value there when it starts the server. The catalog relies on
 * this: Filesystem's folder is the last argument of `server-filesystem`, so its entry lists
 * `${ALLOWED_PATH}` as that argument and asks for `ALLOWED_PATH` as a variable. Nothing used to
 * fill it in. The server was started with the text `${ALLOWED_PATH}` as its folder.
 *
 * There is no shell between Memory and the server, so nothing else expands these either.
 */
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** A variable an argument needs that has no value, with the label the form showed for it. */
export interface UnfilledArgPlaceholder {
  key: string;
  label?: string;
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
 * The variables the arguments refer to that have no value. `declaredOnly` counts only names the
 * server has a variable for: a hand-added server may pass `${...}` text that is not meant for
 * Memory. A catalog server always declares the variables its arguments use, so for one of those
 * a missing variable counts too (the person removed its row).
 */
export function unfilledArgPlaceholders(
  args: readonly string[],
  env: readonly McpSecretEntry[],
  options: { declaredOnly: boolean },
): UnfilledArgPlaceholder[] {
  const byKey = new Map(env.map((entry) => [entry.key, entry]));

  return argPlaceholderNames(args)
    .filter((key) => !hasValue(byKey.get(key)) && (byKey.has(key) || !options.declaredOnly))
    .map((key) => ({ key, label: byKey.get(key)?.label }));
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

/**
 * The arguments to start the server with: each `${NAME}` that names a variable with a value gets
 * that value. A name the server has no variable for is passed as written. Throws, with the message
 * Settings shows, when an argument names a variable the server has but left empty, rather than
 * starting a server that would only fail on the placeholder text.
 */
export function resolveArgPlaceholders(args: readonly string[], env: readonly McpSecretEntry[]): string[] {
  const unfilled = unfilledArgPlaceholders(args, env, { declaredOnly: true });

  if (unfilled.length > 0) {
    throw new Error(unfilledArgPlaceholderMessage(unfilled));
  }

  const byKey = new Map(env.filter(hasValue).map((entry) => [entry.key, entry.value as string]));

  return args.map((arg) => arg.replace(PLACEHOLDER, (whole, key: string) => byKey.get(key) ?? whole));
}
