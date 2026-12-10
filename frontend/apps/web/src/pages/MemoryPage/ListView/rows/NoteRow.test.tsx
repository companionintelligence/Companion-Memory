import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { makeFragmentData } from '@/graphql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { notePreviewText } from './notePreviewText';
import { NOTE_FRAGMENT, NoteRow } from './NoteRow';

function makeNote(content: string | null, title = 'Trip ideas') {
  return makeFragmentData({ __typename: 'NoteType' as const, id: 'n1', title, content }, NOTE_FRAGMENT);
}

describe('NoteRow', () => {
  it('keeps the note\'s heading and paragraphs apart in its preview', () => {
    renderWithProviders(
      <NoteRow note={makeNote('<h1>nav-Trip ideas</h1><p>Lisbon, Porto</p><p> Faro</p>')} />,
    );

    expect(screen.getByText('nav-Trip ideas Lisbon, Porto Faro')).toBeInTheDocument();
  });

  it('shows no preview line for a note with no content', () => {
    const { container } = renderWithProviders(<NoteRow note={makeNote(null)} />);

    expect(container).toHaveTextContent(/^Trip ideas$/);
  });
});

describe('notePreviewText', () => {
  it('puts a space between blocks, list items and line breaks', () => {
    expect(notePreviewText('<p>See ppl-Jordan Lee</p><ul><li>Milk</li><li>Eggs</li></ul>')).toBe(
      'See ppl-Jordan Lee Milk Eggs',
    );
    expect(notePreviewText('<p>nav-Outbox test</p><p>edited</p>')).toBe('nav-Outbox test edited');
    expect(notePreviewText('first line<br>second line')).toBe('first line second line');
  });

  it('keeps inline formatting inside a word as it is', () => {
    expect(notePreviewText('<p>un<strong>believ</strong>able and <a href="#">a link</a></p>')).toBe(
      'unbelievable and a link',
    );
  });

  it('decodes entities and drops script and style text', () => {
    expect(
      notePreviewText('<style>p{color:red}</style><p>Fish &amp; chips</p><script>alert(1)</script>'),
    ).toBe('Fish & chips');
  });

  it('reads plain text as it is', () => {
    expect(notePreviewText('Just a line')).toBe('Just a line');
  });
});
