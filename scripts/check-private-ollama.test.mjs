import assert from 'node:assert/strict';
import test from 'node:test';
import { countLocalModels } from './check-private-ollama.mjs';

test('checks discovery from the API network without following a redirect or loading a model', async () => {
  const count = await countLocalModels('http://ollama:11434/local/', async (url, options) => {
    assert.equal(url.href, 'http://ollama:11434/local/api/tags');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);

    return Response.json({ models: [{ name: 'test' }, {}, null] });
  });
  assert.equal(count, 1);
});

test('does not mistake an error, an empty list or a malformed reply for working discovery', async () => {
  const host = 'http://ollama:11434';
  await assert.rejects(
    countLocalModels(host, async () => new Response(null, { status: 503 })),
    /HTTP 503/,
  );
  for (const payload of [null, {}, { models: [] }, { models: [{ name: ' ' }] }]) {
    await assert.rejects(
      countLocalModels(host, async () => Response.json(payload)),
      /No installed/,
    );
  }

  for (const invalid of ['', 'file:///tmp', 'https://name:password@example.org', host + '?key=value']) {
    await assert.rejects(countLocalModels(invalid, assert.fail), /OLLAMA_HOST|base URL/);
  }
});
