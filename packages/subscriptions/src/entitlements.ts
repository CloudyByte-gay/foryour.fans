import type { PrismaClient } from "@foryour-fans/database";

export interface CanAccessParams {
  subscriberDid: string;
  creatorDid: string;
  /** A SubscriptionTier id. Omit for "any active subscription to this creator suffices" (matches Phase 7's SUBSCRIBERS visibility). */
  requiredTierId?: string;
}

/**
 * Why an entitlement check denied. One vocabulary for every path that gates
 * creator content — API routes (`canAccess`), key grants
 * (`KeyGrantService`) and the Spaces `checkAccess` endpoint
 * (`evaluateSpaceAccess`) — so they cannot drift apart.
 */
export type EntitlementDenialReason =
  | "creator-inactive"
  | "unknown-subscriber"
  | "blocked-by-creator"
  | "no-subscription"
  | "subscription-not-active"
  | "subscription-past-due"
  | "subscription-canceled"
  | "subscription-expired"
  | "subscription-lapsed"
  | "unknown-tier"
  | "tier-too-low";

export type EntitlementDecision =
  | { allowed: true; via: "creator" | "subscription"; subscriptionId: string | null }
  | { allowed: false; reason: EntitlementDenialReason };

const STATUS_DENIAL: Record<Exclude<string, "ACTIVE">, EntitlementDenialReason> = {
  PENDING: "subscription-not-active",
  PAST_DUE: "subscription-past-due",
  CANCELED: "subscription-canceled",
  EXPIRED: "subscription-expired",
};

/**
 * The single source of truth for "can this DID see this creator's gated
 * content", with the reason when it can't. `canAccess` is the boolean view.
 *
 * Decisions worth knowing about:
 * - A creator always has access to their own content (checked first, no
 *   DB query needed), whatever the platform status of their account: they
 *   own the content, and under Spaces they own the repo it lives in.
 * - Otherwise the creator must be ACTIVE. A SUSPENDED creator's content is
 *   not served to anyone else.
 * - A fan the creator has blocked (CreatorBlock) is denied even with a paid
 *   subscription. Blocking does not cancel billing; that is a separate,
 *   explicit action.
 * - Only `ACTIVE` subscriptions grant access. `PAST_DUE` does not: a failed
 *   payment pauses access immediately rather than granting a grace period.
 * - An `ACTIVE` subscription whose `currentPeriodEnd` has passed is lapsed
 *   and denies. This covers a missed or delayed renewal/cancellation
 *   webhook: the row's status alone can't be trusted past the period it was
 *   paid for. A null `currentPeriodEnd` is not lapsed (no period recorded).
 * - The subscription's own tier must belong to this creator (defensive: a
 *   row pointing at another creator's tier denies).
 * - `requiredTierId` must belong to this creator. A tier from another
 *   creator, or one that no longer exists, denies (fail closed) rather than
 *   being compared by `sortOrder` across unrelated tier ladders.
 * - A deactivated tier (`isActive: false`) still counts, both as the
 *   subscriber's tier and as a required tier. Deactivation stops new
 *   subscriptions; it does not revoke what existing subscribers paid for
 *   (the grandfathering rule in docs/architecture.md).
 * - `requiredTierId`, when given, is checked via `SubscriptionTier.sortOrder`
 *   hierarchy: a subscriber's tier grants access to content gated at that
 *   tier's `sortOrder` *or lower*. This assumes creators set sortOrder
 *   ascending from lowest to highest tier.
 * - `User.status = RESTRICTED` does not affect reading (see UserStatus in
 *   schema.prisma). There is no viewer age gate in this codebase; adult
 *   content is gated on the creator side (verification) only.
 *
 * Where a subscriber has several subscription rows for one creator, the
 * newest one decides, so the denial reason reflects the current state.
 */
export async function evaluateEntitlement(prisma: PrismaClient, params: CanAccessParams): Promise<EntitlementDecision> {
  if (params.subscriberDid === params.creatorDid) {
    return { allowed: true, via: "creator", subscriptionId: null };
  }

  const creator = await prisma.creator.findUnique({ where: { did: params.creatorDid } });
  if (!creator || creator.status !== "ACTIVE") {
    return { allowed: false, reason: "creator-inactive" };
  }

  const subscriber = await prisma.user.findUnique({ where: { did: params.subscriberDid } });
  if (!subscriber) {
    return { allowed: false, reason: "unknown-subscriber" };
  }

  const block = await prisma.creatorBlock.findUnique({
    where: { creatorId_blockedUserId: { creatorId: creator.id, blockedUserId: subscriber.id } },
    select: { id: true },
  });
  if (block) {
    return { allowed: false, reason: "blocked-by-creator" };
  }

  // An ACTIVE row wins over older non-active ones (e.g. a re-subscribe after
  // a cancel); otherwise the newest row gives the most honest reason.
  const subscription =
    (await prisma.subscription.findFirst({
      where: { subscriberUserId: subscriber.id, creatorId: creator.id, status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      include: { tier: true },
    })) ??
    (await prisma.subscription.findFirst({
      where: { subscriberUserId: subscriber.id, creatorId: creator.id },
      orderBy: { createdAt: "desc" },
      include: { tier: true },
    }));
  if (!subscription) {
    return { allowed: false, reason: "no-subscription" };
  }
  if (subscription.status !== "ACTIVE") {
    return { allowed: false, reason: STATUS_DENIAL[subscription.status] ?? "subscription-not-active" };
  }
  if (subscription.currentPeriodEnd && subscription.currentPeriodEnd.getTime() <= Date.now()) {
    return { allowed: false, reason: "subscription-lapsed" };
  }
  if (subscription.tier.creatorId !== creator.id) {
    return { allowed: false, reason: "unknown-tier" };
  }

  const granted = { allowed: true as const, via: "subscription" as const, subscriptionId: subscription.id };
  if (!params.requiredTierId || subscription.tierId === params.requiredTierId) {
    return granted;
  }

  const requiredTier = await prisma.subscriptionTier.findUnique({ where: { id: params.requiredTierId } });
  if (!requiredTier || requiredTier.creatorId !== creator.id) {
    return { allowed: false, reason: "unknown-tier" };
  }

  return subscription.tier.sortOrder >= requiredTier.sortOrder ? granted : { allowed: false, reason: "tier-too-low" };
}

/**
 * Boolean view of `evaluateEntitlement` — every private-content route goes
 * through this (see apps/api's `checkPostAccess`).
 */
export async function canAccess(prisma: PrismaClient, params: CanAccessParams): Promise<boolean> {
  return (await evaluateEntitlement(prisma, params)).allowed;
}
