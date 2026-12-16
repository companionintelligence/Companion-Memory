import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { makeFragmentData } from '@/graphql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { htmlPreviewText } from '../../Components/htmlPreviewText';

import { NOTE_FRAGMENT, NoteRow } from './NoteRow';

function makeNote(content: string | null, title = 'Trip ideas') {
  return makeFragmentData({ __typename: 'NoteType' as const, id: 'n1', title, content }, NOTE_FRAGMENT);
}

describe('NoteRow', () => {
  it("keeps the note's heading and paragraphs apart in its preview", () => {
    renderWithProviders(
      <NoteRow note={makeNote('<h1>nav-Trip ideas</h1><p>Lisbon, Porto</p><p> Faro</p>')} />,
    );

    expect(screen.getByText('nav-Trip ideas Lisbon, Porto Faro')).toBeInTheDocument();
  });

  it('shows no preview line for a note with no content', () => {
    const { container } = renderWithProviders(<NoteRow note={makeNote(null)} />);

    expect(container).toHaveTextContent(/^Trip ideas$/);
  });

  it.each(['  \n\t ', '<p>&nbsp;</p>', '<p></p>', '<p>\u200b</p>', '<p>&shy;\u2060</p>'])(
    'shows no preview line for a blank note (%j)',
    (content) => {
      renderWithProviders(<NoteRow note={makeNote(content)} />);

      expect(screen.getByTestId('entity-row-title').nextElementSibling).toBeNull();
    },
  );

  it('shows markup typed into a note as text', () => {
    const { container } = renderWithProviders(
      <NoteRow note={makeNote('<p>&lt;img src=x onerror=alert(1)&gt; &lt;b&gt;bold&lt;/b&gt;</p>')} />,
    );

    expect(screen.getByText('<img src=x onerror=alert(1)> <b>bold</b>')).toBeInTheDocument();
    expect(container.querySelector('img, b')).toBeNull();
  });
});

describe('htmlPreviewText', () => {
  it('puts a space between blocks, list items and line breaks', () => {
    expect(htmlPreviewText('<p>See ppl-Jordan Lee</p><ul><li>Milk</li><li>Eggs</li></ul>')).toBe(
      'See ppl-Jordan Lee Milk Eggs',
    );
    expect(htmlPreviewText('<p>nav-Outbox test</p><p>edited</p>')).toBe('nav-Outbox test edited');
    expect(htmlPreviewText('first line<br>second line')).toBe('first line second line');
  });

  it('keeps inline formatting inside a word as it is', () => {
    expect(htmlPreviewText('<p>un<strong>believ</strong>able and <a href="#">a link</a></p>')).toBe(
      'unbelievable and a link',
    );
  });

  it('decodes entities and drops script and style text', () => {
    expect(
      htmlPreviewText('<style>p{color:red}</style><p>Fish &amp; chips</p><script>alert(1)</script>'),
    ).toBe('Fish & chips');
  });

  it('drops style, svg and math wherever they sit in the note', () => {
    expect(
      htmlPreviewText(
        '<p>Milk</p><style>p{color:red}</style><p>Eggs</p><svg><title>icon</title></svg><math><mi>x</mi></math>',
      ),
    ).toBe('Milk Eggs');
  });

  it('puts a space between sections and table cells', () => {
    expect(
      htmlPreviewText(
        '<section>Lisbon</section><article>Porto</article><table><thead><tr><th>Day</th></tr></thead><tbody><tr><td>Faro</td></tr></tbody></table>',
      ),
    ).toBe('Lisbon Porto Day Faro');
  });

  it('keeps the text of a block that carries an is attribute', () => {
    expect(htmlPreviewText('<p is="x-note">Hello</p><div is="x-card">World</div>')).toBe('Hello World');
  });

  it('puts a space between centered lines, fieldsets, dialogs and search blocks', () => {
    expect(
      htmlPreviewText(
        '<center>One</center><center>Two</center><fieldset><legend>Title</legend>Body</fieldset><search>Find</search><dialog>Ask</dialog>',
      ),
    ).toBe('One Two Title Body Find Ask');
  });

  it('keeps an emoji joined by zero-width joiners whole', () => {
    expect(htmlPreviewText('<p>Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}</p>')).toBe(
      'Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
    );
  });

  it('reads plain text as it is', () => {
    expect(htmlPreviewText('Just a line')).toBe('Just a line');
  });
});
