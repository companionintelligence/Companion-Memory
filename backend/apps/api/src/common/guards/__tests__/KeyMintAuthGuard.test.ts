import { type ExecutionContext, ForbiddenException } from '@nestjs/common';

import { JwtOrPortalAuthGuard } from '../JwtOrPortalAuthGuard';
import { KeyMintAuthGuard } from '../KeyMintAuthGuard';
import type { PortalPrincipal, PortalTokenVerifier } from '../PortalTokenVerifier';

function httpContext(req: Record<string, unknown>): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req }),
    getClass: () => class {},
    getHandler: () => () => undefined,
  } as unknown as ExecutionContext;
}

const CAPTURE: PortalPrincipal = {
  user: { id: 'owner' },
  limits: { scopes: ['capture'], capability: 'write' },
  credentialRoutes: false,
  admin: false,
};

function verifier(principal: PortalPrincipal): PortalTokenVerifier {
  return {
    enabled: true,
    verifyAndProvision: jest.fn().mockResolvedValue(principal),
    verifyClaims: jest.fn().mockResolvedValue(null),
  };
}

const bearer = () => ({ headers: { authorization: 'Bearer token' } }) as Record<string, unknown>;

describe('KeyMintAuthGuard', () => {
  it('admits a capture token addressed here, and marks the request capture keys only', async () => {
    const req = bearer();
    const guard = new KeyMintAuthGuard(verifier({ ...CAPTURE, mintsCaptureKeys: true }));

    await expect(guard.canActivate(httpContext(req))).resolves.toBe(true);
    expect(req.portalPrincipal).toEqual({ admin: false, captureKeysOnly: true });
  });

  it('is the only credential guard that takes it', async () => {
    const guard = new JwtOrPortalAuthGuard(verifier({ ...CAPTURE, mintsCaptureKeys: true }));

    await expect(guard.canActivate(httpContext(bearer()))).rejects.toThrow(ForbiddenException);
  });

  it('refuses a capture token not addressed here', async () => {
    const req = bearer();
    const guard = new KeyMintAuthGuard(verifier(CAPTURE));

    await expect(guard.canActivate(httpContext(req))).rejects.toThrow(ForbiddenException);
    expect(req.user).toBeUndefined();
  });

  it('refuses a principal with limits that is not a capture-key one, such as a service token', async () => {
    const guard = new KeyMintAuthGuard(
      verifier({ ...CAPTURE, limits: { scopes: ['memory'], capability: 'write' } }),
    );

    await expect(guard.canActivate(httpContext(bearer()))).rejects.toThrow(ForbiddenException);
  });

  it('admits a full principal without the capture marker, as the base guard does', async () => {
    const req = bearer();
    const guard = new KeyMintAuthGuard(
      verifier({ user: { id: 'owner' }, limits: null, credentialRoutes: true, admin: true }),
    );

    await expect(guard.canActivate(httpContext(req))).resolves.toBe(true);
    expect(req.portalPrincipal).toEqual({ admin: true });
  });
});
