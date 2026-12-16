import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '@/test/renderWithProviders';

import { DocumentSearchStatus, GET_FILE_TEXT_COVERAGE } from './DocumentSearchStatus';

const request = { query: GET_FILE_TEXT_COVERAGE, variables: { id: 'file-id' } };

function response(status: string, reason: string | null, chunks = 0, indexed = 0, withoutTerms = 0) {
  return {
    request,
    result: {
      data: {
        file: {
          __typename: 'FileType',
          id: 'file-id',
          textCoverage: {
            __typename: 'FileTextCoverageType',
            status,
            reason,
            chunks,
            textIndexed: indexed,
            withoutTerms,
            embedded: 0,
            mobileIndexed: chunks,
          },
        },
      },
    },
  };
}

describe('DocumentSearchStatus', () => {
  it('does not conflate conversion with full index coverage', async () => {
    renderWithProviders(<DocumentSearchStatus id="file-id" />, {
      mocks: [response('completed', null, 5, 3)],
    });
    expect(await screen.findByText('5 passages extracted')).toBeVisible();
    expect(screen.getByText('3 of 5')).toBeVisible();
    expect(screen.getByText('0 of 5')).toBeVisible();
    expect(screen.getByText('5 of 5')).toBeVisible();
  });

  it.each([
    ['completed', 'no_text', 'No readable text was extracted'],
    ['completed', 'chunks_missing', 'Previously extracted passages'],
    ['processing', null, 'Extracting text'],
    ['failed', 'memory_limit', 'memory limit'],
    ['failed', 'worker_exit', 'converter stopped'],
    ['failed', 'encoding', 'UTF-8'],
    ['failed', 'encrypted', 'protected document'],
    ['failed', 'read_failed', 'could not read the original'],
    ['failed', 'storage_failed', 'could not save'],
    ['failed', 'index_queue_failed', 'could not queue'],
    ['failed', 'timeout', 'too long'],
    ['failed', 'archive_limit', 'opened safely'],
    ['skipped', 'no_original', 'original file is unavailable'],
    ['failed', 'private upstream text', 'Check Jobs'],
  ])('explains %s (%s) without suggesting a completed index', async (status, reason, expected) => {
    renderWithProviders(<DocumentSearchStatus id="file-id" />, { mocks: [response(status!, reason)] });
    expect(await screen.findByText(new RegExp(expected!))).toBeVisible();
    expect(screen.queryByText(/private upstream/)).toBeNull();
    expect(screen.queryByText('Text search')).toBeNull();
  });

  it('distinguishes an empty keyword vector from an indexing request still in progress', async () => {
    renderWithProviders(<DocumentSearchStatus id="file-id" />, {
      mocks: [response('completed', null, 2, 1, 1)],
    });
    expect(await screen.findByText(/One passage contains no searchable terms/)).toBeVisible();
    expect(screen.getByText('1 of 2')).toBeVisible();
    expect(screen.queryByText(/requests are pending/)).toBeNull();
  });

  it('shows partial coverage while an indexing request needs to be retried', async () => {
    renderWithProviders(<DocumentSearchStatus id="file-id" />, {
      mocks: [response('completed', 'index_queue_failed', 33, 32)],
    });
    expect(await screen.findByText(/33 passages extracted.*could not be queued/)).toBeVisible();
    expect(screen.getByText('32 of 33')).toBeVisible();
  });

  it('refreshes after a transport failure without revealing the response or triggering a parse', async () => {
    renderWithProviders(<DocumentSearchStatus id="file-id" />, {
      mocks: [{ request, error: new Error('private internal URL') }, response('completed', null, 1, 1)],
    });
    expect(await screen.findByText(/status is unavailable/)).toBeVisible();
    expect(screen.queryByText(/private internal/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('1 passage extracted')).toBeVisible();
  });

  it('renders no owner diagnostics when the server withholds coverage', async () => {
    renderWithProviders(<DocumentSearchStatus id="file-id" />, {
      mocks: [
        {
          request,
          result: {
            data: { file: { __typename: 'FileType', id: 'file-id', textCoverage: null } },
          },
        },
      ],
    });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Document search' })).toBeNull());
  });
});
