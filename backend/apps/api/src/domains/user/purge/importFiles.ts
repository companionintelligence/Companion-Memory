/**
 * The purge's view of the import folders on this server's disk: the files an account's imports
 * unpacked, and its inbox. They are in no table and in no bucket, so nothing else here finds them.
 *
 * The import domain's `AccountImportFilesService` implements it and `ImportModule` binds
 * {@link PURGE_IMPORT_FILES} to it. A token resolved lazily, as `ACCOUNT_GRANT_REVOKER` is, because
 * the import domain depends on this one.
 */
export interface PurgeImportFiles {
  /** Delete everything the account has there. Rejects when some of it cannot be deleted. Safe to repeat. */
  deleteFilesOf(userId: string): Promise<void>;
}

export const PURGE_IMPORT_FILES = 'PURGE_IMPORT_FILES';
