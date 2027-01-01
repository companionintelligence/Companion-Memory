import { createHash } from 'node:crypto';

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';

import { spatialTwin, type SaveTwin } from '../spatialTwin';

const digest = (request: object) => createHash('sha256').update(JSON.stringify(request)).digest('hex');
type TwinRow = {
  id: string;
  version: number;
  observed: unknown;
  inferred: unknown;
  proposed: unknown;
};

// Validate storage again before disclosing any layer. Never serialize a
// database row, including the account-scoped deduplication key, directly.
function visibleTwin({ id, version, observed, inferred, proposed }: TwinRow) {
  const twin = spatialTwin.parse({ schema: 'companion.twin.v1', observed, inferred, proposed });

  return { id, version, twin };
}

@Injectable()
export class SpatialTwinService {
  constructor(private readonly db: DataSource) {}

  // Twin storage is private to a signed-in owner, independent of Plan. It
  // never emits indexing events or enters the visit and task read paths.
  async twins({ userId }: UserServiceContext) {
    const rows = await this.db.query<TwinRow[]>(
      `SELECT id,version,observed,inferred,proposed FROM ci.spatial_twins
       WHERE twin_owner=$1 AND id IS NOT NULL ORDER BY updated_at DESC,id`,
      [userId],
    );

    return { items: rows.map(visibleTwin) };
  }

  async saveTwin({ userId }: UserServiceContext, { twin, version }: SaveTwin) {
    const { observed, inferred, proposed } = twin;
    const key = digest({ schema: twin.schema, userId, source: observed.sourceId });
    const values = [
      userId,
      key,
      JSON.stringify(observed),
      JSON.stringify(inferred),
      JSON.stringify(proposed),
    ];

    return this.db.transaction(async (manager) => {
      if (version === 0) {
        await manager.query(
          `INSERT INTO ci.spatial_twins (twin_owner,source_key,observed,inferred,proposed)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (twin_owner,source_key) DO NOTHING`,
          values,
        );
      }

      // Compare JSONB, independent of property order. A withdrawn row has
      // no layers, so it can match neither a retry nor a new proposal.
      const [current] = await manager.query<Array<TwinRow & { same: boolean }>>(
        `SELECT id,version,observed,inferred,proposed,proposed=$5::jsonb AS same
         FROM ci.spatial_twins WHERE twin_owner=$1 AND source_key=$2
           AND observed=$3::jsonb AND inferred=$4::jsonb FOR UPDATE`,
        values,
      );
      if (!current) {
        throw new ConflictException();
      }

      if (current.same && (current.version === version || current.version === version + 1)) {
        return visibleTwin(current);
      }

      if (current.version !== version || version === 2147483647) {
        throw new ConflictException();
      }

      await manager.query(
        `UPDATE ci.spatial_twins SET proposed=$3,version=version+1,updated_at=now()
         WHERE twin_owner=$1 AND source_key=$2`,
        [userId, key, values[4]],
      );

      return visibleTwin({ ...current, version: version + 1, proposed });
    });
  }

  async removeTwin({ userId }: UserServiceContext, id: string, version: number) {
    return this.db.transaction(async (manager) => {
      const [row] = await manager.query<{ version: number }[]>(
        'SELECT version FROM ci.spatial_twins WHERE twin_owner=$1 AND id=$2 FOR UPDATE',
        [userId, id],
      );
      if (!row) {
        throw new NotFoundException();
      }

      if (row.version !== version) {
        throw new ConflictException();
      }

      await manager.query(
        `UPDATE ci.spatial_twins SET observed=NULL,inferred=NULL,proposed=NULL,id=NULL,version=NULL,updated_at=NULL
         WHERE twin_owner=$1 AND id=$2`,
        [userId, id],
      );

      return { deleted: true };
    });
  }
}
