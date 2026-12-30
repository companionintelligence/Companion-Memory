import type { ResolvedEntity } from '@ci/domains/entity-resolution';

import { SerializerService } from '../SerializerService';

function note(content: string | null, title: string | null = 'nav-Link test'): ResolvedEntity {
  return {
    type: 'note',
    id: 'note-1',
    entity: { id: 'note-1', title, content, createdAt: new Date('2026-12-09T16:00:00Z') },
  } as unknown as ResolvedEntity;
}

describe('SerializerService note lines', () => {
  const serializer = new SerializerService();

  it("gives a note's text, not the editor's HTML", () => {
    // What the chat's sources box showed under an answer about Jordan Lee.
    const html =
      '<p>nav-Link test</p><p>See <a data-entity-uid="person:01a2" data-entity-type="person" href="#">ppl-Jordan Lee</a>' +
      ' and <a data-entity-uid="place:01a3" data-entity-type="place" href="#">Blue Bottle Coffee</a>' +
      ' and <a data-entity-uid="note:01a4" data-entity-type="note" href="#">nav-Shopping list</a></p>';

    expect(serializer.serialize(note(html))).toBe(
      '[Note] nav-Link test — nav-Link test See ppl-Jordan Lee and Blue Bottle Coffee and nav-Shopping list',
    );
  });

  it('decodes entities and cuts the text, not the markup, at 120 characters', () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const line = serializer.serialize(note(`<h1>Fish &amp; chips</h1><ul><li>${words}</li></ul>`, 'Dinner'))!;
    const detail = line.slice('[Note] Dinner — '.length);

    expect(line.startsWith('[Note] Dinner — Fish & chips word0 word1')).toBe(true);
    expect(detail).toHaveLength(120);
    expect(line).not.toMatch(/[<>]/);
  });

  it('keeps a plain-text note as it is and a note with no body as its title', () => {
    expect(serializer.serialize(note('Call the plumber about the leak'))).toBe(
      '[Note] nav-Link test — Call the plumber about the leak',
    );
    expect(serializer.serialize(note(null, null))).toBe('[Note] Untitled');
    expect(serializer.serialize(note('<p></p>', 'Empty'))).toBe('[Note] Empty');
  });

  it('never ends the cut on half of an emoji', () => {
    // A lone high surrogate is written to jsonb as `\ud83d`, which Postgres refuses. These lines
    // are stored as the answer's sources.
    const line = serializer.serialize(note(`<p>${'a'.repeat(119)}\u{1F642} more</p>`, 'Mood'))!;

    expect(line).toBe(`[Note] Mood — ${'a'.repeat(119)}`);
    expect(JSON.stringify(line)).not.toMatch(/\\ud[89ab]/i);
  });

  it('gives a note folded into a Content node its text but leaves other content as it is', () => {
    const content = (type: string, text: string): ResolvedEntity =>
      ({
        type: 'content',
        id: 'c-1',
        entity: { id: 'c-1', title: 'Groceries', type, text },
      }) as unknown as ResolvedEntity;

    expect(serializer.serialize(content('note', '<p>Milk</p><p>Eggs &amp; bread</p>'))).toBe(
      '[Content] Groceries — Milk Eggs & bread',
    );
    expect(serializer.serialize(content('document', 'a <b> c'))).toBe('[Content] Groceries — a <b> c');
  });
});
