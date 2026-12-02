import { afterAll, describe, expect, it } from "vitest";
import { cleanupUser, loginAndBecomeCreator, prisma, redis, uniqueHandle } from "./helpers.js";

afterAll(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});

describe("Spaces migration fence (step 04c)", () => {
  it("answers 503 with Retry-After when a creator's content is fenced, and works again after", async () => {
    const creator = await loginAndBecomeCreator(uniqueHandle("fenced"));
    const row = await prisma.creator.findUniqueOrThrow({ where: { did: creator.did } });
    await prisma.spacesCreatorMigration.create({ data: { creatorId: row.id, state: "CUTTING_OVER" } });
    const post = () =>
      creator.app.inject({
        method: "POST",
        url: "/creators/me/posts",
        cookies: { ff_session: creator.sessionId },
        headers: { "x-csrf-token": creator.csrfToken },
        payload: { visibility: "SUBSCRIBERS", text: "during the move" },
      });

    const fenced = await post();
    expect(fenced.statusCode).toBe(503);
    expect(fenced.headers["retry-after"]).toBe("30");
    expect(fenced.json()).toMatchObject({ error: { statusCode: 503, message: expect.stringMatching(/being moved/) } });
    expect(await prisma.post.count({ where: { creatorId: row.id } })).toBe(0);

    await prisma.spacesCreatorMigration.update({ where: { creatorId: row.id }, data: { state: "COPYING" } });
    expect((await post()).statusCode).toBe(201);

    await prisma.spacesCreatorMigration.deleteMany({ where: { creatorId: row.id } });
    await prisma.spacesMigrationJournal.deleteMany({ where: { creatorId: row.id } });
    await creator.app.close();
    await cleanupUser(creator.did);
  });
});
