// Run with Node inside Memory's API container so this sees the API's network.
// Never log the endpoint, model names or backend error bodies.
import { pathToFileURL } from 'node:url';

export async function countLocalModels(host, request = fetch) {
  if (!host) {
    throw new Error('Set OLLAMA_HOST on the API service.');
  }

  const url = new URL(host);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected an HTTP(S) Ollama base URL without credentials, query or fragment.');
  }

  url.pathname = url.pathname.replace(/\/+$/, '') + '/api/tags';
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    throw new Error('Model discovery returned HTTP ' + response.status);
  }

  const payload = await response.json();
  const models = Array.isArray(payload?.models)
    ? payload.models.filter((item) => typeof item?.name === 'string' && item.name.trim())
    : [];
  if (!models.length) {
    throw new Error('No installed models found. Check the local model inventory.');
  }

  return models.length;
}

if (process.argv[1] === '-' || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    const count = await countLocalModels(process.env.OLLAMA_HOST);
    console.log('Ollama discovery reached', count, 'models from the Memory API.');
  } catch (error) {
    console.error(
      error instanceof TypeError || error.name === 'TimeoutError'
        ? 'Cannot reach Ollama. Check the API network, host address and listener.'
        : error instanceof SyntaxError
          ? 'Expected a JSON model list.'
          : error.message,
    );
    process.exitCode = 1;
  }
}
