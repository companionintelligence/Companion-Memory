/** Says which part of a drop is missing. Names a few at most: a locked folder can hold thousands. */
export function leftOutMessage(paths: readonly string[]): string {
  if (paths.length === 1) {
    return `Could not read ${paths[0]}, so it was left out. Check that you can open it, then add it with Choose files or Choose folder.`;
  }

  const named = paths.slice(0, 3).join(', ');
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : '';

  return `Could not read ${paths.length} items, so they were left out: ${named}${more}. Check that you can open them, then add them with Choose files or Choose folder.`;
}
