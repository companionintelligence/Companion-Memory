import { DeviceLayoutProvider } from '@ci/common';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { browserDrop } from '@/pages/ImportPage/browserDrop.fixture';

import { UploadModal } from './UploadModal';

/** A folder this person may not open: the browser lists it, and fails when it is read. */
const lockedFolder = {
  isFile: false,
  isDirectory: true,
  name: 'locked',
  fullPath: '/locked',
  createReader: () => ({
    readEntries: (_ok: unknown, err: (error: DOMException) => void) =>
      err(new DOMException('A directory could not be read', 'NotReadableError')),
  }),
};

/** Drops on the dialog, then takes the list back, as a browser does once the event has been handled. */
function drop(items: Parameters<typeof browserDrop>[0]) {
  const { dataTransfer, close } = browserDrop(items);

  fireEvent.drop(screen.getByText('Drag or click to upload'), { dataTransfer });
  close();
}

describe('UploadModal', () => {
  function renderModal() {
    render(
      <DeviceLayoutProvider args={[]}>
        <UploadModal open />
      </DeviceLayoutProvider>,
    );
  }

  it('takes every file of a drop, not only the first', async () => {
    renderModal();

    drop([{ file: new File(['1'], 'one.pdf') }, { file: new File(['2'], 'two.pdf') }]);

    expect(await screen.findByText('one.pdf')).toBeInTheDocument();
    expect(screen.getByText('two.pdf')).toBeInTheDocument();
  });

  it('says so when a drop could not be read, until the next one works', async () => {
    renderModal();

    drop([{ file: new File(['1'], 'one.pdf') }, { entry: lockedFolder }]);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something in that drop could not be read, so nothing was added. ' +
        'Check that you can open each item, then try again.',
    );
    expect(screen.queryByText('one.pdf')).not.toBeInTheDocument();

    drop([{ file: new File(['1'], 'one.pdf') }]);

    expect(await screen.findByText('one.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
