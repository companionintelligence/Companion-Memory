import { Injectable } from '@nestjs/common';

import { toServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { type Connection } from '@ci/domains/connections';
import { ContentService, SOURCE_NATIVE_EXTERNAL_ID_KIND } from '@ci/domains/memory';

import { ConnectionSyncJob } from '../../../types';

import type { SpotifyPlaylist, SpotifyPlaylistEntry, SpotifyPlaylistItems } from './types';

// Preserve the existing source_data.tracks[].track format for both API versions.
function normalizeEntry(entry: SpotifyPlaylistEntry | null) {
  if (entry && 'item' in entry) {
    const { item, ...details } = entry;

    return { ...details, track: item };
  }

  return entry;
}

function playlistStatus(collection?: SpotifyPlaylistItems) {
  if (collection?.accessError === 403) {
    return 'forbidden';
  }

  if (collection?.accessError === 404) {
    return 'unavailable';
  }

  // Older sync jobs could swallow an error and save only the first few pages.
  if (!collection?.items) {
    return collection?.href ? 'incomplete' : 'metadata_only';
  }

  if (collection.next || (collection.total != null && collection.items.length !== collection.total)) {
    return 'incomplete';
  }

  return 'complete';
}

@Injectable()
export class SpotifyPlaylistsTransformService {
  constructor(
    private readonly contentService: ContentService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(SpotifyPlaylistsTransformService.name);
  }

  async transform({
    connection,
    syncJob,
  }: {
    connection: Connection;
    syncJob: ConnectionSyncJob;
  }): Promise<void> {
    const context = toServiceContext({ userId: syncJob.userId });
    const playlists = syncJob.data?.playlists as SpotifyPlaylist[];
    if (!Array.isArray(playlists)) {
      throw new Error('Missing Spotify playlist data');
    }

    let createdCount = 0;
    let tracksCreatedCount = 0;
    let metadataOnlyCount = 0;
    let unavailableItems = 0;
    let forbiddenCount = 0;
    let incompleteCount = 0;
    let failedCount = 0;
    const knownTracks = new Set<string>();

    for (const playlist of playlists) {
      try {
        if (!playlist.id) {
          failedCount++;
          continue;
        }

        const collection = playlist.items ?? playlist.tracks;
        const status = playlistStatus(collection);
        if (status === 'incomplete') {
          incompleteCount++;
          continue;
        }

        if (status === 'forbidden') {
          forbiddenCount++;
        } else if (status !== 'complete') {
          metadataOnlyCount++;
        }

        const tracks = status === 'complete' ? collection?.items?.map(normalizeEntry) : null;
        const music = (tracks ?? []).flatMap((entry) => {
          const track = entry?.track;

          return track?.id && !entry?.is_local && !track.is_local && (!track.type || track.type === 'track')
            ? [track]
            : [];
        });
        const skippedItems = (tracks?.length ?? 0) - music.length;
        unavailableItems += skippedItems;

        const existingContent = await this.contentService.search(context, {
          type: 'Playlist',
          external_id: playlist.id,
        });
        // Older rows could be metadata-only. Skip the per-track lookups only
        // when this connection already imported the same complete snapshot.
        if (
          playlist.snapshot_id &&
          existingContent.some(
            (row) =>
              row.connectionId === connection.id &&
              row.sourceData?.snapshot_id === playlist.snapshot_id &&
              row.sourceData?.tracks_status === 'complete',
          )
        ) {
          continue;
        }

        for (const track of music) {
          if (knownTracks.has(track.id)) {
            continue;
          }

          const existingTrack = await this.contentService.search(context, {
            type: 'Music',
            external_id: track.id,
          });
          if (existingTrack.length > 0) {
            knownTracks.add(track.id);
            continue;
          }

          await this.contentService.create(context, {
            connection_id: connection.id,
            title: track.name,
            type: 'Music',
            url: track.external_urls?.spotify || '',
            external_id: track.id,
            external_id_kind: SOURCE_NATIVE_EXTERNAL_ID_KIND,
            source_url: track.external_urls?.spotify || '',
            source_data: {
              album: track.album,
              artists: track.artists,
              duration_ms: track.duration_ms,
              explicit: track.explicit,
              popularity: track.popularity,
              preview_url: track.preview_url,
              uri: track.uri,
            },
          });
          knownTracks.add(track.id);
          tracksCreatedCount++;
        }

        if (existingContent.length > 0) {
          continue;
        }

        await this.contentService.create(context, {
          connection_id: connection.id,
          type: 'Playlist',
          title: playlist.name,
          text: playlist.description || '',
          url: playlist.external_urls?.spotify || '',
          external_id: playlist.id,
          external_id_kind: SOURCE_NATIVE_EXTERNAL_ID_KIND,
          source_url: playlist.external_urls?.spotify || '',
          source_data: {
            collaborative: playlist.collaborative,
            owner: playlist.owner,
            public: playlist.public,
            snapshot_id: playlist.snapshot_id,
            total_tracks: collection?.total ?? tracks?.length ?? null,
            tracks_status: skippedItems ? 'partial' : status,
            images: playlist.images,
            uri: playlist.uri,
            tracks,
          },
        });
        createdCount++;
      } catch {
        // Continue with independent playlists, then signal failure to the orchestrator.
        failedCount++;
      }
    }

    if (metadataOnlyCount || unavailableItems) {
      this.logger.warn('Spotify playlist contents have limited availability', {
        connectionId: connection.id,
        metadataOnlyCount,
        unavailableItems,
      });
    }

    if (forbiddenCount || incompleteCount || failedCount) {
      throw new Error(
        `Spotify playlists import failed (${forbiddenCount} forbidden, ${incompleteCount} incomplete, ${failedCount} failed)`,
      );
    }

    this.logger.log('Spotify Playlists transformation completed', {
      connectionId: connection.id,
      totalPlaylists: playlists.length,
      playlistsCreated: createdCount,
      tracksCreated: tracksCreatedCount,
    });
  }
}
