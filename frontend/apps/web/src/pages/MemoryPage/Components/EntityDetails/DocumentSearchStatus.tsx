import { useQuery } from '@apollo/client/react';
import { GlobalUID } from '@ci/common';
import { Button } from '@ci/shadcn';

import { gql } from '@/graphql';
import { useSessionAuth } from '@/hooks/useSessionAuth';

import { useReadOnly } from './readOnly';

// Content.externalId can also be a provider ID. ContentResolver returns a
// mediaUrl only if it resolved that exact ID to an original file. Ask for
// both together on open, without adding provider IDs to the grid or shares.
export const GET_CONTENT_DOCUMENT = gql(`
  query GetContentDocument($id: ID!) {
    content(id: $id) {
      id
      externalId
      mediaUrl
      mimetype
    }
  }
`);

const FILE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isStoredDocument(content: { mediaUrl?: string | null; mimetype?: string | null }) {
  const type = content.mimetype?.trim();

  return Boolean(content.mediaUrl && type && !/^(image|video|audio)\//i.test(type));
}

// Fetch only for an open document. The list, previews and shared cards need
// neither per-file index counts nor any parser diagnostics.
export const GET_FILE_TEXT_COVERAGE = gql(`
  query GetFileTextCoverage($id: ID!) {
    file(id: $id) {
      id
      textCoverage {
        status
        reason
        chunks
        textIndexed
        withoutTerms
        embedded
        mobileIndexed
      }
    }
  }
`);

function failureNote(reason: string | null | undefined): string {
  switch (reason) {
    case 'memory_limit':
      return 'The conversion reached its memory limit. Try a smaller copy.';
    case 'worker_exit':
      return 'The document converter stopped before it finished.';
    case 'encoding':
      return 'The text encoding could not be read. Try saving a copy as UTF-8.';
    case 'encrypted':
      return 'The converter cannot open this protected document.';
    case 'timeout':
      return 'Conversion took too long. Try a smaller copy.';
    case 'archive_limit':
      return 'The archive could not be opened safely.';
    case 'upload_limit':
    case 'size_limit':
      return 'The document exceeds a conversion limit. Try a smaller copy.';
    case 'unsupported_type':
      return 'Memory cannot read this format. For older Word or PowerPoint files, save a copy as DOCX or PPTX and import the copy.';
    case 'conversion_failed':
      return 'Memory could not convert this document. Check that the original opens, then try importing a copy as DOCX or plain text.';
    case 'no_original':
      return 'The original file is unavailable for text extraction.';
    case 'read_failed':
      return 'Memory could not read the original file.';
    case 'storage_failed':
      return 'Memory could not save the extracted passages.';
    case 'index_queue_failed':
      return 'Memory extracted text but could not queue all passages for indexing.';
    case 'service_error':
      return 'The conversion service could not process this file. Check Jobs for updates.';
    default:
      return 'Text extraction did not finish. Check Jobs for details.';
  }
}

type Props = { id: string } | { contentId: string };

export function DocumentSearchStatus(props: Props) {
  const readOnly = useReadOnly();
  const { ready } = useSessionAuth();

  return ready && !readOnly ? <OwnerSearchStatus {...props} /> : null;
}

function OwnerSearchStatus(props: Props) {
  const contentId = 'contentId' in props ? props.contentId : null;
  const link = useQuery(GET_CONTENT_DOCUMENT, {
    variables: { id: contentId ?? '' },
    skip: !contentId,
    fetchPolicy: 'no-cache',
    notifyOnNetworkStatusChange: true,
  });

  const content = link.data?.content;
  let id = 'id' in props ? props.id : null;
  if (
    contentId &&
    content?.id === contentId &&
    isStoredDocument(content) &&
    content.externalId &&
    FILE_UUID.test(content.externalId)
  ) {
    id = GlobalUID.encode('file', content.externalId);
  }

  const file = useQuery(GET_FILE_TEXT_COVERAGE, {
    variables: { id: id ?? '' },
    skip: !id,
    fetchPolicy: 'no-cache',
    notifyOnNetworkStatusChange: true,
  });
  const { loading, error, refetch } = id ? file : link;
  const coverage = id && file.data?.file?.id === id ? file.data.file.textCoverage : null;
  if (!loading && !error && !coverage) {
    return null;
  }

  const rows =
    coverage && coverage.status === 'completed' && coverage.chunks > 0
      ? ([
          ['Text search', coverage.textIndexed],
          ['Semantic search', coverage.embedded],
          ['Device index', coverage.mobileIndexed],
        ] as const)
      : null;

  function summary() {
    if (error) {
      return 'Search status is unavailable. Try refreshing.';
    }

    if (!coverage) {
      return 'Checking search status…';
    }

    if (coverage.status === 'processing') {
      return 'Extracting text…';
    }

    if (coverage.status !== 'completed') {
      return failureNote(coverage.reason);
    }

    if (coverage.chunks === 0) {
      return coverage.reason === 'chunks_missing'
        ? 'Previously extracted passages are unavailable.'
        : 'No readable text was extracted. A scan may need text recognition (OCR).';
    }

    const extracted =
      coverage.chunks === 1
        ? '1 passage extracted'
        : `${coverage.chunks.toLocaleString()} passages extracted`;

    if (coverage.reason === 'index_queue_failed') {
      return `${extracted}. Some passages could not be queued for indexing.`;
    }

    if (coverage.reason === 'index_queue_pending') {
      return `${extracted}. Indexing requests are pending.`;
    }

    return extracted;
  }

  return (
    <section
      aria-label="Document search"
      className="min-w-0 space-y-2 rounded-xl border border-border/60 bg-card/45 p-4 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Document search</h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={loading}
          onClick={() => void refetch().catch(() => undefined)}
        >
          {loading ? 'Checking…' : 'Refresh'}
        </Button>
      </div>
      <p role="status" className="text-muted-foreground">
        {summary()}
      </p>
      {!error && coverage && rows && coverage.withoutTerms > 0 && (
        <p className="text-xs text-muted-foreground">
          {coverage.withoutTerms === 1
            ? 'One passage contains no searchable terms.'
            : `${coverage.withoutTerms.toLocaleString()} passages contain no searchable terms.`}
        </p>
      )}
      {!error && coverage && rows && (
        <dl className="space-y-1">
          {rows.map(([name, count]) => (
            <div key={name} className="flex flex-wrap justify-between gap-x-3">
              <dt>{name}</dt>
              <dd className="tabular-nums">
                {count.toLocaleString()} of {coverage.chunks.toLocaleString()}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
