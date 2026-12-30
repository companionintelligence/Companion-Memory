import { syncPlaylists } from '../sync/SyncPlaylists';
import { SpotifyPlaylistsTransformService } from '../transform/TransformPlaylists';

const connection = { id: 'connection' } as never;
const playlist = { id: 'p1', name: 'Playlist' };
const song = { id: 'song', name: 'Song', type: 'track', duration_ms: 1000 };
const href = 'https://api.spotify.com/v1/playlists/p1/items';
const next = `${href}?offset=1`;

function harness(page?: unknown) {
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const request = jest.fn().mockResolvedValue(page);
  const requestRaw = jest.fn();
  const create = jest.fn().mockResolvedValue([{ id: 'content' }]);
  const search = jest.fn().mockResolvedValue([]);
  const service = new SpotifyPlaylistsTransformService({ search, create } as never, logger as never);

  return {
    logger,
    request,
    requestRaw,
    create,
    search,
    sync: (nextCursor = {}) =>
      syncPlaylists({ connection, client: { request, requestRaw, logger } as never, nextCursor }),
    transform: (data: Record<string, unknown>) =>
      service.transform({ connection, syncJob: { userId: 'user', data } as never }),
    writes: () => create.mock.calls.map(([, content]) => content),
  };
}

describe('Spotify playlists', () => {
  it('follows both levels of pagination and imports item and track entries only once when both are present', async () => {
    const cursor = 'https://api.spotify.com/v1/me/playlists?offset=50';
    const following = 'https://api.spotify.com/v1/me/playlists?offset=100';
    const h = harness({
      items: [{ ...playlist, items: { href, total: 2 }, tracks: { href: '/legacy' } }],
      next: following,
    });
    h.requestRaw
      .mockResolvedValueOnce(
        Response.json({ items: [{ item: song, track: song, added_at: 'date' }], next, offset: 0, total: 2 }),
      )
      .mockResolvedValueOnce(
        Response.json({ items: [{ track: { ...song, id: 'other' } }], next: null, offset: 1, total: 2 }),
      );

    const result = await h.sync({ nextUrl: cursor });
    expect(h.request).toHaveBeenCalledWith(connection, cursor);
    expect(h.requestRaw.mock.calls).toEqual([
      [connection, href],
      [connection, next],
    ]);
    expect(result.nextCursor).toEqual({ nextUrl: following });

    await h.transform(result.data);
    expect(h.writes()).toMatchObject([
      { type: 'Music', external_id: 'song' },
      { type: 'Music', external_id: 'other' },
      {
        type: 'Playlist',
        source_data: {
          total_tracks: 2,
          tracks_status: 'complete',
          tracks: [{ track: song, added_at: 'date' }, { track: { id: 'other' } }],
        },
      },
    ]);
  });

  it('can backfill legacy tracks for an existing playlist without overwriting it', async () => {
    const legacy = '/v1/playlists/p1/tracks';
    const h = harness({ items: [{ ...playlist, tracks: { href: legacy, total: 1 } }] });
    h.requestRaw.mockResolvedValueOnce(Response.json({ items: [{ track: song }] }));
    h.search.mockImplementation(async (_, query) => (query.type === 'Playlist' ? [{ id: 'existing' }] : []));
    const result = await h.sync();
    expect(h.requestRaw).toHaveBeenCalledWith(connection, legacy);
    expect(result.nextCursor).toEqual({});

    await h.transform(result.data);
    expect(h.writes()).toMatchObject([{ type: 'Music', external_id: 'song' }]);
  });

  it('skips track lookups only for an already complete snapshot from this connection', async () => {
    const h = harness();
    h.search.mockResolvedValueOnce([
      {
        connectionId: 'connection',
        sourceData: { snapshot_id: 'same', tracks_status: 'complete' },
      },
    ]);
    await h.transform({
      playlists: [{ ...playlist, snapshot_id: 'same', items: { items: [{ item: song }] } }],
    });
    expect(h.search).toHaveBeenCalledTimes(1);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('preserves repeated entries without creating duplicate tracks', async () => {
    const h = harness();
    await h.transform({ playlists: [{ ...playlist, items: { items: [{ item: song }, { track: song }] } }] });
    expect(h.writes()).toMatchObject([
      { type: 'Music', external_id: 'song' },
      { type: 'Playlist', source_data: { total_tracks: 2, tracks: [{ track: song }, { track: song }] } },
    ]);
  });

  it('distinguishes metadata-only and inaccessible editorial playlists from a verified empty list', async () => {
    const h = harness({
      items: [
        playlist,
        { id: 'editorial', items: { href } },
        { id: 'empty', items: { href: '/v1/playlists/empty/items', total: 0 } },
      ],
    });
    h.requestRaw
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ items: [], total: 0 }));
    await h.transform((await h.sync()).data);
    expect(h.writes()).toMatchObject([
      { source_data: { tracks_status: 'metadata_only', tracks: null, total_tracks: null } },
      { source_data: { tracks_status: 'unavailable', tracks: null, total_tracks: null } },
      { source_data: { tracks_status: 'complete', tracks: [], total_tracks: 0 } },
    ]);
    expect(h.logger.warn).toHaveBeenCalled();
  });

  it('records a permissions failure without discarding neighboring playlists or logging response bodies', async () => {
    const h = harness({ items: [{ ...playlist, items: { href, total: 7 } }, { id: 'other' }] });
    h.requestRaw.mockResolvedValueOnce(new Response('private error body', { status: 403 }));
    const result = await h.sync();
    await expect(h.transform(result.data)).rejects.toThrow('1 forbidden');
    expect(h.writes()).toMatchObject([
      { source_data: { tracks_status: 'forbidden', tracks: null, total_tracks: 7 } },
      { external_id: 'other' },
    ]);
    expect(JSON.stringify(result)).not.toContain('private error body');
  });

  it.each([403, 404, 429, 503])('does not advance a cursor on a mid-playlist HTTP %i', async (status) => {
    const h = harness({
      items: [{ ...playlist, items: { href, total: 2 } }],
      next: '/v1/me/playlists?offset=50',
    });
    h.requestRaw
      .mockResolvedValueOnce(Response.json({ items: [{ item: song }], next }))
      .mockResolvedValueOnce(new Response(null, { status }));
    await expect(h.sync()).rejects.toThrow(`HTTP ${status}`);
  });

  it.each([
    { items: [{ item: song }] },
    { items: [{ item: song }], next: href },
    { items: [{ item: song }], offset: 2 },
    { items: [], next },
    {},
  ])('rejects short, repeated or malformed item pages (%#)', async (response) => {
    const h = harness({ items: [{ ...playlist, items: { href, total: 2 } }] });
    h.requestRaw.mockResolvedValueOnce(Response.json(response));
    await expect(h.sync()).rejects.toThrow(/Spotify/);
    expect(h.requestRaw).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed playlist listings instead of treating them as empty', async () => {
    await expect(harness({}).sync()).rejects.toThrow(/Spotify/);
  });

  it('does not classify unavailable items, episodes or local songs as Music', async () => {
    const h = harness();
    const items = [
      null,
      { item: null },
      { item: { ...song, type: 'episode' } },
      { is_local: true, track: song },
      { track: song },
    ];
    await h.transform({ playlists: [{ ...playlist, items: { items, total: 5 } }] });
    expect(h.writes()).toMatchObject([
      { type: 'Music', external_id: 'song' },
      { type: 'Playlist', source_data: { tracks_status: 'partial', total_tracks: 5 } },
    ]);
    expect(h.logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ unavailableItems: 4 }),
    );
  });

  it('rejects previously queued partial legacy payloads without creating a false complete record', async () => {
    const h = harness();
    await expect(
      h.transform({ playlists: [{ ...playlist, tracks: { total: 3, items: [{ track: song }] } }] }),
    ).rejects.toThrow('1 incomplete');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('reports a failed track write and still processes other playlists', async () => {
    const h = harness();
    h.create.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(
      h.transform({ playlists: [{ ...playlist, items: { items: [{ item: song }] } }, { id: 'other' }] }),
    ).rejects.toThrow('1 failed');
    expect(h.writes()).toMatchObject([{ type: 'Music' }, { external_id: 'other' }]);
  });
});
