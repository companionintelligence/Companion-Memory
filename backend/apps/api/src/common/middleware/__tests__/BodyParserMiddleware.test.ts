import { UnsupportedMediaTypeException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { json, urlencoded } from 'express';
import type { NextFunction, Request, Response } from 'express';

import { BODY_LIMIT_KEY } from '../../decorators';
import type { FeatureService } from '../../feature/services/FeatureService';
import { BodyParserMiddleware, isSignedPeerContentType, transportHasBody } from '../BodyParserMiddleware';

// Stub the express parsers: capture the options they're constructed with and
// hand back a pass-through handler so use() completes synchronously.
jest.mock('express', () => ({
  json: jest.fn(() => (_req: Request, _res: Response, next: NextFunction) => next()),
  urlencoded: jest.fn(() => (_req: Request, _res: Response, next: NextFunction) => next()),
}));

/** The switches the middleware reads, through a stand-in for FeatureService. */
const switches: Record<string, boolean> = {};
const features = {
  isFeatureEnabled: jest.fn(async (name: string) => switches[name] === true),
} as unknown as FeatureService;

// Every switch starts off, so no test reads one an earlier test turned on.
afterEach(() => {
  for (const name of Object.keys(switches)) {
    switches[name] = false;
  }
});

function requestFor(url: string, contentType: string): Request {
  return {
    originalUrl: url,
    url,
    path: url,
    baseUrl: '',
    headers: { 'content-type': contentType },
  } as unknown as Request;
}

function parsersSeen(): { jsonLimit?: string; urlencodedLimit?: string; parsersInvoked: boolean } {
  return {
    jsonLimit: (json as jest.Mock).mock.calls[0]?.[0]?.limit,
    urlencodedLimit: (urlencoded as jest.Mock).mock.calls[0]?.[0]?.limit,
    parsersInvoked: (json as jest.Mock).mock.calls.length > 0,
  };
}

function runMiddleware(
  url: string,
  contentType = 'application/json',
): { jsonLimit?: string; urlencodedLimit?: string; parsersInvoked: boolean } {
  jest.clearAllMocks();

  const middleware = new BodyParserMiddleware({ get: () => undefined } as unknown as Reflector, features);
  const next = jest.fn();

  middleware.use(requestFor(url, contentType), {} as Response, next);

  expect(next).toHaveBeenCalledTimes(1);

  return parsersSeen();
}

/** {@link runMiddleware} for /pws and /didcomm, where the parsing waits on the protocol's switch. */
async function runSwitchedMiddleware(
  url: string,
  contentType = 'application/json',
): Promise<{ jsonLimit?: string; urlencodedLimit?: string; parsersInvoked: boolean }> {
  jest.clearAllMocks();

  const middleware = new BodyParserMiddleware({ get: () => undefined } as unknown as Reflector, features);
  const next = jest.fn();

  await middleware.use(requestFor(url, contentType), {} as Response, next);

  expect(next).toHaveBeenCalledTimes(1);

  return parsersSeen();
}

describe('BodyParserMiddleware limits', () => {
  it('gives every /v1/* bulk-ingest route the 10mb limit', () => {
    for (const url of [
      '/v1/events',
      '/v1/communications',
      '/v1/contents',
      '/v1/things',
      '/v1/browser-activity',
      '/v1/positions',
      '/v1/ingest/finish',
    ]) {
      expect(runMiddleware(url)).toEqual({
        jsonLimit: '10mb',
        urlencodedLimit: '10mb',
        parsersInvoked: true,
      });
    }
  });

  it('allows larger Place snapshots only at publication', () => {
    for (const path of ['/spaces/publish', '/spaces/publish/', '/spaces/publish?test=1']) {
      expect(runMiddleware(path)).toMatchObject({ jsonLimit: '4mb', urlencodedLimit: '4mb' });
    }

    for (const path of ['/spaces/publish/extra', '/spaces/id/ask', '/spaces/id/share', '/spaces/mcp']) {
      expect(runMiddleware(path)).toMatchObject({ jsonLimit: '100kb', urlencodedLimit: '100kb' });
    }
  });

  it('keeps the 10mb limit on /graphql', () => {
    expect(runMiddleware('/graphql')).toEqual({
      jsonLimit: '10mb',
      urlencodedLimit: '10mb',
      parsersInvoked: true,
    });
  });

  it('leaves other routes on the 100kb default, and does not match /v1-lookalike prefixes', () => {
    expect(runMiddleware('/api/maintenance/orchestrate')).toEqual({
      jsonLimit: '100kb',
      urlencodedLimit: '100kb',
      parsersInvoked: true,
    });
    expect(runMiddleware('/v10/events')).toEqual({
      jsonLimit: '100kb',
      urlencodedLimit: '100kb',
      parsersInvoked: true,
    });
  });

  it('ignores query strings when matching the bulk-ingest prefix', () => {
    expect(runMiddleware('/v1/ingest/finish?stream=0')).toEqual({
      jsonLimit: '10mb',
      urlencodedLimit: '10mb',
      parsersInvoked: true,
    });
  });
});

/**
 * Every scenario above builds the middleware with `{ get: () => undefined }`,
 * so `limit` (from `reflector.get(BODY_LIMIT_KEY, handler)`) is ALWAYS
 * undefined and only the hardcoded GraphQL/bulk-ingest/default fallback
 * branch is ever reached. Real routing populates `req.route.stack[0].handle`
 * with the controller method, and the `@BodyLimit` decorator
 * (`AccountDataController`'s `500mb` export route is the production example)
 * relies on that handler being looked up in the reflector and its limit
 * taking PRIORITY over the path-based defaults — `bodyLimit = limit || (...)`
 * short-circuits on a truthy per-route limit before the isGraphql/isBulkIngest
 * branches are even consulted. None of that was exercised.
 */
function runMiddlewareWithRoute(
  url: string,
  routeLimit: string | undefined,
  contentType = 'application/json',
): {
  jsonLimit?: string;
  urlencodedLimit?: string;
  handler: () => undefined;
  reflectorGet: jest.Mock;
} {
  jest.clearAllMocks();

  const handler = () => undefined;
  const reflectorGet = jest.fn((key: string) => (key === BODY_LIMIT_KEY ? routeLimit : undefined));
  const middleware = new BodyParserMiddleware({ get: reflectorGet } as unknown as Reflector, features);
  const req = {
    originalUrl: url,
    url,
    path: url,
    baseUrl: '',
    headers: { 'content-type': contentType },
    route: { stack: [{ handle: handler }] },
  } as unknown as Request;
  const next = jest.fn();

  middleware.use(req, {} as Response, next);

  expect(next).toHaveBeenCalledTimes(1);

  return {
    jsonLimit: (json as jest.Mock).mock.calls[0]?.[0]?.limit,
    urlencodedLimit: (urlencoded as jest.Mock).mock.calls[0]?.[0]?.limit,
    handler,
    reflectorGet,
  };
}

describe('BodyParserMiddleware per-route @BodyLimit override', () => {
  it('takes priority over the /v1 bulk-ingest 10mb default', () => {
    // A route metadata limit of 500mb (AccountDataController's export route)
    // reached via /v1 must win over the path-based 10mb, not be shadowed by it.
    expect(runMiddlewareWithRoute('/v1/some-route', '500mb')).toEqual(
      expect.objectContaining({ jsonLimit: '500mb', urlencodedLimit: '500mb' }),
    );
  });

  it('takes priority over the /graphql 10mb default', () => {
    expect(runMiddlewareWithRoute('/graphql', '500mb')).toEqual(
      expect.objectContaining({ jsonLimit: '500mb', urlencodedLimit: '500mb' }),
    );
  });

  it('takes priority over the 100kb default on an otherwise-unmatched route', () => {
    expect(runMiddlewareWithRoute('/api/account/export', '500mb')).toEqual(
      expect.objectContaining({ jsonLimit: '500mb', urlencodedLimit: '500mb' }),
    );
  });

  it('looks the limit up via BODY_LIMIT_KEY against the resolved route handler', () => {
    const { handler, reflectorGet } = runMiddlewareWithRoute('/api/account/export', '500mb');
    expect(reflectorGet).toHaveBeenCalledWith(BODY_LIMIT_KEY, handler);
  });

  it('falls back to the path-based default when the route carries no @BodyLimit metadata', () => {
    // req.route IS present (so the handler lookup happens), but the reflector
    // has nothing registered for it — must still fall through cleanly.
    expect(runMiddlewareWithRoute('/v1/some-route', undefined)).toEqual(
      expect.objectContaining({ jsonLimit: '10mb', urlencodedLimit: '10mb' }),
    );
    expect(runMiddlewareWithRoute('/api/account/export', undefined)).toEqual(
      expect.objectContaining({ jsonLimit: '100kb', urlencodedLimit: '100kb' }),
    );
  });
});

describe('BodyParserMiddleware signed peer surface', () => {
  function run(url: string, headers: Record<string, string>) {
    jest.clearAllMocks();
    const middleware = new BodyParserMiddleware({ get: () => undefined } as unknown as Reflector, features);
    const req = { originalUrl: url, url, path: url, baseUrl: '', headers } as unknown as Request;
    const next = jest.fn();

    middleware.use(req, {} as Response, next);

    return { next, jsonOptions: (json as jest.Mock).mock.calls[0]?.[0] };
  }

  it('refuses a non-JSON body with 415 before any parser runs', () => {
    for (const url of ['/agent/v1/ask', '/Agent/V1/ask', '/agent/v1/trust-tasks']) {
      const bodies: Record<string, string>[] = [
        { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '12' },
        { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
        { 'content-length': '12' },
      ];

      for (const headers of bodies) {
        expect(() => run(url, headers)).toThrow(UnsupportedMediaTypeException);
        expect(json).not.toHaveBeenCalled();
        expect(urlencoded).not.toHaveBeenCalled();
      }
    }
  });

  it('captures the raw bytes of a JSON body', () => {
    const { next, jsonOptions } = run('/agent/v1/ask', {
      'content-type': 'application/json; charset=utf-8',
      'content-length': '12',
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(typeof jsonOptions?.verify).toBe('function');
  });

  /**
   * `json()` decodes with the DECLARED charset while the digest is over the
   * UTF-8 reading of the bytes, and Content-Type is not signed. Only UTF-8 (or
   * no charset, which `json()` reads as UTF-8) keeps the two readings the same.
   */
  it('refuses JSON in any charset but UTF-8, and any other parameter, with 415', () => {
    for (const type of [
      'application/json; charset=utf-7',
      'application/json; charset=UTF-16',
      'application/json; charset=utf-16le',
      'application/json; charset=iso-8859-1',
      'application/json; charset=utf8',
      'application/json; charset="utf-7"',
      'application/json; charset=utf-8; charset=utf-7',
      'application/json; charset=utf-8; foo=bar',
      'application/json; foo=bar',
      'application/json;',
      'application/json; charset=',
      'application/json; charset=utf-8x',
      'application/jsonx',
      'application/json-patch+json',
    ]) {
      expect(() => run('/agent/v1/ask', { 'content-type': type, 'content-length': '12' })).toThrow(
        UnsupportedMediaTypeException,
      );
      expect(json).not.toHaveBeenCalled();
    }
  });

  it('accepts plain application/json and application/json with charset=utf-8', () => {
    for (const type of [
      'application/json',
      'Application/JSON',
      'application/json; charset=utf-8',
      'application/json;charset=UTF-8',
      'application/json; Charset="utf-8"',
    ]) {
      const { next, jsonOptions } = run('/agent/v1/ask', { 'content-type': type, 'content-length': '12' });

      expect(next).toHaveBeenCalledTimes(1);
      expect(typeof jsonOptions?.verify).toBe('function');
    }
  });

  it('lets a bodyless request through whatever its content type', () => {
    const bodyless: Record<string, string>[] = [{}, { 'content-type': 'text/plain', 'content-length': '0' }];

    for (const headers of bodyless) {
      expect(run('/agent/v1/ask/abc12345', headers).next).toHaveBeenCalledTimes(1);
    }
  });

  it('leaves form bodies alone everywhere else', () => {
    const { next, jsonOptions } = run('/api/agent/v1/ask', {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': '12',
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(jsonOptions?.verify).toBeUndefined();
  });
});

describe('isSignedPeerContentType', () => {
  it('accepts only application/json, bare or with charset=utf-8', () => {
    expect(isSignedPeerContentType(undefined)).toBe(false);
    expect(isSignedPeerContentType('application/json')).toBe(true);
    expect(isSignedPeerContentType(' application/json ; charset = utf-8 ')).toBe(true);
    expect(isSignedPeerContentType('application/json; charset=utf-7')).toBe(false);
    expect(isSignedPeerContentType('application/json; charset=utf-16')).toBe(false);
  });
});

describe('transportHasBody', () => {
  it('reads the body from the transport headers, erring towards a body', () => {
    expect(transportHasBody({})).toBe(false);
    expect(transportHasBody({ 'content-length': '0' })).toBe(false);
    expect(transportHasBody({ 'content-length': '1' })).toBe(true);
    expect(transportHasBody({ 'transfer-encoding': 'chunked' })).toBe(true);
    expect(transportHasBody({ 'content-length': 'nonsense' })).toBe(true);
  });
});

describe('BodyParserMiddleware NDJSON streaming bypass', () => {
  it('leaves the raw stream untouched for application/x-ndjson on /v1/*', () => {
    for (const url of [
      '/v1/communications',
      '/v1/contents',
      '/v1/things',
      '/v1/browser-activity',
      '/v1/positions',
    ]) {
      const result = runMiddleware(url, 'application/x-ndjson');

      expect(result.parsersInvoked).toBe(false);
    }
  });

  it('leaves the raw stream untouched for account import/stream', () => {
    expect(runMiddleware('/api/account/import/stream', 'application/x-ndjson').parsersInvoked).toBe(false);
  });

  it('tolerates content-type parameters and casing on the bypass', () => {
    expect(runMiddleware('/v1/communications', 'Application/X-NDJSON; charset=utf-8').parsersInvoked).toBe(
      false,
    );
  });

  it('does NOT bypass NDJSON outside /v1 (parsers run and no-op on the unmatched type)', () => {
    expect(runMiddleware('/api/maintenance/orchestrate', 'application/x-ndjson').parsersInvoked).toBe(true);
  });

  it('still parses JSON envelopes on /v1/* at the 10mb limit', () => {
    expect(runMiddleware('/v1/communications', 'application/json')).toEqual({
      jsonLimit: '10mb',
      urlencodedLimit: '10mb',
      parsersInvoked: true,
    });
  });

  it('leaves raw streams untouched for Portable Web Spaces (/pws and /pws/*) while it is switched on', async () => {
    switches['pws.storage'] = true;

    for (const url of ['/pws', '/pws/service', '/pws/space/s-1/notes/n-1']) {
      for (const contentType of ['application/json', 'application/octet-stream']) {
        expect((await runSwitchedMiddleware(url, contentType)).parsersInvoked).toBe(false);
      }
    }
  });

  it('parses /pws like any other address while Portable Web Spaces is switched off', async () => {
    switches['pws.storage'] = false;

    for (const url of ['/pws', '/pws/space/s-1/notes/n-1']) {
      expect(await runSwitchedMiddleware(url)).toEqual(runMiddleware('/zzz/space'));
    }
  });

  it('configures DIDComm JSON media types on /didcomm routes only, while DIDComm is switched on', async () => {
    switches['didcomm.messaging'] = true;

    await runSwitchedMiddleware('/didcomm/message', 'application/didcomm-encrypted+json');
    expect((json as jest.Mock).mock.calls[0]?.[0]?.type).toEqual([
      'application/json',
      'application/didcomm-encrypted+json',
      'application/didcomm-signed+json',
      'application/didcomm-plain+json',
    ]);

    runMiddleware('/api/health', 'application/json');
    expect((json as jest.Mock).mock.calls[0]?.[0]?.type).toBe('application/json');
  });

  it('parses only application/json on /didcomm while DIDComm is switched off', async () => {
    switches['didcomm.messaging'] = false;

    await runSwitchedMiddleware('/didcomm/message', 'application/didcomm-encrypted+json');
    expect((json as jest.Mock).mock.calls[0]?.[0]?.type).toBe('application/json');
  });
});

/**
 * The peer surface's signatures cover a digest of the body as sent, so the raw
 * bytes must be kept for every spelling of the prefix express routes there: in
 * any case, and for an absolute-form request, which express routes by its
 * parsed path. A lookalike prefix keeps none.
 */
describe('BodyParserMiddleware signed peer prefix', () => {
  it.each(['/AGENT/V1/ask', '/agent/v1/trust-tasks'])('keeps the raw body for %s', (url) => {
    runMiddleware(url, 'application/json');

    expect(typeof (json as jest.Mock).mock.calls[0][0].verify).toBe('function');
  });

  it('keeps the raw body for an absolute-form request, matched by its parsed path', () => {
    jest.clearAllMocks();
    const middleware = new BodyParserMiddleware({ get: () => undefined } as unknown as Reflector, features);
    const req = {
      originalUrl: 'http://host/agent/v1/ask',
      url: 'http://host/agent/v1/ask',
      path: '/agent/v1/ask',
      baseUrl: '',
      headers: { 'content-type': 'application/json' },
    } as unknown as Request;
    const next = jest.fn();

    middleware.use(req, {} as Response, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(typeof (json as jest.Mock).mock.calls[0][0].verify).toBe('function');
  });

  it.each(['/agent/v10/ask', '/agentv1', '/v1/events'])('keeps no raw body for %s', (url) => {
    runMiddleware(url, 'application/json');

    expect((json as jest.Mock).mock.calls[0][0].verify).toBeUndefined();
  });
});
