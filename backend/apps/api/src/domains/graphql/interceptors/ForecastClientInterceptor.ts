import {
  type CallHandler,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { mergeMap, type Observable } from 'rxjs';

import { ContextService } from '@ci/common/context';
import { FULL_CAPABILITY } from '@ci/common/decorators';
import { ForecastAccessService } from '@ci/common/feature';
import { type ApiKeyScopedRequest } from '@ci/common/guards';
import { requestFromContext } from '@ci/common/guards/guardRequest';

// Match the signed-in device rule used for Portal registration. Only a
// server-verified, full-authority sign-in credential stands for the person.
// Key names, raw request headers and an empty scope list alone cannot do so.
export function isDelegatedForecastClient(req: ApiKeyScopedRequest): boolean {
  if (req.apiKeyScopes === undefined && req.apiKeyId === undefined) {
    return false;
  }

  return !(
    req.apiKeyManagedBy === 'sign_in' &&
    req.apiKeyScopes?.length === 0 &&
    req.apiKeyCapability === FULL_CAPABILITY
  );
}

// Nest runs this after JwtOrApiKeyAuthGuard. That guard enforces route scope
// and capability. A legacy key with empty scopes can pass it on a query.
@Injectable()
export class ForecastClientInterceptor implements NestInterceptor {
  constructor(private readonly access: ForecastAccessService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const request = requestFromContext(context, ForecastClientInterceptor.name);
    if (!isDelegatedForecastClient(request)) {
      return next.handle();
    }

    const owner = ContextService.getUserId();
    if (!owner || !(await this.access.allows(owner, 'assistant'))) {
      throw new ForbiddenException('API use of forecasts is disabled.');
    }

    return next.handle().pipe(
      mergeMap(async (value: unknown) => {
        // Off/unavailable responses and mutation status strings supply no forecast.
        if (value == null || typeof value === 'string' || (Array.isArray(value) && !value.length)) {
          return value;
        }

        if (!(await this.access.markShared(owner, 'API client'))) {
          throw new ForbiddenException('Forecast preferences changed.');
        }

        return value;
      }),
    );
  }
}
