import DOMPurify from 'dompurify';

/** Elements that start a new line in a note. Their text is kept apart by a space. */
const BLOCKS =
  'address, blockquote, br, dd, div, dl, dt, figcaption, h1, h2, h3, h4, h5, h6, hr, li, ol, p, pre, table, td, th, tr, ul';

/**
 * A note's text on one line, for a list row's preview.
 *
 * Stripping every tag with nothing in its place glued a heading to the
 * paragraph under it ("Trip ideasLisbon, Porto"). The note is sanitized into a
 * detached DOM instead (no script or style survives, nothing loads), each block
 * gets a space either side, and only the text is read back.
 */
export function notePreviewText(html: string): string {
  const body = DOMPurify.sanitize(html, { RETURN_DOM: true });

  body.querySelectorAll(BLOCKS).forEach((element) => {
    element.before(' ');
    element.after(' ');
  });

  return (body.textContent ?? '').replace(/\s+/g, ' ').trim();
}
