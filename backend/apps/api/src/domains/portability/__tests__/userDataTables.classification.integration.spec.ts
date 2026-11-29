import { DataSource } from 'typeorm';

import { databaseAvailability, resolveConnection } from '../../__tests__/support/databaseConnection';
import {
  DISCOVER_USER_TABLES_SQL,
  type DiscoveredUserColumn,
  EXCLUDED_TABLES,
  USER_DATA_SCHEMAS,
  groupUserTables,
  qualifiedName,
} from '../userDataTables';

/**
 * Export and import find tables in the catalog, so a new one is carried the day
 * it is created, a new table of secrets included. This reads the migrated schema
 * and fails when a carried table has a column named like a secret, a code or a
 * proof of identity that nobody has looked at.
 *
 * When it fails: if an archive must never take or supply the row, add the table
 * to {@link EXCLUDED_TABLES}. Otherwise add the column to {@link CARRIED} below,
 * under the group that says why.
 */
const LOOKS_LIKE_A_CREDENTIAL =
  /(^|_)(apikey|auth|code|cookie|credentials?|digest|hash|hashed|jwks?|keys?|otp|p256dh|passphrase|passwd|password|salt|secrets?|token|totp)(_|$)/;

const CARRIED = [
  // Only the name looks it: ids, counts, content and dedupe hashes, object keys.
  'ci.entity_type_proposals.proposed_natural_key',
  'ci.event_candidates.dedupe_key',
  'ci.events.color_token',
  'ci.files.hash',
  'ci.files.key', // an import replaces any key the account does not already own
  'ci.forgotten_identifiers.identifier_digest',
  'ci.graph_enrichment_proposals.content_hash',
  'ci.object_observations.detection_key',
  'ci.position.postal_code',
  'ci.retrieval_query_log.query_token_count',
  'ci.tool_invocations.api_key_id',
  'ci.tool_invocations.error_code',
  'ci.unfurls.resolve_key',
  'ci_search.embeddings.source_hash',
  'hbpe.token_stream.token_id',
  'hbpe.token_stream_rollup.token_id',
  // Something the person keeps in their memory.
  'ci.objects.license_key',
  // The account's outside sign-ins, push registration and share links.
  'ci.connections.access_token',
  'ci.connections.refresh_token',
  'ci.connections.token_expiry',
  'ci.devices.push_token',
  'ci.provider_keys.client_secret',
  'ci.saved_searches.share_token',
];

const CLASSIFICATION_DATABASE_ENV = {
  urlEnvVar: 'PORTABILITY_TEST_DATABASE_URL',
  probeTimeoutEnvVar: 'PORTABILITY_TEST_PROBE_TIMEOUT_MS',
};

const availability = databaseAvailability(CLASSIFICATION_DATABASE_ENV);
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[portability/userDataTables.classification] SKIPPED — ${availability.reason}`);
}

describeWithDatabase(`What export and import carry, in the migrated schema (${availability.target})`, () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    const connection = resolveConnection(CLASSIFICATION_DATABASE_ENV);

    if (connection == null) {
      throw new Error('databaseAvailability passed but no connection resolved');
    }

    dataSource = new DataSource({
      type: 'postgres',
      ...(connection.url != null
        ? { url: connection.url }
        : {
            host: connection.host,
            port: connection.port,
            username: connection.username,
            password: connection.password,
            database: connection.database,
          }),
    });
    await dataSource.initialize();
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('has every credential-like column of a carried table classified', async () => {
    const discovered = (await dataSource.query(DISCOVER_USER_TABLES_SQL, [
      USER_DATA_SCHEMAS,
    ])) as DiscoveredUserColumn[];

    const found = groupUserTables(discovered).flatMap((table) =>
      table.columns
        .filter((column) => LOOKS_LIKE_A_CREDENTIAL.test(column))
        .map((column) => `${qualifiedName(table)}.${column}`),
    );

    // `unclassified` is new: see this file's top comment. `gone` is a CARRIED
    // entry that names nothing carried any more, so delete it.
    expect({
      unclassified: found.filter((column) => !CARRIED.includes(column)),
      gone: CARRIED.filter((column) => !found.includes(column)),
    }).toEqual({ unclassified: [], gone: [] });
  });

  it('excludes only tables the schema has, so a misspelt name cannot pass for one', async () => {
    const missing = (await dataSource.query(
      'SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(name) IS NULL ORDER BY name',
      [[...EXCLUDED_TABLES]],
    )) as Array<{ name: string }>;

    expect(missing).toEqual([]);
  });
});
