import { Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import { OnEvent } from '@ci/domains/events';
// The events leaf, NOT the memory barrel, as `StageArrivalListener` does it.
import {
  ESTIMATE_LOCATION_REOPEN_QUEUE,
  EstimateLocationReopenRequestEvent,
  type EstimateLocationReopenRequestPayload,
} from '@ci/domains/memory/events';

import { LocationDonorArrivalService } from '../services/LocationDonorArrivalService';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Consumes {@link EstimateLocationReopenRequestEvent}: the importer's "these
 * locations just landed" becomes {@link LocationDonorArrivalService.reopenNear}
 * for the owner and the span the push wrote. The importer must not import the
 * pipeline's module, so it asks over the bus, as it does for the search-index,
 * graph-edge and unfurl kicks next door.
 *
 * A request that names no owner, or a span that is not two instants in order,
 * is refused rather than widened: guessing an owner would re-open one user's
 * rows on another's news. Guessing a span would turn a malformed payload
 * into a pass over the whole history.
 *
 * A failure is thrown, so pg-boss retries the job. The work is idempotent:
 * rows a first attempt re-opened are stale already and the retry passes over
 * them.
 */
@Injectable()
export class LocationDonorArrivalListener {
  constructor(
    private readonly arrivals: LocationDonorArrivalService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(LocationDonorArrivalListener.name);
  }

  @OnEvent(EstimateLocationReopenRequestEvent, { queue: ESTIMATE_LOCATION_REOPEN_QUEUE })
  async handleRequest(payload: EstimateLocationReopenRequestPayload): Promise<void> {
    const { userId, from, to, requestedBy } = payload;

    if (userId == null || !UUID.test(userId)) {
      this.logger.warn('Location estimate re-open request carries no valid userId; ignoring', {
        requestedBy,
      });

      return;
    }

    const fromMs = from == null ? Number.NaN : Date.parse(from);
    const toMs = to == null ? Number.NaN : Date.parse(to);

    if (Number.isNaN(fromMs) || Number.isNaN(toMs) || fromMs > toMs) {
      this.logger.warn('Location estimate re-open request has no usable span; ignoring', {
        requestedBy,
        from,
        to,
      });

      return;
    }

    const result = await this.arrivals.reopenNear(userId, from as string, to as string);

    this.logger.log('Location estimate re-open request handled', {
      requestedBy,
      userId,
      from,
      to,
      ...result,
    });
  }
}
