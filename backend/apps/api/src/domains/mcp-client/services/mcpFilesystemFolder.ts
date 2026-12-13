import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Folders Filesystem from the catalog may not be given. A server Memory starts runs as the api's
 * own user in the api's container, so it reads what the api can read, and an approved read tool
 * hands that to any chat that calls it (a prompt in an imported page can ask for it):
 * - `/proc`: every running process, the api's environment with its keys included;
 * - `/sys`: the kernel's view of the machine;
 * - `/run/secrets`: the secrets file the api reads its keys from at start.
 *
 * A folder that is one of these, sits inside one or holds one (`/`, `/run`) is refused, on save and
 * again at start. This is not a sandbox: a hand-added server can still be given any folder, as
 * before. It stops the catalog form from inviting the folders that give the keys away.
 */
const PROTECTED: ReadonlyArray<{ root: string; why: string }> = [
  { root: '/proc', why: "shows every running process, Memory's keys with them" },
  { root: '/sys', why: "holds the kernel's settings" },
  { root: '/run/secrets', why: "holds Memory's keys" },
];

const CHOOSE = 'Choose a folder outside /proc, /sys and /run/secrets.';

export interface FolderContext {
  /** The folder a relative path is taken from: the api's, which the server it starts inherits. */
  cwd?: string;
  /** What `~` stands for: the api's home, which the server it starts inherits. */
  home?: string;
  /** Follows symlinks (`/var/run` is one for `/run`). Throws for a path that doesn't exist. */
  realpath?: (folder: string) => string;
}

/**
 * The folder as `server-filesystem` resolves it before it follows symlinks: `~` expanded, made
 * absolute against the working folder, with `..`, doubled slashes and a trailing slash gone.
 */
export function absoluteFolder(value: string, context: FolderContext = {}): string {
  const home = context.home ?? homedir();
  const expanded = value === '~' || value.startsWith('~/') ? path.posix.join(home, value.slice(1)) : value;

  return path.posix.resolve(context.cwd ?? process.cwd(), expanded);
}

/** Why Filesystem may not be given `value` as a folder, or null when it may. */
export function refusedFilesystemFolder(value: string, context: FolderContext = {}): string | null {
  const lexical = absoluteFolder(value, context);
  const candidates = [lexical];

  try {
    const real = (context.realpath ?? realpathSync)(lexical);

    if (real !== lexical) {
      candidates.push(real);
    }
  } catch {
    // Not there (yet): the server would skip it, and its name is all there is to check.
  }

  for (const folder of candidates) {
    const named = folder === value ? `"${value}"` : `"${value}" (${folder})`;

    if (folder === '/') {
      return `Filesystem can't be given ${named}: that's the whole of Memory's container, its keys included. ${CHOOSE}`;
    }

    for (const { root, why } of PROTECTED) {
      if (folder === root || folder.startsWith(`${root}/`)) {
        return `Filesystem can't be given ${named}: it is ${folder === root ? '' : 'inside '}${root}, which ${why}. ${CHOOSE}`;
      }

      if (root.startsWith(`${folder}/`)) {
        return `Filesystem can't be given ${named}: it holds ${root}, which ${why}. ${CHOOSE}`;
      }
    }
  }

  return null;
}
