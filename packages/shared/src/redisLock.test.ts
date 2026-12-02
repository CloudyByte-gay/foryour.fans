import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { createRedisRequestLock, LockTimeoutError } from "./redisLock.js";

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const clients: Redis[] = [];
/** A separate connection per "process", as separate replicas would have. */
function connect(): Redis {
  const client = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  clients.push(client);
  return client;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterAll(() => {
  for (const c of clients) c.disconnect();
});

describe("createRedisRequestLock", () => {
  it("serializes holders across processes sharing one Redis", async () => {
    const keyPrefix = `test-lock:${randomUUID()}:`;
    const a = createRedisRequestLock(connect(), { keyPrefix, retryMs: 5 });
    const b = createRedisRequestLock(connect(), { keyPrefix, retryMs: 5 });
    let inside = 0;
    let maxInside = 0;
    const work = async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await sleep(15);
      inside--;
    };
    await Promise.all([a("did:plc:x", work), b("did:plc:x", work), a("did:plc:x", work), b("did:plc:x", work)]);
    expect(maxInside).toBe(1);
  });

  it("does not block different names, and returns fn's result", async () => {
    const lock = createRedisRequestLock(connect(), { keyPrefix: `test-lock:${randomUUID()}:` });
    let inside = 0;
    let maxInside = 0;
    const work = (v: string) => async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await sleep(20);
      inside--;
      return v;
    };
    expect(await Promise.all([lock("one", work("1")), lock("two", work("2"))])).toEqual(["1", "2"]);
    expect(maxInside).toBe(2);
  });

  it("releases on throw, so the next holder gets in", async () => {
    const lock = createRedisRequestLock(connect(), { keyPrefix: `test-lock:${randomUUID()}:` });
    await expect(lock("n", () => Promise.reject(new Error("refresh failed")))).rejects.toThrow("refresh failed");
    expect(await lock("n", () => "ok")).toBe("ok");
  });

  it("renews the lease while the holder runs past it", async () => {
    const keyPrefix = `test-lock:${randomUUID()}:`;
    const a = createRedisRequestLock(connect(), { keyPrefix, leaseMs: 60, retryMs: 5 });
    const b = createRedisRequestLock(connect(), { keyPrefix, leaseMs: 60, retryMs: 5, acquireTimeoutMs: 1000 });
    const order: string[] = [];
    let held!: () => void;
    const aHolds = new Promise<void>((resolve) => (held = resolve));
    const slow = a("n", async () => {
      order.push("a-start");
      held();
      await sleep(200);
      order.push("a-end");
    });
    // Start B only once A holds the lock (well past A's 60 ms lease), not
    // after a fixed delay: on a slow runner B could otherwise win the race.
    await aHolds;
    await b("n", () => void order.push("b"));
    await slow;
    expect(order).toEqual(["a-start", "a-end", "b"]);
  });

  it("gives up without running fn when the lock stays held", async () => {
    const keyPrefix = `test-lock:${randomUUID()}:`;
    const holder = connect();
    await holder.set(`${keyPrefix}n`, "someone-else", "PX", 5000);
    const lock = createRedisRequestLock(connect(), { keyPrefix, acquireTimeoutMs: 80, retryMs: 10 });
    let ran = false;
    await expect(lock("n", () => void (ran = true))).rejects.toBeInstanceOf(LockTimeoutError);
    expect(ran).toBe(false);
    // Never deletes a lease it doesn't hold.
    expect(await holder.get(`${keyPrefix}n`)).toBe("someone-else");
    await holder.del(`${keyPrefix}n`);
  });
});
