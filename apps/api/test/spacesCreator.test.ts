import { randomUUID } from "node:crypto";
import { creatorSpacesScope, BASE_OAUTH_SCOPE, type KeyVaultStore, type VaultRecord } from "@foryour-fans/atproto";
import { CreatorKeyVault } from "@foryour-fans/content";
import { unwrapContentKey, wrapContentKey } from "@foryour-fans/media";
import type { OAuthSession } from "@atproto/oauth-client-node";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupUser, loginAndBecomeCreator, newDid, prisma, redis, uniqueHandle, type TestSession } from "./helpers.js";

const sessions: TestSession[] = [];
afterAll(async () => {
  for (const s of sessions) {
    await prisma.spacesCreatorMigration.deleteMany({ where: { creator: { did: s.did } } });
    await s.app.close();
    await cleanupUser(s.did);
  }
  await prisma.$disconnect();
  redis.disconnect();
});

const SPACES_ENV = (cohort: string) => ({
  ATPROTO_SPACES_ENABLED: "true",
  ATPROTO_SPACES_CONTENT_ENABLED: "true",
  CREATOR_OWNED_PDS_ENABLED: "true",
  CREATOR_OWNED_GATED_CONTENT_ENABLED: "true",
  CONTENT_KEY_WRAP_SECRET: "spaces-creator-test-wrap-secret",
  ATPROTO_SPACES_MANAGING_APP: "did:web:api.foryour.test#foryour_fans_spaces",
  ATPROTO_SPACES_CREATOR_DIDS: cohort,
  ATPROTO_SPACES_SUPPORTED_HOSTS: "pds.example.test",
});

/** A creator on a supported host, whose stored sign-in carries `scope`. */
async function creatorWith(scope: string | null, opts: { inCohort?: boolean; keyVault?: CreatorKeyVault } = {}) {
  const did = newDid();
  const session = await loginAndBecomeCreator(uniqueHandle("spacesowner"), {
    did,
    env: SPACES_ENV(opts.inCohort === false ? "did:plc:someoneelse" : did),
    keyVault: opts.keyVault,
    oauth: {
      restore: async () => {
        if (scope === null) throw new Error("no session");
        return { did, getTokenInfo: async () => ({ scope }) } as unknown as OAuthSession;
      },
    },
  });
  sessions.push(session);
  await prisma.creator.update({ where: { did }, data: { pdsUrl: "https://pds.example.test" } });
  return session;
}

const status = (s: TestSession) =>
  s.app.inject({ method: "GET", url: "/creators/me/spaces", cookies: { ff_session: s.sessionId } });

describe("GET /creators/me/spaces (step 05b)", () => {
  it("reports permission from the stored grant's scope", async () => {
    const granted = await creatorWith(`${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`);
    const missing = await creatorWith(BASE_OAUTH_SCOPE);
    const expired = await creatorWith(null);
    for (const [s, permission] of [
      [granted, "granted"],
      [missing, "not-granted"],
      [expired, "sign-in-expired"],
    ] as const) {
      const res = await status(s);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ permission });
    }
  });

  it("counts a grant the server rewrote (materialized collections) as granted", async () => {
    const materialized = [
      "space:fans.foryour.audience?collection=fans.foryour.media&collection=fans.foryour.post&manage=create&manage=update&manage=delete",
      "space:fans.foryour.keyVault?collection=fans.foryour.vaultContentKey&collection=fans.foryour.vaultRecoveryKey&manage=create",
    ].join(" ");
    const s = await creatorWith(`${BASE_OAUTH_SCOPE} ${materialized}`);
    expect((await status(s)).json().permission).toBe("granted");
  });

  it("explains why it's unavailable, and never leaks space references", async () => {
    const outside = await creatorWith(BASE_OAUTH_SCOPE, { inCohort: false });
    const res = await status(outside);
    expect(res.json()).toMatchObject({
      available: false,
      unavailableReason: "not-in-early-access",
      newPostsStoredIn: "foryour-fans",
      move: { status: "not-started", postsTotal: 0 },
    });
    expect(res.body).not.toMatch(/at:space|did:web|wrappedKey/);
  });

  it("summarises a migration in creator terms", async () => {
    const s = await creatorWith(BASE_OAUTH_SCOPE);
    const creator = await prisma.creator.findUniqueOrThrow({ where: { did: s.did } });
    const migration = await prisma.spacesCreatorMigration.create({ data: { creatorId: creator.id, state: "BLOCKED" } });
    await prisma.spacesMigrationItem.createMany({
      data: [
        { migrationId: migration.id, kind: "post", sourceId: randomUUID(), state: "VERIFIED" },
        { migrationId: migration.id, kind: "post", sourceId: randomUUID(), state: "BLOCKED", blockedReason: "media-blocked" },
        { migrationId: migration.id, kind: "media", sourceId: randomUUID(), state: "BLOCKED" },
        { migrationId: migration.id, kind: "post", sourceId: randomUUID(), state: "REMOVED" },
      ],
    });
    const res = await status(s);
    expect(res.json()).toMatchObject({
      available: true,
      // A migration in progress keeps new posts private until the switch.
      newPostsStoredIn: "foryour-fans",
      move: { status: "needs-attention", postsReady: 1, postsTotal: 2, postsHeldBack: 1, switchedAt: null },
    });
  });

  it("401s without a session", async () => {
    const s = await creatorWith(BASE_OAUTH_SCOPE);
    expect((await s.app.inject({ method: "GET", url: "/creators/me/spaces" })).statusCode).toBe(401);
  });
});

describe("POST /creators/me/spaces/consent (step 05b)", () => {
  it("refuses a creator outside early access", async () => {
    const s = await creatorWith(BASE_OAUTH_SCOPE, { inCohort: false });
    const res = await s.app.inject({
      method: "POST",
      url: "/creators/me/spaces/consent",
      cookies: { ff_session: s.sessionId },
      headers: { "x-csrf-token": s.csrfToken },
    });
    expect(res.statusCode).toBe(409);
  });

  it("starts an authorization asking for the space permission, bound to the same account", async () => {
    const authorizeCalls: Array<{ handle: string; scope?: string }> = [];
    const did = newDid();
    const s = await loginAndBecomeCreator(uniqueHandle("consenter"), {
      did,
      env: SPACES_ENV(did),
      oauth: {
        authorize: async (handle, options) => {
          authorizeCalls.push({ handle, scope: options?.scope });
          return new URL("https://pds.example.test/oauth/authorize?consent=1");
        },
      },
    });
    sessions.push(s);
    await prisma.creator.update({ where: { did }, data: { pdsUrl: "https://pds.example.test" } });

    const res = await s.app.inject({
      method: "POST",
      url: "/creators/me/spaces/consent",
      cookies: { ff_session: s.sessionId },
      headers: { "x-csrf-token": s.csrfToken },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ redirectUrl: "https://pds.example.test/oauth/authorize?consent=1" });
    expect(authorizeCalls.at(-1)).toEqual({ handle: did, scope: `${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}` });
    const state = res.cookies.find((c) => c.name === "ff_oauth_state")?.value;
    expect(state).toBeTruthy();
    expect(JSON.parse((await redis.get(`atproto:oauth:intent:${state}`))!)).toEqual({ kind: "spaces-consent", did });
    await redis.del(`atproto:oauth:intent:${state}`);
  });
});

describe("creator PDS host (POC deploy fix)", () => {
  it("resolves a PDS host that was never recorded, then checks it", async () => {
    const did = newDid();
    const resolved: string[] = [];
    const s = await loginAndBecomeCreator(uniqueHandle("pdsresolve"), {
      did,
      env: SPACES_ENV(did),
      resolveCreatorPdsUrl: async (d) => {
        resolved.push(d);
        return "https://pds.example.test";
      },
      oauth: { restore: async () => ({ did, getTokenInfo: async () => ({ scope: `${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}` }) }) as unknown as OAuthSession },
    });
    sessions.push(s);
    expect((await prisma.creator.findUniqueOrThrow({ where: { did } })).pdsUrl).toBeNull();

    const body = (await status(s)).json();
    expect(body).toMatchObject({ available: true, permission: "granted" });
    expect(body.unavailableReason).toBeUndefined();
    expect((await prisma.creator.findUniqueOrThrow({ where: { did } })).pdsUrl).toBe("https://pds.example.test");
    // Recorded once; not re-resolved on the next visit.
    await status(s);
    expect(resolved).toEqual([did]);
  });

  it("still says host-not-supported when the DID document can't be resolved or names another host", async () => {
    const did = newDid();
    const s = await loginAndBecomeCreator(uniqueHandle("pdsunknown"), { did, env: SPACES_ENV(did), resolveCreatorPdsUrl: async () => null });
    sessions.push(s);
    expect((await status(s)).json()).toMatchObject({ available: false, unavailableReason: "host-not-supported" });

    const other = newDid();
    const t = await loginAndBecomeCreator(uniqueHandle("pdsother"), { did: other, env: SPACES_ENV(other), resolveCreatorPdsUrl: async () => "https://elsewhere.example" });
    sessions.push(t);
    expect((await status(t)).json()).toMatchObject({ available: false, unavailableReason: "host-not-supported" });
  });

  it("records the PDS host at login from the token's audience, and follows a move", async () => {
    const did = newDid();
    let aud = "https://pds.example.test";
    let lastState: string | null = null;
    const s = await loginAndBecomeCreator(uniqueHandle("pdslogin"), {
      did,
      env: SPACES_ENV(did),
      oauth: {
        authorize: async (_handle, options) => {
          lastState = options?.state ?? null;
          return new URL("https://pds.example/oauth/authorize?fake=1");
        },
        callback: async (params) => ({
          session: { did, getTokenInfo: async () => ({ aud }) } as unknown as OAuthSession,
          state: params.get("appstate") ?? lastState,
        }),
      },
    });
    sessions.push(s);
    const login = () =>
      s.app.inject({ method: "GET", url: `/auth/atproto/callback?code=x&state=y&appstate=st`, cookies: { ff_oauth_state: "st" } });
    expect((await login()).statusCode).toBe(302);
    expect((await prisma.creator.findUniqueOrThrow({ where: { did } })).pdsUrl).toBe("https://pds.example.test");
    aud = "https://new-host.example";
    await login();
    expect((await prisma.creator.findUniqueOrThrow({ where: { did } })).pdsUrl).toBe("https://new-host.example");
  });
});

describe("OAuth callback with a re-consent intent", () => {
  it("refuses a grant completed by a different account", async () => {
    const did = newDid();
    const s = await loginAndBecomeCreator(uniqueHandle("intentcheck"), { did, env: SPACES_ENV(did) });
    sessions.push(s);
    const state = `test-${randomUUID()}`;
    await redis.set(`atproto:oauth:intent:${state}`, JSON.stringify({ kind: "spaces-consent", did: "did:plc:somebodyelse" }), "EX", 60);
    const res = await s.app.inject({
      method: "GET",
      url: `/auth/atproto/callback?code=x&state=y&appstate=${state}`,
      cookies: { ff_oauth_state: state },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toMatch(/\/auth\/callback\?error=wrong_account$/);
    expect(await redis.get(`atproto:oauth:intent:${state}`)).toBeNull();
  });
});

/** In-memory vault store; `fail` makes writes throw as a PDS without our grant would. */
function memoryVault(): KeyVaultStore & { fail: boolean; vaults: Map<string, { recovery: Record<string, unknown> | null; keys: Map<string, Record<string, unknown>> }> } {
  const vaults = new Map<string, { recovery: Record<string, unknown> | null; keys: Map<string, Record<string, unknown>> }>();
  const store = {
    fail: false,
    vaults,
    ensureVault: async (did: string) => {
      if (store.fail) throw new Error("403 space scope missing");
      if (!vaults.has(did)) vaults.set(did, { recovery: null, keys: new Map() });
      return { spaceUri: `at:space/${did}/fans.foryour.keyVault/self` };
    },
    getRecoveryKey: async (did: string) => vaults.get(did)?.recovery ?? null,
    putRecoveryKey: async (did: string, r: Record<string, unknown>) => void (vaults.get(did)!.recovery = JSON.parse(JSON.stringify(r))),
    putContentKey: async (did: string, rkey: string, r: Record<string, unknown>) => void vaults.get(did)!.keys.set(rkey, JSON.parse(JSON.stringify(r))),
    deleteContentKey: async (did: string, rkey: string) => void vaults.get(did)!.keys.delete(rkey),
    listContentKeys: async (did: string): Promise<VaultRecord[]> => [...(vaults.get(did)?.keys.entries() ?? [])].map(([rkey, value]) => ({ rkey, value })),
  };
  return store;
}

describe("creator key vault routes", () => {
  const WRAP = "spaces-creator-test-wrap-secret";
  const vaultFor = (store: KeyVaultStore) =>
    new CreatorKeyVault(prisma, { store, unwrapKey: (w) => unwrapContentKey(w, WRAP), wrapKey: (k) => wrapContentKey(k, WRAP), scryptLogN: 15 });
  const post = (s: TestSession, url: string, passphrase: string) =>
    s.app.inject({
      method: "POST",
      url,
      cookies: { ff_session: s.sessionId },
      headers: { "x-csrf-token": s.csrfToken },
      payload: { passphrase },
    });

  it("status reports the vault; set-up fills it; restore puts back a lost key", async () => {
    const store = memoryVault();
    const s = await creatorWith(`${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`, { keyVault: vaultFor(store) });
    const creator = await prisma.creator.findUniqueOrThrow({ where: { did: s.did } });
    const subjectUri = `at:space/${s.did}/fans.foryour.audience/3abc/${s.did}/fans.foryour.post/3p1`;
    await prisma.contentKey.create({
      data: { creatorId: creator.id, subjectUri, subjectType: "post", wrappedKey: wrapContentKey(Buffer.alloc(32, 7), WRAP), audience: "SUBSCRIBERS" },
    });

    expect((await status(s)).json().keyVault).toEqual({ setUp: false, setUpAt: null, keys: 1, inVault: 0 });

    expect((await post(s, "/creators/me/key-vault", "short")).statusCode).toBe(400);
    const setUp = await post(s, "/creators/me/key-vault", "a long creator passphrase");
    expect(setUp.statusCode).toBe(200);
    expect(setUp.json()).toMatchObject({ setUp: true, keys: 1, inVault: 1, written: 1, failed: 0 });
    expect(JSON.stringify([...store.vaults.values()])).not.toContain("a long creator passphrase");

    // Lose the key (an older backup), then restore it from the vault.
    await prisma.contentKey.delete({ where: { subjectUri } });
    expect((await post(s, "/creators/me/key-vault/restore", "not the right passphrase")).statusCode).toBe(403);
    const restored = await post(s, "/creators/me/key-vault/restore", "a long creator passphrase");
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ restored: 1 });
    const back = await prisma.contentKey.findUniqueOrThrow({ where: { subjectUri } });
    expect(unwrapContentKey(back.wrappedKey, WRAP).equals(Buffer.alloc(32, 7))).toBe(true);
    await prisma.contentKey.deleteMany({ where: { creatorId: creator.id } });
  });

  it("explains a write the account refused, and needs CSRF, a session and early access", async () => {
    const store = memoryVault();
    store.fail = true;
    const s = await creatorWith(`${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`, { keyVault: vaultFor(store) });
    const refused = await post(s, "/creators/me/key-vault", "a long creator passphrase");
    expect(refused.statusCode).toBe(502);
    expect(refused.json().error.message).toMatch(/permission/);

    const noCsrf = await s.app.inject({ method: "POST", url: "/creators/me/key-vault", cookies: { ff_session: s.sessionId }, payload: { passphrase: "a long creator passphrase" } });
    expect(noCsrf.statusCode).toBe(403);
    const anon = await s.app.inject({ method: "POST", url: "/creators/me/key-vault", payload: { passphrase: "a long creator passphrase" } });
    expect(anon.statusCode).toBe(401);

    const outside = await creatorWith(`${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`, { inCohort: false, keyVault: vaultFor(memoryVault()) });
    expect((await post(outside, "/creators/me/key-vault", "a long creator passphrase")).statusCode).toBe(409);
    expect((await status(outside)).json().keyVault).toBeNull();
  });

  it("restore says when there's no vault yet", async () => {
    const s = await creatorWith(`${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`, { keyVault: vaultFor(memoryVault()) });
    expect((await post(s, "/creators/me/key-vault/restore", "a long creator passphrase")).statusCode).toBe(404);
  });
});
