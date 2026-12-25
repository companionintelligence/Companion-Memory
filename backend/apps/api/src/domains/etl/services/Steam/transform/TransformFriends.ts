import { Injectable } from '@nestjs/common';

import { toServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { type Connection } from '@ci/domains/connections';
import { EntityIdentifierService } from '@ci/domains/graph';
import {
  CalendarEventService,
  type PersonIdentifier,
  PersonService,
  platformIdentity,
  statedIdentifiers,
} from '@ci/domains/memory';

import { ConnectionSyncJob } from '../../../types';

interface SteamFriendData {
  steamid: string;
  personaname: string;
  profileurl: string;
  avatar: string;
  avatarmedium: string;
  avatarfull: string;
  realname?: string;
  friend_since: number;
}

/** What a friend states that belongs to one person, read as `memory.forget` reads it off a person's row. */
function friendIdentifiers(friend: SteamFriendData): PersonIdentifier[] {
  return statedIdentifiers({ steam_id: friend.steamid });
}

@Injectable()
export class SteamFriendsTransformService {
  constructor(
    private readonly personService: PersonService,
    private readonly eventService: CalendarEventService,
    private readonly entityIdentifierService: EntityIdentifierService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(SteamFriendsTransformService.name);
  }

  async transform({ connection, syncJob }: { connection: Connection; syncJob: ConnectionSyncJob }) {
    const { userId, data } = syncJob;

    this.logger.log('Starting Steam Friends transformation', {
      userId,
      connectionId: connection.id,
    });

    try {
      const context = toServiceContext({ userId });
      const friends = (data?.friends as SteamFriendData[]) || [];

      if (friends.length === 0) {
        this.logger.log('No Steam friends found to transform', {
          userId,
          connectionId: connection.id,
        });

        return;
      }

      let personsCreatedCount = 0;
      let eventsCreatedCount = 0;
      let skippedCount = 0;

      // Every sync sends every friend again, the people the owner asked
      // `memory.forget` to erase included. Asked once for the whole list.
      const forgotten = await this.entityIdentifierService.findForgottenIdentifiers(
        userId,
        friends.flatMap(friendIdentifiers),
      );

      for (const friend of friends) {
        try {
          // Check if person already exists by steam_id in properties
          const existingEntities = await this.personService.search(
            { userId },
            {
              properties: {
                steam_id: friend.steamid,
                owner_user_id: userId,
              },
            },
          );

          if (existingEntities.length > 0) {
            this.logger.debug('Steam friend already exists, skipping', {
              steamid: friend.steamid,
              personaname: friend.personaname,
            });
            skippedCount++;
            continue;
          }

          const isForgotten = friendIdentifiers(friend).some(({ kind, valueNormalized }) =>
            forgotten.has(`${kind}:${valueNormalized}`),
          );

          if (isForgotten) {
            skippedCount++;
            continue;
          }

          // Create Person entity
          await this.personService.create(
            { userId },
            {
              name: friend.personaname,
              description: `Steam friend: ${friend.personaname}`,
              properties: {
                type: 'person',
                steam_id: friend.steamid,
                external_id: friend.steamid,
                source_url: `https://steamcommunity.com/profiles/${friend.steamid}`,
                avatar_url: friend.avatarfull || friend.avatar,
                owner_user_id: userId,
                connection_id: connection.id,
                sources: ['steam'],
                steam_data: {
                  personaname: friend.personaname,
                  profileurl: friend.profileurl,
                  realname: friend.realname,
                  friend_since: friend.friend_since,
                  avatar_medium_url: friend.avatarmedium,
                  last_synced: new Date().toISOString(),
                },
              },
            },
          );

          personsCreatedCount++;

          // Create Event for when the friendship was established
          if (friend.friend_since > 0) {
            await this.eventService.create(context, {
              connection_id: connection.id,
              title: `Became friends with ${friend.personaname}`,
              description: `Became friends with ${friend.personaname} on Steam`,
              event_type: 'friend_added',
              category: 'social',
              // The full triple gives this write its own idempotency: it used
              // to be guarded only by the person-exists check above, so a
              // replay after a person write that raced or half-failed would
              // duplicate the event (source_type alone engages neither
              // CalendarEventService.createOne's find-or-create nor the unique index).
              source_type: 'ETL',
              ...(() => {
                const identity = platformIdentity('steam', `friend_added:${friend.steamid}`);

                return { source_system: identity.system, source_id: identity.id };
              })(),
              start_time: new Date(friend.friend_since * 1000),
              metadata: {
                steamid: friend.steamid,
                personaname: friend.personaname,
                profileurl: friend.profileurl,
              },
            });

            eventsCreatedCount++;
          }

          this.logger.debug('Steam friend transformed and stored', {
            steamid: friend.steamid,
            personaname: friend.personaname,
          });
        } catch (error) {
          this.logger.error('Failed to transform individual Steam friend', {
            steamid: friend.steamid,
            personaname: friend.personaname,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      this.logger.log('Steam Friends transformation completed', {
        userId,
        connectionId: connection.id,
        totalFriends: friends.length,
        personsCreated: personsCreatedCount,
        eventsCreated: eventsCreatedCount,
        skipped: skippedCount,
      });
    } catch (error) {
      this.logger.error('Failed to transform Steam Friends', {
        userId,
        connectionId: connection.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      throw error;
    }
  }
}
