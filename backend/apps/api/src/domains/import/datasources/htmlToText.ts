// The flattener lives in common, since a chat answer's note lines use it as well
// as the importers. Kept here so the datasources' `./htmlToText` imports stand.
export * from '@ci/common/htmlToText';
