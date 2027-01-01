import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { streamJsonArrayItems } from '../_json_array_stream';

function tmpFile(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-jsonstream-'));
  const file = path.join(dir, 'data.json');
  fs.writeFileSync(file, text);

  return file;
}

async function collect(
  file: string,
  key: string | null,
  highWaterMark?: number,
  onMalformed?: (e: Error) => void,
) {
  const out: unknown[] = [];
  for await (const item of streamJsonArrayItems(file, key, { highWaterMark, onMalformed })) {
    out.push(item);
  }

  return out;
}

describe('streamJsonArrayItems', () => {
  const doc = {
    version: 3,
    note: 'locations',
    nested: { locations: [{ wrong: true }] },
    locations: [
      { a: 1, tag: 'braces } ] { [ inside "a string"', e: 'esc \\" quote \\\\ and \u00e9 \ud83d\ude00' },
      { list: [1, [2, 3], { deep: [{ x: 1 }] }], empty: {}, none: null },
      { t: true },
    ],
    after: [{ ignored: 1 }],
  };
  const text = JSON.stringify(doc, null, 1);

  it('yields every element of the named top-level array and nothing else', async () => {
    const items = await collect(tmpFile(text), 'locations');
    expect(items).toEqual(doc.locations);
  });

  it('gives the same result at every chunk size, including one character at a time', async () => {
    const file = tmpFile(text);
    for (const size of [1, 2, 3, 5, 7, 13, 64, 1 << 20]) {
      expect(await collect(file, 'locations', size)).toEqual(doc.locations);
    }
    // One character at a time is hundreds of reads, which a busy disk stretches past 5 seconds.
  }, 30_000);

  it('keeps a multi-byte character intact when a chunk boundary falls inside it', async () => {
    const file = tmpFile(JSON.stringify({ locations: [{ s: '\u00e9\ud83d\ude00\u4e2d' }] }));
    expect(await collect(file, 'locations', 1)).toEqual([{ s: '\u00e9\ud83d\ude00\u4e2d' }]);
  });

  it('finds the array when it is not the first key, and when other values come before it', async () => {
    const file = tmpFile('{"a": "x", "b": 5, "c": [9], "locations": [{"k":1}], "d": 1}');
    expect(await collect(file, 'locations', 4)).toEqual([{ k: 1 }]);
  });

  it('reads a top-level array when the key is null', async () => {
    expect(await collect(tmpFile('[{"a":1}, {"b":2},{"c":3}]'), null, 3)).toEqual([
      { a: 1 },
      { b: 2 },
      { c: 3 },
    ]);
  });

  it('reads an array of primitives', async () => {
    expect(await collect(tmpFile('{"v": [1, "two", true, null, 4.5, -6e2]}'), 'v', 2)).toEqual([
      1,
      'two',
      true,
      null,
      4.5,
      -600,
    ]);
  });

  it('yields nothing for an empty array, a missing key, or an empty file', async () => {
    expect(await collect(tmpFile('{"locations": []}'), 'locations')).toEqual([]);
    expect(await collect(tmpFile('{"other": [{"a":1}]}'), 'locations')).toEqual([]);
    expect(await collect(tmpFile(''), 'locations')).toEqual([]);
  });

  it('skips a malformed element, reports it, and carries on', async () => {
    const bad: string[] = [];
    const items = await collect(
      tmpFile('{"locations": [{"a":1}, {"b": nope}, {"c":3}]}'),
      'locations',
      5,
      (e) => bad.push(e.message),
    );
    expect(items).toEqual([{ a: 1 }, { c: 3 }]);
    expect(bad).toHaveLength(1);
  });

  it('yields what it had and then throws when the file ends before the array closes', async () => {
    const out: unknown[] = [];
    const run = async () => {
      for await (const item of streamJsonArrayItems(
        tmpFile('{"locations": [{"a":1}, {"b":2}, {"c":'),
        'locations',
        {
          highWaterMark: 6,
        },
      )) {
        out.push(item);
      }
    };

    await expect(run()).rejects.toThrow(/Unexpected end of JSON/);
    expect(out).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('stops reading once the array is closed, so a large tail is not scanned', async () => {
    const file = tmpFile('{"locations": [{"a":1}], "tail": "' + 'x'.repeat(5 << 20) + '"}');
    expect(await collect(file, 'locations', 1 << 16)).toEqual([{ a: 1 }]);
  });

  it('skips an element longer than maxElementLength without holding it, at any chunk size', async () => {
    const long = 'y'.repeat(200);
    const text = `{"list": [{"a":1}, {"big": "${long}"}, "${long}", {"b": [2, {"c": 3}]}, 4]}`;
    for (const highWaterMark of [3, 7, 64, 1 << 16]) {
      const oversized: number[] = [];
      const out: unknown[] = [];
      for await (const item of streamJsonArrayItems(tmpFile(text), 'list', {
        highWaterMark,
        maxElementLength: 50,
        onOversized: (length) => oversized.push(length),
      })) {
        out.push(item);
      }

      expect(out).toEqual([{ a: 1 }, { b: [2, { c: 3 }] }, 4]);
      expect(oversized).toEqual([`{"big": "${long}"}`.length, `"${long}"`.length]);
    }
  });

  it('yields the whole value under a key with wholeValue, after big arrays, at any chunk size', async () => {
    const profile = { frequentPlaces: [{ placeId: 'p1', label: 'HOME' }], persona: { note: '} ] {' } };
    const text = JSON.stringify({ segments: [{ a: 1 }, { b: [2] }], profile, tail: [{ c: 3 }] });
    for (const highWaterMark of [1, 5, 64, 1 << 16]) {
      const out: unknown[] = [];
      for await (const item of streamJsonArrayItems(tmpFile(text), 'profile', {
        highWaterMark,
        wholeValue: true,
      })) {
        out.push(item);
      }

      expect(out).toEqual([profile]);
    }
  });

  it('with wholeValue, yields nothing for a missing or scalar value and skips one past maxElementLength', async () => {
    const read = async (text: string, maxElementLength?: number) => {
      const out: unknown[] = [];
      const oversized: number[] = [];
      for await (const item of streamJsonArrayItems(tmpFile(text), 'profile', {
        wholeValue: true,
        maxElementLength,
        onOversized: (length) => oversized.push(length),
      })) {
        out.push(item);
      }

      return { out, oversized };
    };

    expect((await read('{"segments": [1, 2]}')).out).toEqual([]);
    expect((await read('{"profile": null, "segments": [1]}')).out).toEqual([]);
    const big = await read(`{"profile": {"x": "${'z'.repeat(100)}"}}`, 20);
    expect(big.out).toEqual([]);
    expect(big.oversized).toHaveLength(1);
    await expect(read('{"segments": [1], "profile": {"x": [1, ')).rejects.toThrow(
      /the value "profile" was not closed/,
    );
  });

  it('parses everything when maxElementLength is unset', async () => {
    const long = 'y'.repeat(5000);
    expect(await collect(tmpFile(`[{"big": "${long}"}]`), null, 16)).toEqual([{ big: long }]);
  });
});
