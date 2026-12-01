import { canAccess, fakeWebhookDelivery } from "@foryour-fans/subscriptions";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupUser, createTierFor, loginAndBecomeCreator, loginNewUser, prisma, redis, uniqueHandle } from "./helpers.js";

afterAll(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});

async function activateSubscription(subscriberApp: import("fastify").FastifyInstance, subscriptionId: string) {
  const row = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
  const { rawBody } = fakeWebhookDelivery("subscription.activated", row.providerSubscriptionId!);
  await subscriberApp.inject({
    method: "POST",
    url: "/webhooks/fake",
    headers: { "content-type": "application/json" },
    payload: rawBody,
  });
}

describe("canAccess", () => {
  it("a creator always has access to their own content, without a subscription", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("alice3"));
    const result = await canAccess(prisma, { subscriberDid: creator.did, creatorDid: creator.did });
    expect(result).toBe(true);
    await creator.app.close();
    await cleanupUser(creator.did);
  });

  it("a DID with no subscription has no access", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("bob3"));
    const result = await canAccess(prisma, { subscriberDid: "did:plc:nobodyhome", creatorDid: creator.did });
    expect(result).toBe(false);
    await creator.app.close();
    await cleanupUser(creator.did);
  });

  it("a PENDING (unconfirmed) subscription grants no access", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("carol3"));
    const tierId = await createTierFor(creator);
    const subscriber = await loginNewUser(uniqueHandle("dave3"));
    await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId },
    });

    const result = await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did });
    expect(result).toBe(false);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("an ACTIVE subscription grants access with no requiredTierId", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("erin3"));
    const tierId = await createTierFor(creator);
    const subscriber = await loginNewUser(uniqueHandle("frank3"));
    const subscribeResponse = await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId },
    });
    await activateSubscription(subscriber.app, subscribeResponse.json().id);

    const result = await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did });
    expect(result).toBe(true);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("a PAST_DUE subscription grants no access", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("gwen3"));
    const tierId = await createTierFor(creator);
    const subscriber = await loginNewUser(uniqueHandle("henry3"));
    const subscribeResponse = await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId },
    });
    const row = await prisma.subscription.findUniqueOrThrow({ where: { id: subscribeResponse.json().id } });
    const { rawBody } = fakeWebhookDelivery("subscription.past_due", row.providerSubscriptionId!);
    await subscriber.app.inject({
      method: "POST",
      url: "/webhooks/fake",
      headers: { "content-type": "application/json" },
      payload: rawBody,
    });

    const result = await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did });
    expect(result).toBe(false);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("a higher-sortOrder tier grants access to a lower-sortOrder requirement, not vice versa", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("iris3"));
    const bronzeId = await createTierFor(creator, { name: "Bronze", priceCents: 300 });
    const goldId = await createTierFor(creator, { name: "Gold", priceCents: 1000 });
    // sortOrder defaults to 0 for both unless specified — set explicitly via PATCH so the hierarchy is unambiguous.
    await creator.app.inject({
      method: "PATCH",
      url: `/creators/me/tiers/${bronzeId}`,
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { sortOrder: 1 },
    });
    await creator.app.inject({
      method: "PATCH",
      url: `/creators/me/tiers/${goldId}`,
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { sortOrder: 2 },
    });

    const subscriber = await loginNewUser(uniqueHandle("jack3"));
    const subscribeResponse = await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId: goldId },
    });
    await activateSubscription(subscriber.app, subscribeResponse.json().id);

    const accessToBronzeGate = await canAccess(prisma, {
      subscriberDid: subscriber.did,
      creatorDid: creator.did,
      requiredTierId: bronzeId,
    });
    expect(accessToBronzeGate).toBe(true); // Gold subscriber can see Bronze-gated content

    const accessToGoldGate = await canAccess(prisma, {
      subscriberDid: subscriber.did,
      creatorDid: creator.did,
      requiredTierId: goldId,
    });
    expect(accessToGoldGate).toBe(true); // exact match

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("a lower-sortOrder tier does NOT grant access to a higher-sortOrder requirement", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("kate3"));
    const bronzeId = await createTierFor(creator, { name: "Bronze", priceCents: 300 });
    const goldId = await createTierFor(creator, { name: "Gold", priceCents: 1000 });
    await creator.app.inject({
      method: "PATCH",
      url: `/creators/me/tiers/${bronzeId}`,
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { sortOrder: 1 },
    });
    await creator.app.inject({
      method: "PATCH",
      url: `/creators/me/tiers/${goldId}`,
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { sortOrder: 2 },
    });

    const subscriber = await loginNewUser(uniqueHandle("liam3"));
    const subscribeResponse = await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId: bronzeId },
    });
    await activateSubscription(subscriber.app, subscribeResponse.json().id);

    const accessToGoldGate = await canAccess(prisma, {
      subscriberDid: subscriber.did,
      creatorDid: creator.did,
      requiredTierId: goldId,
    });
    expect(accessToGoldGate).toBe(false);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("a suspended creator's content is inaccessible even to an active subscriber", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("mona3"));
    const tierId = await createTierFor(creator);
    const subscriber = await loginNewUser(uniqueHandle("noah3"));
    const subscribeResponse = await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId },
    });
    await activateSubscription(subscriber.app, subscribeResponse.json().id);
    await prisma.creator.update({ where: { did: creator.did }, data: { status: "SUSPENDED" } });

    const result = await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did });
    expect(result).toBe(false);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });
});

describe("canAccess — period end and tier ownership", () => {
  async function activeSubscriber(creatorPrefix: string, subscriberPrefix: string) {
    const creator = await loginAndBecomeCreator(uniqueHandle(creatorPrefix));
    const tierId = await createTierFor(creator);
    const subscriber = await loginNewUser(uniqueHandle(subscriberPrefix));
    const subscribeResponse = await subscriber.app.inject({
      method: "POST",
      url: `/creators/${creator.handle}/subscribe`,
      cookies: { ff_session: subscriber.sessionId },
      headers: { "x-csrf-token": subscriber.csrfToken },
      payload: { tierId },
    });
    const subscriptionId: string = subscribeResponse.json().id;
    await activateSubscription(subscriber.app, subscriptionId);
    return { creator, subscriber, tierId, subscriptionId };
  }

  it("an ACTIVE subscription past its currentPeriodEnd is lapsed and grants no access", async () => {
    const { creator, subscriber, subscriptionId } = await activeSubscriber("ivy-period", "jack-period");
    await prisma.subscription.update({
      where: { id: subscriptionId },
      data: { currentPeriodEnd: new Date(Date.now() - 60_000) },
    });

    const row = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
    expect(row.status).toBe("ACTIVE");
    expect(await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did })).toBe(false);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("a renewal webhook advances the period and restores access to a lapsed subscription", async () => {
    const { creator, subscriber, subscriptionId } = await activeSubscriber("kate-period", "liam-period");
    await prisma.subscription.update({
      where: { id: subscriptionId },
      data: { currentPeriodEnd: new Date(Date.now() - 60_000) },
    });
    const row = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
    const { rawBody } = fakeWebhookDelivery("subscription.renewed", row.providerSubscriptionId!);
    await subscriber.app.inject({
      method: "POST",
      url: "/webhooks/fake",
      headers: { "content-type": "application/json" },
      payload: rawBody,
    });

    const renewed = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
    expect(renewed.currentPeriodEnd!.getTime()).toBeGreaterThan(Date.now());
    expect(await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did })).toBe(true);

    await creator.app.close();
    await subscriber.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
  });

  it("a requiredTierId belonging to a different creator denies, even if its sortOrder is lower", async () => {
    const { creator, subscriber } = await activeSubscriber("mona-period", "nate-period");
    const otherCreator = await loginAndBecomeCreator(uniqueHandle("owen-period"));
    const otherTierId = await createTierFor(otherCreator);
    await prisma.subscriptionTier.update({ where: { id: otherTierId }, data: { sortOrder: -100 } });

    expect(
      await canAccess(prisma, { subscriberDid: subscriber.did, creatorDid: creator.did, requiredTierId: otherTierId }),
    ).toBe(false);

    await creator.app.close();
    await subscriber.app.close();
    await otherCreator.app.close();
    await cleanupUser(creator.did);
    await cleanupUser(subscriber.did);
    await cleanupUser(otherCreator.did);
  });
});
