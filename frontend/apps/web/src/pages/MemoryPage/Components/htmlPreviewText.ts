import DOMPurify from 'dompurify';

/**
 * Elements that start a new line in the preview. Their text is kept apart by a space.
 * They are also the only tags the sanitizer keeps.
 */
const BLOCK_TAGS = [
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'caption',
  'center',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'legend',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'search',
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
 * Text that takes no room on screen: whitespace, soft hyphens, zero-width spaces
 * and joiners, word joiners. A preview made only of these is a blank line.
 */
const INVISIBLE_ONLY = /^[\s\u00AD\u200B-\u200D\u2060\uFEFF]*$/;

/**
 * Rich text on one line for a card or list preview.
 *
 * Stripping every tag with nothing in its place glued a heading to the
 * paragraph under it ("Trip ideasLisbon, Porto"). The HTML is sanitized down to
 * its block elements instead and read back in a detached document. Every other
 * tag goes but keeps its text, apart from those whose content is never text to
 * read (script, style, svg, math, title, template and the like), which go whole.
 * Each block then gets a space either side and only the text is read back.
 *
 * The sanitizer returns a string that is parsed again, not a DOM: with
 * `RETURN_DOM`, DOMPurify removes a kept block that carries an `is` attribute
 * along with all of its text.
 */
export function htmlPreviewText(html: string): string {
  const clean = DOMPurify.sanitize(html, { ALLOWED_TAGS: BLOCK_TAGS, ALLOWED_ATTR: [] });
  const { body } = new DOMParser().parseFromString(clean, 'text/html');

  body.querySelectorAll(BLOCKS).forEach((element) => {
    element.before(' ');
    element.after(' ');
  });

  const text = (body.textContent ?? '').replace(/\s+/g, ' ').trim();

  return INVISIBLE_ONLY.test(text) ? '' : text;
}
