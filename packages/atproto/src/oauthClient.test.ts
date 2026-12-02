import type { NodeSavedSessionStore, NodeSavedStateStore } from "@atproto/oauth-client-node";
import { describe, expect, it } from "vitest";
import { BASE_OAUTH_SCOPE, createOAuthClient } from "./oauthClient.js";
import { creatorSpacesScope } from "./spaces.js";

function memoryStore<V>() {
  const map = new Map<string, V>();
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: V) => void map.set(key, value),
    del: async (key: string) => void map.delete(key),
  };
}

async function metadataScope(additionalScopes?: string[]): Promise<string | undefined> {
  const client = await createOAuthClient({
    config: { publicUrl: "http://127.0.0.1:3000", mode: "loopback", additionalScopes },
    stateStore: memoryStore() as NodeSavedStateStore,
    sessionStore: memoryStore() as NodeSavedSessionStore,
  });
  return client.clientMetadata.scope;
}

describe("createOAuthClient scopes", () => {
  it("declares exactly the base scope by default (Spaces disabled)", async () => {
    expect(await metadataScope()).toBe(BASE_OAUTH_SCOPE);
    expect(await metadataScope([])).toBe(BASE_OAUTH_SCOPE);
  });

  it("declares the creator space scope on top when asked", async () => {
    expect(await metadataScope([creatorSpacesScope()])).toBe(`${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`);
  });
});

describe("createOAuthClient refresh lock", () => {
  it("runs session restores (and so refreshes) under the injected lock, keyed by DID", async () => {
    const names: string[] = [];
    const client = await createOAuthClient({
      config: { publicUrl: "http://127.0.0.1:3000", mode: "loopback" },
      stateStore: memoryStore() as NodeSavedStateStore,
      sessionStore: memoryStore() as NodeSavedSessionStore,
      requestLock: async (name, fn) => {
        names.push(name);
        return fn();
      },
    });
    // No stored session: restore fails, but only after taking the lock.
    await expect(client.restore("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")).rejects.toThrow();
    expect(names).toHaveLength(1);
    expect(names[0]).toContain("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  });
});
