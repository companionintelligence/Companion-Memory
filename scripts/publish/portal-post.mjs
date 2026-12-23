#!/usr/bin/env node
/*
 * POST to CI-Portal's store API with the admin key, for publish.sh:
 *
 *   PORTAL_ADMIN_KEY=… node portal-post.mjs <url> <content type> <file, or - for stdin> [--insecure]
 *
 * Prints the response body, then the HTTP status on a line of its own. Exits 1 without a response.
 *
 * Not curl: the key lives for years, and curl on Ubuntu 24.04 (OpenSSL 3.0) sends it over a
 * connection that a future quantum computer could decrypt from a recording. Naming the one hybrid
 * group makes this fail rather than fall back to that. It needs OpenSSL 3.5, so Node 24 or later.
 * A Portal on this machine (*.localhost) is exempt, and so works with any Node.
 */

import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const [address, contentType, source, flag] = process.argv.slice(2);
const key = process.env.PORTAL_ADMIN_KEY;

if (!address || !contentType || !source || !key || (flag && flag !== '--insecure')) {
  console.error(
    'usage: PORTAL_ADMIN_KEY=… node portal-post.mjs <url> <content type> <file | -> [--insecure]',
  );
  process.exit(2);
}

const url = new URL(address);
const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost');

if (!local && url.protocol !== 'https:') {
  console.error('Refusing to send the Portal admin key without TLS');
  process.exit(1);
}

const body = readFileSync(source === '-' ? 0 : source);
const send = url.protocol === 'https:' ? httpsRequest : httpRequest;

function fail(error) {
  console.error(
    `POST ${address} failed: ${error.message} (Node ${process.version}, OpenSSL ${process.versions.openssl})`,
  );
  process.exit(1);
}

try {
  const req = send(
    url,
    {
      method: 'POST',
      headers: { 'x-admin-key': key, 'content-type': contentType, 'content-length': body.length },
      ...(local ? {} : { ecdhCurve: 'X25519MLKEM768', minVersion: 'TLSv1.3' }),
      ...(local && flag === '--insecure' ? { rejectUnauthorized: false } : {}),
    },
    (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        process.stdout.write(Buffer.concat(chunks));
        process.stdout.write(`\n${res.statusCode}\n`);
      });
    },
  );
  req.on('error', fail);
  req.end(body);
} catch (error) {
  fail(error);
}
