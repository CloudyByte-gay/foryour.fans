import { audienceSpaceUri, spaceRecordUri, type AudienceSpaceStore } from "@foryour-fans/atproto";
import { AtprotoSpacesContentRepository, SpacePostBodies } from "@foryour-fans/content";
import { decryptText, encryptBytes, encryptText, generateContentKey, unwrapContentKey, wrapContentKey } from "@foryour-fans/media";
import { afterAll, describe, expect, it } from "vitest";
import { fakeDeleteAtRecord, fakePublishAtRecord, fakeReadAtRecord } from "./fakes.js";
import {
  cleanupUser,
  createTierFor,
  loginAndBecomeCreator,
  loginNewUser,
  prisma,
  redis,
  subscribeAndActivate,
  uniqueHandle,
  type TestSession,
} from "./helpers.js";

const WRAP = "spaces-reads-test-wrap-secret";

/** Just enough of a PDS for space writes. */
function memorySpaceStore(): AudienceSpaceStore & { records: Map<string, Record<string, unknown>> } {
  const records = new Map<string, Record<string, unknown>>();
  let n = 0;
  return {
    records,
    createAudienceSpace: async (did, { skey }) => ({ spaceUri: audienceSpaceUri(did, skey) }),
    putSpaceRecord: async (did, spaceUri, { collection, rkey, record }) => {
      const uri = spaceRecordUri(spaceUri, did, collection, rkey);
      records.set(uri, record);
      return { uri, cid: `bafyread${++n}` };
    },
    deleteSpaceRecord: async (did, spaceUri, { collection, rkey }) => void records.delete(spaceRecordUri(spaceUri, did, collection, rkey)),
    uploadBlob: async () => ({ blob: {}, cid: `bafkread${++n}` }),
  };
}

const spacePostBodies = new SpacePostBodies(prisma, {
  unwrapKey: (wrapped) => unwrapContentKey(wrapped, WRAP),
  decryptText: (payload, key) => decryptText(payload as Parameters<typeof decryptText>[0], key),
});

const sessions: TestSession[] = [];
afterAll(async () => {
  for (const s of sessions) {
    await s.app.close();
    await cleanupUser(s.did);
  }
  await prisma.$disconnect();
  redis.disconnect();
});

describe("space posts are readable by entitled viewers (step 05)", () => {
  it("the API decrypts a space post's body for subscribers and the creator, never for others", async () => {
    const store = memorySpaceStore();
    const publish = fakePublishAtRecord();
    const del = fakeDeleteAtRecord();
    const repo = new AtprotoSpacesContentRepository(prisma, {
      publishAtRecord: publish.publish,
      deleteAtRecord: del.del,
      readAtRecord: fakeReadAtRecord,
      listAtRecords: async () => ({ records: [] }),
      crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (key) => wrapContentKey(key, WRAP) },
      config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
      spaceStore: store,
      managingApp: "did:web:api.foryour.test#foryour_fans_spaces",
      isSpacesCreator: () => true,
      readMediaBytes: async () => new Uint8Array(),
    });
    const creator = await loginAndBecomeCreator(uniqueHandle("spacecreator"), { publish, del, contentRepository: repo, spacePostBodies });
    const fan = await loginNewUser(uniqueHandle("spacefan"), { contentRepository: repo, spacePostBodies });
    const stranger = await loginNewUser(uniqueHandle("stranger"), { contentRepository: repo, spacePostBodies });
    sessions.push(creator, fan, stranger);
    const tierId = await createTierFor(creator);
    await subscribeAndActivate(fan, creator, tierId);

    const created = await creator.app.inject({
      method: "POST",
      url: "/creators/me/posts",
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { visibility: "SUBSCRIBERS", text: "only in the space" },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    expect(created.json()).toMatchObject({ text: "only in the space" });

    // Postgres holds ciphertext only.
    const row = await prisma.post.findUniqueOrThrow({ where: { id } });
    expect(row.text).toBe("");
    expect(JSON.stringify(row.spaceBodyCache)).not.toContain("only in the space");
    expect(row.accessPolicyUri).toMatch(/^at:space\//);

    const get = (s: TestSession, url: string) => s.app.inject({ method: "GET", url, cookies: { ff_session: s.sessionId } });

    const asFan = await get(fan, `/posts/${id}`);
    expect(asFan.json()).toMatchObject({ locked: false, text: "only in the space" });
    expect(asFan.json()).not.toHaveProperty("bodyUnavailable");
    const feed = (await get(fan, `/creators/${creator.handle}/feed`)).json() as { posts: Array<{ id: string; text?: string }> };
    expect(feed.posts.find((p) => p.id === id)?.text).toBe("only in the space");
    const list = (await get(fan, `/creators/${creator.handle}/posts`)).json() as Array<{ id: string; text: string }>;
    expect(list.find((p) => p.id === id)?.text).toBe("only in the space");
    const dash = (await get(creator, "/creators/me/dashboard")).json() as { recentPosts: Array<{ id: string; text: string }> };
    expect(dash.recentPosts.find((p) => p.id === id)?.text).toBe("only in the space");

    const asStranger = await get(stranger, `/posts/${id}`);
    expect(asStranger.json()).toMatchObject({ locked: true });
    expect(asStranger.body).not.toContain("only in the space");
    const anon = await creator.app.inject({ method: "GET", url: `/posts/${id}` });
    expect(anon.body).not.toContain("only in the space");

    // An edit re-encrypts into a new record and refreshes the cache.
    const edited = await creator.app.inject({
      method: "PATCH",
      url: `/creators/me/posts/${id}`,
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { visibility: "SUBSCRIBERS", text: "edited in the space" },
    });
    expect(edited.json()).toMatchObject({ text: "edited in the space" });
    expect((await get(fan, `/posts/${id}`)).json()).toMatchObject({ text: "edited in the space" });

    // No readable cache → marked unavailable, never blank-but-silent.
    await prisma.post.update({ where: { id }, data: { spaceBodyCache: undefined, sourceCid: "bafyelsewhere" } });
    expect((await get(fan, `/posts/${id}`)).json()).toMatchObject({ text: "", bodyUnavailable: true });
  });
});
