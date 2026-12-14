import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

/** One link a writer is about to store, and the row it has to name. */
export interface OwnedLink {
  /** The column being written, as the caller sent it (`place_entity_id`). */
  field: string;
  /** The table the id names, schema-qualified and already quoted where needed (`ci.entities`). */
  table: string;
  key: string;
  /** That table's owner column (`owner_user_id`, `user_id`). */
  ownerColumn: string;
  ids: ReadonlyArray<string | null | undefined>;
  /**
   * Set where an id may name no row and still be right, so that it is a dead pointer rather than a
   * link: a file id, since files are purged while the rows that name them stay, and content's
   * `external_id`, which can be a remote platform's uuid. Only another account's row is refused
   * there. Every other link takes the caller's own rows and nothing else.
   */
  unknownIdsPass?: true;
}

/**
 * The tables a link names: each one's key and the column that says whose row it is, the
 * same column the import scopes the table by. Spread into an {@link OwnedLink}.
 */
export const OWNED_TABLES = {
  content: { table: 'ci.content', key: 'id', ownerColumn: 'user_id' },
  entities: { table: 'ci.entities', key: 'entity_id', ownerColumn: 'owner_user_id' },
  events: { table: 'ci.events', key: 'event_id', ownerColumn: 'user_id' },
  files: { table: 'ci.files', key: 'id', ownerColumn: 'user_id' },
  objects: { table: 'ci.objects', key: 'object_id', ownerColumn: 'user_id' },
  productModels: { table: 'ci.product_models', key: 'product_id', ownerColumn: 'user_id' },
} as const satisfies Record<string, Pick<OwnedLink, 'table' | 'key' | 'ownerColumn'>>;

const UUID_INPUT = /^(?:\{[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}\}|[0-9a-f]{4}(?:-?[0-9a-f]{4}){7})$/i;

/**
 * Whether Postgres reads `value` as a uuid: 32 hex digits, a hyphen allowed after any group of
 * four, the whole optionally in braces. Every key the lookup below names is cast with `::uuid[]`.
 */
export function isUuidInput(value: string): boolean {
  return UUID_INPUT.test(value);
}

/** An id as a refusal quotes it: the caller's own input, cut short so a long one cannot fill the answer. */
export function quotedId(id: string): string {
  return JSON.stringify(id.length > 64 ? `${id.slice(0, 64)}...` : id);
}

const notAUuid = (field: string, id: string, what: string): string =>
  `${field} ${quotedId(id)} is not a uuid, so the ${what} was refused.`;

const notOwned = (field: string, id: string, table: string, what: string): string =>
  `${field} ${id} is not a row of ${table} in this account, so the ${what} was refused.`;

/**
 * A batch write that {@link refuseForeignLinksByRow} refused, saying which of its rows were refused.
 *
 * The message is the one {@link refuseForeignLinks} gives the whole batch, so a caller that reads
 * only the message hears what it always did. `refusedRows` maps the index of each refused row, in the
 * array the writer was handed, to the reason {@link refuseForeignLinks} gives that row on its own. A
 * caller that writes for many records at once (the `/v1` bulk routes) can set those records aside and
 * write the rest.
 */
export class RefusedLinksException extends BadRequestException {
  constructor(
    message: string,
    readonly refusedRows: ReadonlyMap<number, string>,
  ) {
    super(message);
  }
}

/**
 * Refuse a write whose links name anything but the caller's own rows.
 *
 * A foreign key only asks that the row exists, and some link columns have none,
 * so a writer that took an id on trust stored a link from this account's row to
 * someone else's: a receipt at another account's place. Such a link shows their
 * row in this account's graph, and it is also what an import of this account's
 * own export refuses (`UserDataPortabilityService.refuseLinksOutOfAccount`), so
 * the account could no longer restore its export.
 *
 * An id that names no row gets the same refusal as one that names another
 * account's row or a row with no owner, whether or not the column has a key.
 * The answer then tells a caller nothing about which ids exist outside its own
 * account. A link marked {@link OwnedLink.unknownIdsPass} lets an id that names
 * no row through.
 *
 * Every link is checked in one statement, and the first one listed that names
 * anything but the caller's own row is the one the refusal names.
 *
 * An id that is not a uuid at all is refused before that statement. It would
 * fail the statement's uuid cast, and `formatError` reports that as "Internal
 * server error" with nothing to say which field was wrong.
 *
 * `field`, `table`, `key` and `ownerColumn` come from the caller's code, never
 * from the request.
 */
export async function refuseForeignLinks(
  manager: Pick<EntityManager, 'query'>,
  ownerId: string,
  links: readonly OwnedLink[],
  what: string,
): Promise<void> {
  const checked = links
    .map((link) => ({ link, named: [...new Set(link.ids.filter((id): id is string => id != null))] }))
    .filter(({ named }) => named.length > 0);

  if (checked.length === 0) {
    return;
  }

  for (const { link, named } of checked) {
    const malformed = named.find((id) => !isUuidInput(id));

    if (malformed !== undefined) {
      throw new BadRequestException(notAUuid(link.field, malformed, what));
    }
  }

  const lookups = checked.map(({ link: { table, key, ownerColumn, unknownIdsPass } }, index) =>
    unknownIdsPass
      ? `(SELECT ${index} AS link, ${key}::text AS id FROM ${table}
           WHERE ${key} = ANY($${index + 2}::uuid[]) AND ${ownerColumn} IS DISTINCT FROM $1::uuid
           LIMIT 1)`
      : `(SELECT ${index} AS link, named.id::text AS id
            FROM unnest($${index + 2}::uuid[]) WITH ORDINALITY AS named(id, position)
           WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ${key} = named.id AND ${ownerColumn} = $1::uuid)
           ORDER BY named.position
           LIMIT 1)`,
  );
  const [found] = ((await manager.query(
    `SELECT link, id FROM (${lookups.join('\n UNION ALL ')}) unowned_link ORDER BY link LIMIT 1`,
    [ownerId, ...checked.map(({ named }) => named)],
  )) ?? []) as Array<{ link: number; id: string }>;

  if (found) {
    const { field, table } = checked[found.link].link;

    throw new BadRequestException(notOwned(field, found.id, table, what));
  }
}

/**
 * {@link refuseForeignLinks} for a batch, naming every row it refuses.
 *
 * The batch is checked by {@link refuseForeignLinks} itself, so what it takes and what it refuses
 * are unchanged. A batch it takes costs nothing more. When it refuses more than one row, one more
 * statement finds each row that links to anything but the caller's own rows. The refusal is then a
 * {@link RefusedLinksException} that names them. Nothing of the batch is written either way.
 *
 * `linksOf` is the writer's own list of links. It is called with the whole batch and with each row
 * alone, so it must list the same links in the same order whatever rows it is given.
 */
export async function refuseForeignLinksByRow<Row>(
  manager: Pick<EntityManager, 'query'>,
  ownerId: string,
  rows: readonly Row[],
  linksOf: (rows: readonly Row[]) => OwnedLink[],
  what: string,
): Promise<void> {
  try {
    await refuseForeignLinks(manager, ownerId, linksOf(rows), what);
  } catch (err) {
    if (!(err instanceof BadRequestException)) {
      throw err;
    }

    // A batch of one is refused for the reason that row gets on its own, so it needs no lookup.
    if (rows.length === 1) {
      throw new RefusedLinksException(err.message, new Map([[0, err.message]]));
    }

    let refusedRows: Map<number, string>;

    try {
      refusedRows = await refusedRowReasons(
        manager,
        ownerId,
        rows.map((row) => linksOf([row])),
        what,
      );
    } catch {
      // The batch is still refused. A failed lookup must not turn that 400 into a database error,
      // so the refusal stands as refuseForeignLinks gave it, naming no row.
      throw err;
    }

    throw new RefusedLinksException(err.message, refusedRows);
  }
}

/** Where a link has to find its rows, so that links into the same rows share one lookup. */
const lookupTarget = ({ table, key, ownerColumn, unknownIdsPass }: OwnedLink): string =>
  [table, key, ownerColumn, unknownIdsPass ? 'unknown ids pass' : 'own rows only'].join('\u0000');

/**
 * For each row's links, the reason {@link refuseForeignLinks} would refuse that row alone, if it would.
 *
 * Every well-formed id goes into one statement, once for each table it has to be a row of. The
 * statement answers every id that is not the caller's row. The ids go in as text and come back twice:
 * as sent (so a row's id is found again however it was spelled) and as the uuid Postgres reads it,
 * which is how {@link refuseForeignLinks} quotes it.
 */
async function refusedRowReasons(
  manager: Pick<EntityManager, 'query'>,
  ownerId: string,
  rowLinks: ReadonlyArray<readonly OwnedLink[]>,
  what: string,
): Promise<Map<number, string>> {
  const targets = new Map<string, { link: OwnedLink; ids: Set<string> }>();

  for (const link of rowLinks.flat()) {
    const target = lookupTarget(link);
    const entry = targets.get(target) ?? { link, ids: new Set<string>() };

    for (const id of link.ids) {
      if (id != null && isUuidInput(id)) {
        entry.ids.add(id);
      }
    }

    targets.set(target, entry);
  }

  const lookups = [...targets.entries()].filter(([, { ids }]) => ids.size > 0);
  const unowned = new Map<string, Map<string, string>>(lookups.map(([target]) => [target, new Map()]));

  if (lookups.length > 0) {
    const statements = lookups.map(([, { link }], index) => {
      const { table, key, ownerColumn, unknownIdsPass } = link;
      const outside = unknownIdsPass
        ? `EXISTS (SELECT 1 FROM ${table} WHERE ${key} = named.id::uuid AND ${ownerColumn} IS DISTINCT FROM $1::uuid)`
        : `NOT EXISTS (SELECT 1 FROM ${table} WHERE ${key} = named.id::uuid AND ${ownerColumn} = $1::uuid)`;

      return `(SELECT ${index} AS target, named.id AS sent, named.id::uuid::text AS id
                 FROM unnest($${index + 2}::text[]) AS named(id)
                WHERE ${outside})`;
    });
    const found = ((await manager.query(
      `SELECT target, sent, id FROM (${statements.join('\n UNION ALL ')}) unowned_link`,
      [ownerId, ...lookups.map(([, { ids }]) => [...ids])],
    )) ?? []) as Array<{ target: number; sent: string; id: string }>;

    for (const { target, sent, id } of found) {
      unowned.get(lookups[target][0])?.set(sent, id);
    }
  }

  const reasons = new Map<number, string>();

  rowLinks.forEach((links, row) => {
    // The order refuseForeignLinks keeps: an id that is not a uuid first, then the first link listed
    // that names anything but the caller's own row.
    const named = links.map((link) => ({
      link,
      ids: [...new Set(link.ids.filter((id): id is string => id != null))],
    }));
    const malformed = named
      .map(({ link, ids }) => ({ link, id: ids.find((id) => !isUuidInput(id)) }))
      .find(({ id }) => id !== undefined);

    if (malformed?.id !== undefined) {
      reasons.set(row, notAUuid(malformed.link.field, malformed.id, what));

      return;
    }

    for (const { link, ids } of named) {
      const outside = unowned.get(lookupTarget(link));
      const id = ids.find((candidate) => outside?.has(candidate));

      if (id !== undefined) {
        reasons.set(row, notOwned(link.field, outside?.get(id) ?? id, link.table, what));

        return;
      }
    }
  });

  return reasons;
}
