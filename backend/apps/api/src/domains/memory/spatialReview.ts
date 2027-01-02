import { createHash, randomBytes } from 'node:crypto';

import { HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { z } from 'zod/v3';

import type { UserServiceContext } from '@ci/common/context';

import type { SpatialVisitService } from './services/SpatialVisitService';
import type { DesignRequest } from './spatialDesign';
import type { DialogueRequest } from './spatialDialogue';
import type { RoomRequest } from './spatialRoom';
import { spatialId, spatialReviewGrant, spatialRevision, type SpatialVisit } from './spatialVisit';

const viewer = z.enum(['oscar', 'compass', 'atlas']);
export const reviewSelection = z
  .object({
    viewer,
    before: spatialId,
    after: spatialId,
    beforeRevision: spatialRevision,
    afterRevision: spatialRevision,
    dialogue: z.literal(true).optional(),
    room: z.literal(true).optional(),
    design: z.literal(true).optional(),
    preview: z.enum(['a', 'b']).optional(),
  })
  .strict()
  .refine(
    (input) =>
      (!input.preview || input.viewer === 'compass') &&
      (!input.dialogue || input.viewer === 'oscar') &&
      (!(input.room || input.design) || input.dialogue === true),
  );
export const reviewHandle = z.object({ viewer, grant: spatialReviewGrant }).strict();
type Selection = z.infer<typeof reviewSelection>;
type Handle = z.infer<typeof reviewHandle>;

// Keep an explicit allowlist so a future visit field cannot expand the disclosure.
function project(visit: SpatialVisit): SpatialVisit {
  const { visitId, revision, placeId, placeName, roomId, roomName, observedAt, aligned, frameId } = visit;

  return {
    visitId,
    revision,
    placeId,
    placeName,
    roomId,
    roomName,
    observedAt,
    aligned,
    frameId,
    objects: visit.objects
      .filter((item) => item.confirmed)
      .map(({ objectId, label, positionM, accuracyM }) => ({
        objectId,
        label,
        confirmed: true,
        positionM,
        accuracyM,
        earth: null,
        evidenceId: null,
      })),
  };
}

const lifetime = 10 * 60 * 1000;
function fingerprintOf(before: SpatialVisit, after: SpatialVisit) {
  return createHash('sha256')
    .update(JSON.stringify([before, after]))
    .digest('hex');
}

type Review = {
  owner: string;
  selection: Selection;
  fingerprint: string;
  scopes?: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
};

/**
 * An owner keeps the handle in Memory. It is never authentication, never
 * sent to a viewer and cannot retrieve the pair again. A restart or a check
 * on another replica ends the review instead of falling back to history.
 */
export class SpatialReviews {
  private readonly active = new Map<string, Review>();

  constructor(
    private readonly visits: Pick<SpatialVisitService, 'compare' | 'designScopes'> &
      Partial<Pick<SpatialVisitService, 'previewDesign'>>,
  ) {}

  private async snapshot(context: UserServiceContext, selection: Selection) {
    // One owner-filtered database snapshot. compare validates both rows, their
    // room and their ordering, and rejects a missing or withdrawn snapshot.
    const { before, after } = await this.visits.compare(context, selection.before, selection.after);
    if (
      before.visitId !== selection.before ||
      after.visitId !== selection.after ||
      before.revision !== selection.beforeRevision ||
      after.revision !== selection.afterRevision
    ) {
      throw new NotFoundException();
    }

    // Bind the original stored rows, including both frames, without retaining
    // a copy of any names, coordinates or other observations in the registry.
    const proposal = selection.preview
      ? await this.visits.previewDesign?.(context, before, after, selection.preview)
      : undefined;
    if (selection.preview && !proposal) {
      throw new NotFoundException();
    }

    // A new plan can reuse a version number. Include its private scope in
    // the digest while returning only the public projection to the viewer.
    const fingerprint = proposal
      ? createHash('sha256')
          .update(JSON.stringify([before, after, proposal]))
          .digest('hex')
      : fingerprintOf(before, after);

    const scopes = selection.design ? await this.visits.designScopes(context, selection) : undefined;

    return { before, after, fingerprint, scopes, preview: proposal?.preview };
  }

  async open(context: UserServiceContext, selection: Selection) {
    const { before, after, fingerprint, scopes, preview } = await this.snapshot(context, selection);
    const owner = context.userId;
    // Check capacity after the asynchronous read, just before reserving the slot.
    // One account cannot evict another owner's active review.
    if (this.active.size >= 4096 || [...this.active.values()].filter((r) => r.owner === owner).length >= 24) {
      throw new HttpException('Close an active review and try again.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const grant = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + lifetime;
    const timer = setTimeout(() => this.active.delete(grant), lifetime).unref();
    this.active.set(grant, { owner, selection: { ...selection }, fingerprint, scopes, expiresAt, timer });

    return {
      grant,
      expiresAt,
      ...(preview && { preview }),
      pair: { schema: 'companion.visits.v1', visits: [project(before), project(after)] },
    };
  }

  private lookup(context: UserServiceContext, { grant, viewer }: Handle) {
    const entry = this.active.get(grant);

    return entry?.owner === context.userId && entry.selection.viewer === viewer ? entry : undefined;
  }

  /** Only the Memory tab can use the handle. Existing viewer approvals
   * never confer permission to share a conversation. A design grant
   * cannot disclose a mesh or a room grant disclose a design. */
  dialogueAccess(
    context: UserServiceContext,
    input: DialogueRequest | RoomRequest | DesignRequest,
    operation?: 'room' | 'design',
  ) {
    const review = this.lookup(context, { grant: input.grant, viewer: 'oscar' });
    if (
      !review?.selection.dialogue ||
      ('record' in input && (!operation || !review.selection[operation])) ||
      review.selection.before !== input.before ||
      review.selection.after !== input.after ||
      review.selection.beforeRevision !== input.beforeRevision ||
      review.selection.afterRevision !== input.afterRevision ||
      Date.now() >= review.expiresAt
    ) {
      throw new NotFoundException();
    }

    // A close or expiry can race a database lock, a write or its commit.
    const authorize = (pair?: { before: SpatialVisit; after: SpatialVisit }) => {
      if (
        this.active.get(input.grant) !== review ||
        Date.now() >= review.expiresAt ||
        (pair && fingerprintOf(pair.before, pair.after) !== review.fingerprint)
      ) {
        throw new NotFoundException();
      }

      return review.scopes;
    };

    // Bind both permissions to this exact live handle. Two separate review
    // windows, one for rooms and one for designs, cannot combine authority.
    return Object.assign(authorize, {
      allowRegistration:
        operation === 'design' && review.selection.room === true && review.selection.design === true,
    });
  }

  async check(context: UserServiceContext, handle: Handle) {
    const entry = this.lookup(context, handle);
    if (!entry || Date.now() >= entry.expiresAt) {
      throw new NotFoundException();
    }

    try {
      const { fingerprint, scopes } = await this.snapshot(context, entry.selection);
      // Close or expiry may have won while the database read was in flight.
      if (
        this.active.get(handle.grant) !== entry ||
        Date.now() >= entry.expiresAt ||
        entry.fingerprint !== fingerprint ||
        entry.scopes !== scopes
      ) {
        throw new NotFoundException();
      }
    } catch (error) {
      this.close(context, handle);
      throw error;
    }

    return { valid: true };
  }

  close(context: UserServiceContext, handle: Handle) {
    const entry = this.lookup(context, handle);
    if (entry) {
      clearTimeout(entry.timer);
      this.active.delete(handle.grant);
    }

    return { closed: true };
  }
}
