/**
 * portal-post.mjs sends CI-Portal's admin key for publish.sh. The key lives for years, so it may
 * only travel over a quantum-safe key exchange.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';

const HELPER = path.join(__dirname, 'portal-post.mjs');
const ROOT = path.join(__dirname, '..', '..');

// The helper is plain Node, so it must not inherit this suite's Yarn PnP and tsx loaders.
const env = { ...process.env, NODE_OPTIONS: '', PORTAL_ADMIN_KEY: 'secret' };

function post(args: string[], input = '') {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [HELPER, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test('portal-post prints the body and then the status, as publish.sh reads them', async (t) => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push(
        `${req.method} ${req.url} ${req.headers['x-admin-key']} ${req.headers['content-type']} ${body}`,
      );
      res.writeHead(req.url === '/refused' ? 422 : 200).end('{"status":"published"}');
    });
  });
  // Not 'localhost': in a container without IPv6 this would listen on ::1, and the helper would
  // only try 127.0.0.1.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const ok = await post([`${base}/ok`, 'application/json', '-'], '{"a":1}');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '{"status":"published"}\n200\n');

  const refused = await post([`${base}/refused`, 'application/json', '-'], '{}');
  assert.equal(refused.stdout.trim().split('\n').at(-1), '422');

  assert.deepEqual(requests, [
    'POST /ok secret application/json {"a":1}',
    'POST /refused secret application/json {}',
  ]);
});

test('portal-post never sends the key to a remote Portal without TLS', async () => {
  const res = await post(['http://portal.invalid/api', 'application/json', '-']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /without TLS/);
});

test('portal-post asks a remote Portal for the hybrid key exchange only', () => {
  const source = fs.readFileSync(HELPER, 'utf8');
  assert.match(source, /local \? \{\} : \{ ecdhCurve: 'X25519MLKEM768', minVersion: 'TLSv1\.3' \}/);
});

test('publish.sh sends the admin key only through portal-post, on a Node that can', () => {
  const script = fs.readFileSync(path.join(__dirname, 'publish.sh'), 'utf8');
  assert.doesNotMatch(script, /x-admin-key/i);

  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/publish.yml'), 'utf8');
  const job = workflow.slice(workflow.indexOf('\n  merge-and-register:'));
  const setup = job.indexOf("node-version-file: '.nvmrc'");
  assert.ok(setup > 0 && setup < job.indexOf('run: scripts/publish/publish.sh'));
  assert.ok(Number.parseInt(fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8'), 10) >= 24);
});
