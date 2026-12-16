import type { BaseClient, Connection } from '@ci/domains/connections';

import type { SpotifyPlaylist, SpotifyPlaylistEntry } from '../transform/types';

interface SpotifyPage<T> {
  items: T[];
  next?: string | null;
  total?: number;
  offset?: number;
}

function checkPage<T>(page: SpotifyPage<T>) {
  if (
    !Array.isArray(page?.items) ||
    (page.next != null && (typeof page.next !== 'string' || !page.next || !page.items.length)) ||
    (!page.next &&
      page.total != null &&
      page.offset != null &&
      page.offset + page.items.length !== page.total)
  ) {
    throw new Error('Invalid or incomplete Spotify playlist page');
  }
}

async function fetchPlaylistItems(
  client: BaseClient,
  connection: Connection,
  playlist: SpotifyPlaylist,
): Promise<SpotifyPlaylist> {
  // Spotify now returns items.href. Older apps receive tracks.href instead.
  // A followed playlist can legitimately expose only its metadata.
  const key = playlist.items ? 'items' : 'tracks';
  const summary = playlist[key];
  if (!summary?.href) {
    return playlist;
  }

  const items: Array<SpotifyPlaylistEntry | null> = [];
  let next: string | null | undefined = summary.href;
  let total = summary.total;
  const seen = new Set<string>();

  while (next) {
    if (seen.has(next)) {
      throw new Error('Repeated Spotify playlist items page');
    }

    seen.add(next);

    // requestRaw retains the HTTP status and applies the client's provider URL guard.
    // Editorial playlists can return 404. Keep the rest of the user's playlists
    // when access is denied, but never turn an interrupted download into success.
    const response = await client.requestRaw(connection, next);
    if (!response.ok) {
      if (seen.size === 1 && (response.status === 403 || response.status === 404)) {
        return { ...playlist, [key]: { ...summary, accessError: response.status } };
      }

      throw new Error(`Spotify playlist items request failed (HTTP ${response.status})`);
    }

    const page = (await response.json()) as SpotifyPage<SpotifyPlaylistEntry | null>;
    checkPage(page);
    total ??= page.total;
    if (
      (page.offset != null && page.offset !== items.length) ||
      (page.total != null && page.total !== total)
    ) {
      throw new Error('Spotify playlist changed during pagination');
    }

    items.push(...page.items);
    next = page.next;
  }

  if (total != null && total !== items.length) {
    throw new Error('Incomplete Spotify playlist items');
  }

  return { ...playlist, [key]: { ...summary, total, items, next: null } };
}

export async function syncPlaylists({
  connection,
  client,
  nextCursor,
}: {
  connection: Connection;
  client: BaseClient;
  nextCursor: Record<string, unknown>;
}): Promise<{ data: Record<string, unknown>; nextCursor?: Record<string, unknown> }> {
  const endpoint = nextCursor.nextUrl ? String(nextCursor.nextUrl) : '/v1/me/playlists?limit=50';
  const response = await client.request<SpotifyPage<SpotifyPlaylist>>(connection, endpoint);
  checkPage(response);
  if (response.next === endpoint) {
    throw new Error('Repeated Spotify playlists page');
  }

  const playlists = await Promise.all(
    response.items.map((playlist) => fetchPlaylistItems(client, connection, playlist)),
  );

  client.logger.log('Spotify Playlists sync call completed', {
    connectionId: connection.id,
    playlistCount: playlists.length,
    hasNextPage: !!response.next,
  });

  return { data: { playlists }, nextCursor: response.next ? { nextUrl: response.next } : {} };
}
