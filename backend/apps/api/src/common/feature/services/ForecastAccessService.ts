import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { z } from 'zod/v3';

const schema = z.object({
  paused: z.boolean().default(false),
  training: z.boolean().default(false),
  assistant: z.boolean().default(false),
  places: z.boolean().default(true),
  metrics: z.boolean().default(true),
  calendar: z.boolean().default(false),
});

export const forecastPatch = schema
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0);
export type ForecastPreferences = z.infer<typeof schema>;
export type ForecastRecipient =
  | 'API client'
  | 'assistant'
  | 'chat'
  | 'task suggestions'
  | 'next places tool'
  | 'forecast quality tool'
  | 'forecast tool';
export type ForecastUse = Exclude<keyof ForecastPreferences, 'paused'> | 'timeline';

@Injectable()
export class ForecastAccessService {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  // No preference cache. A queued job, a second API process and a new assistant
  // request each have to see a pause that was committed in the meantime.
  async preferences(userId: string): Promise<ForecastPreferences> {
    const [row] = await this.database.query(
      'SELECT forecast_preferences AS preferences FROM ci.users WHERE id = $1 AND deleted_at IS NULL',
      [userId],
    );
    if (!row) {
      throw new ForbiddenException();
    }

    return schema.parse(row.preferences);
  }

  async save(userId: string, patch: Partial<ForecastPreferences>): Promise<ForecastPreferences> {
    // Update only the changed switches. A second browser must not restore
    // permissions from an older copy of the settings.
    const [row] = await this.database.query(
      `WITH saved AS (
         UPDATE ci.users
         SET forecast_preferences = forecast_preferences || $2::jsonb,
             forecast_generation = forecast_generation + CASE WHEN
             $2::jsonb @> '{"paused":true}' OR $2::jsonb @> '{"training":false}' THEN 1 ELSE 0 END
         WHERE id = $1 AND deleted_at IS NULL RETURNING forecast_preferences
       ) SELECT forecast_preferences AS preferences FROM saved`,
      [userId, JSON.stringify(forecastPatch.parse(patch))],
    );
    if (!row) {
      throw new ForbiddenException();
    }

    return schema.parse(row.preferences);
  }

  async allows(userId: string, use: ForecastUse): Promise<boolean> {
    const settings = await this.preferences(userId);

    return !settings.paused && (use === 'timeline' || settings[use]);
  }

  async trainingGeneration(userId: string): Promise<string | null> {
    const [row] = await this.database.query(
      `SELECT forecast_generation::text AS generation FROM ci.users
       WHERE id = $1 AND deleted_at IS NULL
         AND forecast_preferences @> '{"training": true}'
         AND NOT forecast_preferences @> '{"paused": true}'`,
      [userId],
    );

    return row?.generation ?? null;
  }

  // Recheck before returning a result to an assistant. A pause or consent
  // change can land while a sidecar request is running. Store no prompt or text.
  async markShared(userId: string, recipient: ForecastRecipient): Promise<boolean> {
    const rows = await this.database.query(
      `WITH shared AS (
         UPDATE ci.users SET forecast_last_shared_at = now(), forecast_last_shared_with = $2
         WHERE id = $1 AND deleted_at IS NULL
           AND forecast_preferences @> '{"assistant": true}'
           AND ($2 <> 'next places tool' OR NOT forecast_preferences @> '{"places": false}')
           AND NOT forecast_preferences @> '{"paused": true}'
         RETURNING 1
       ) SELECT * FROM shared`,
      [userId, recipient],
    );

    return rows.length === 1;
  }
}
