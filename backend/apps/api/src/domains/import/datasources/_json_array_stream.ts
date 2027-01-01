/* Reads the elements of one array in a JSON file without holding the file in memory.
 *
 * `fs.readFile(path, 'utf8')` + `JSON.parse` cannot read a file whose text is longer than the largest string V8
 * allows (about 512 MB): it rejects with "Invalid string length" before the parser runs. Takeout exports go well
 * past that — a Google Timeline `Records.json` is routinely 500 MB to 1 GB. This walks the file in chunks, finds
 * the array under `key` at the top level (or the top-level array itself when `key` is null), and yields each
 * element parsed on its own, so memory is bounded by the largest single element, not by the file.
 *
 * It is not a general JSON parser: it tracks only nesting depth and string state to find element boundaries, and
 * leaves validity to JSON.parse of each element. A malformed element is reported through `onMalformed` and
 * skipped. A file that ends before the array closes (a truncated download) yields what it had and then throws,
 * so the caller can tell a short file from a complete one.
 *
 * `maxElementLength` bounds that largest element. Without it, one element that never closes (a corrupt file, or a
 * file built to do this) is collected until the process runs out of memory. With it, an element past the limit is
 * no longer collected: the walk goes on tracking its brackets, skips it when it closes and reports it through
 * `onOversized`.
 *
 * With `wholeValue` it yields the object or array under `key` itself, as one element, and stops there: a small value
 * that sits beside big arrays (Google Timeline's `userLocationProfile`) is read without parsing the arrays.
 */
import fs from 'node:fs';

const QUOTE = 34;
const BACKSLASH = 92;
const OPEN_OBJECT = 123;
const CLOSE_OBJECT = 125;
const OPEN_ARRAY = 91;
const CLOSE_ARRAY = 93;
const COMMA = 44;
const COLON = 58;
const SPACE = 32;
const MAX_KEY_LENGTH = 256;

export interface JsonArrayStreamOptions {
  /** Called for an element that is not valid JSON; the element is skipped. */
  onMalformed?: (error: Error) => void;
  /** Chunk size in characters-worth of bytes. Tests make it tiny to exercise chunk boundaries. */
  highWaterMark?: number;
  /** Longest element, in characters, that is collected and parsed. No limit when unset. */
  maxElementLength?: number;
  /** Called with the length of an element longer than `maxElementLength`; the element is skipped. */
  onOversized?: (length: number) => void;
  /** Yield the object or array under `key` as the one element, instead of the elements of an array there. */
  wholeValue?: boolean;
}

export async function* streamJsonArrayItems(
  filePath: string,
  key: string | null,
  options: JsonArrayStreamOptions = {},
): AsyncGenerator<unknown, void, undefined> {
  const stream = fs.createReadStream(filePath, {
    encoding: 'utf8',
    highWaterMark: options.highWaterMark ?? 1 << 20,
  });

  // Number of `{`/`[` currently open. The top-level object is depth 1.
  let depth = 0;
  let inString = false;
  let escaped = false;
  // Key tracking, only while looking for the array (depth 1, before it is found).
  let keyBuffer = '';
  let lastKey = '';
  let afterColon = false;
  // Depth inside the target array (its own opening bracket counted); -1 until the array is found.
  let arrayDepth = -1;
  // The element being collected, which may span chunks.
  let elementOpen = false;
  let elementIsContainer = false;
  let elementStart = -1;
  let parts: string[] = [];
  // Characters of the open element held in `parts`, and whether it has already passed `maxElementLength` (from
  // then on it is measured but not kept).
  let partsLength = 0;
  let oversized = false;
  const maxLength = options.maxElementLength;
  const wholeValue = options.wholeValue === true && key !== null;

  // The text of the element that ends with `tail`, or null when it is too long to parse. Resets the collector.
  const finish = (tail: string): string | null => {
    const length = partsLength + tail.length;
    const tooLong = oversized || (maxLength !== undefined && length > maxLength);
    const text = tooLong ? null : parts.join('') + tail;
    parts = [];
    partsLength = 0;
    oversized = false;
    if (tooLong) {
      options.onOversized?.(length);
    }

    return text;
  };

  for await (const chunk of stream as AsyncIterable<string>) {
    const length = chunk.length;
    if (elementOpen) {
      elementStart = 0;
    }

    for (let i = 0; i < length; i++) {
      const c = chunk.charCodeAt(i);

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === BACKSLASH) {
          escaped = true;
        } else if (c === QUOTE) {
          inString = false;
          if (depth === 1 && arrayDepth < 0) {
            lastKey = keyBuffer;
            afterColon = false;
          }
        } else if (depth === 1 && arrayDepth < 0 && keyBuffer.length < MAX_KEY_LENGTH) {
          keyBuffer += chunk[i];
        }

        continue;
      }

      switch (c) {
        case QUOTE:
          inString = true;
          escaped = false;
          if (depth === 1 && arrayDepth < 0) {
            keyBuffer = '';
          } else if (arrayDepth >= 0 && depth === arrayDepth && !elementOpen) {
            elementOpen = true;
            elementIsContainer = false;
            elementStart = i;
          }

          break;

        case OPEN_OBJECT:
        case OPEN_ARRAY:
          depth++;
          if (wholeValue && arrayDepth < 0 && depth === 2 && afterColon && lastKey === key) {
            // The value is the one element: the top-level object stands in for the array that holds it.
            arrayDepth = 1;
            elementOpen = true;
            elementIsContainer = true;
            elementStart = i;
          } else if (
            !wholeValue &&
            c === OPEN_ARRAY &&
            arrayDepth < 0 &&
            ((key === null && depth === 1) || (key !== null && depth === 2 && afterColon && lastKey === key))
          ) {
            arrayDepth = depth;
          } else if (arrayDepth >= 0 && depth === arrayDepth + 1 && !elementOpen) {
            elementOpen = true;
            elementIsContainer = true;
            elementStart = i;
          }

          break;

        case CLOSE_OBJECT:
        case CLOSE_ARRAY:
          if (arrayDepth >= 0 && depth === arrayDepth + 1 && elementOpen && elementIsContainer) {
            depth--;
            const text = finish(chunk.slice(elementStart, i + 1));
            elementOpen = false;
            elementStart = -1;
            const parsed = text === null ? null : tryParse(text, options.onMalformed);
            if (parsed?.ok) {
              yield parsed.value;
            }

            if (wholeValue) {
              stream.destroy();

              return;
            }
          } else if (arrayDepth >= 0 && depth === arrayDepth && c === CLOSE_ARRAY) {
            if (elementOpen && !elementIsContainer) {
              const text = finish(chunk.slice(elementStart, i));
              const parsed = text === null ? null : tryParse(text, options.onMalformed);
              if (parsed?.ok) {
                yield parsed.value;
              }
            }

            // The array is complete; whatever follows it in the file is not needed.
            stream.destroy();

            return;
          } else {
            depth--;
          }

          break;

        case COMMA:
          if (arrayDepth >= 0 && depth === arrayDepth && elementOpen && !elementIsContainer) {
            const text = finish(chunk.slice(elementStart, i));
            elementOpen = false;
            elementStart = -1;
            const parsed = text === null ? null : tryParse(text, options.onMalformed);
            if (parsed?.ok) {
              yield parsed.value;
            }
          }

          break;

        case COLON:
          if (depth === 1 && arrayDepth < 0) {
            afterColon = true;
          }

          break;

        default:
          // A number, true, false or null that is an array element.
          if (arrayDepth >= 0 && depth === arrayDepth && !elementOpen && c > SPACE) {
            elementOpen = true;
            elementIsContainer = false;
            elementStart = i;
          }
      }
    }

    if (elementOpen) {
      const from = Math.max(elementStart, 0);
      partsLength += length - from;
      if (!oversized && maxLength !== undefined && partsLength > maxLength) {
        oversized = true;
        parts = [];
      } else if (!oversized) {
        parts.push(chunk.slice(from));
      }
    }
  }

  if (arrayDepth >= 0) {
    throw new SyntaxError(
      `Unexpected end of JSON: the ${wholeValue ? 'value' : 'array'} ${key === null ? 'at the top level' : `"${key}"`} was not closed (truncated file?)`,
    );
  }
}

function tryParse(
  text: string,
  onMalformed: ((error: Error) => void) | undefined,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    onMalformed?.(error as Error);

    return { ok: false };
  }
}
