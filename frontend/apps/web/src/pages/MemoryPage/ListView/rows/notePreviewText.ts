import DOMPurify from 'dompurify';

/**
 * Elements that start a new line in a note. Their text is kept apart by a space.
 * They are also the only tags the sanitizer keeps.
 */
const BLOCK_TAGS = [
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'caption',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
];

const BLOCKS = BLOCK_TAGS.join(', ');

/**
 * A note's text on one line, for a list row's preview.
 *
 * Stripping every tag with nothing in its place glued a heading to the
 * paragraph under it ("Trip ideasLisbon, Porto"). The note is sanitized into a
 * detached DOM instead, keeping only the block elements. Every other tag goes
 * but keeps its text, apart from those whose content is never text to read
 * (script, style, svg, math, title, template and the like), which go whole.
 * Each block then gets a space either side and only the text is read back.
 */
export function notePreviewText(html: string): string {
  const body = DOMPurify.sanitize(html, { ALLOWED_TAGS: BLOCK_TAGS, ALLOWED_ATTR: [], RETURN_DOM: true });

  body.querySelectorAll(BLOCKS).forEach((element) => {
    element.before(' ');
    element.after(' ');
  });

  return (body.textContent ?? '').replace(/\s+/g, ' ').trim();
}
