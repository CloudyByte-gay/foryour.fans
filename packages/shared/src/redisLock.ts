import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

/**
 * Same shape as `RuntimeLock` from @atproto/oauth-client, which the OAuth
 * client wraps every token refresh in (keyed per DID).
 */
export type RequestLock = <T>(name: string, fn: () => T | PromiseLike<T>) => Promise<T>;

export interface RedisRequestLockOptions {
  /** Prefix for lock keys. */
  keyPrefix?: string;
  /** Lease length. Renewed while `fn` runs, so it only bounds a crashed holder. */
  leaseMs?: number;
  /** How long to wait for the lock before giving up (and not running `fn`). */
  acquireTimeoutMs?: number;
  /** Poll interval while waiting (jittered up to double). */
  retryMs?: number;
}

export class LockTimeoutError extends Error {
  constructor(name: string, waitedMs: number) {
    super(`Timed out after ${waitedMs} ms waiting for lock "${name}"`);
    this.name = "LockTimeoutError";
  }
}

// Delete / extend only if we still hold the lease (our token).
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const EXTEND = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

/**
 * A mutual-exclusion lock shared by every process on one Redis: the API
 * replicas, the Spaces sync worker and migration jobs. Single-instance
 * SET NX PX with a token, renewed while held; not Redlock, which needs
 * several independent Redis nodes we don't run.
 *
 * What it protects: an OAuth refresh token is single-use. Two processes
 * refreshing the same DID's session at once means one of them presents a
 * spent token, the authorization server revokes the grant, and the user is
 * logged out (and background jobs lose their session). `requestLocalLock`
 * only serializes refreshes inside one process.
 *
 * Waiters inside one process queue on a local promise chain first, so only
 * one of them polls Redis. If the lock can't be had within
 * `acquireTimeoutMs`, `fn` is not run: refreshing without the lock is the
 * failure this exists to prevent. A lease that lapses (holder stalled past
 * `leaseMs` without renewing) can let a second holder in; renewal makes
 * that need a stall of a whole lease.
 */
export function createRedisRequestLock(redis: Redis, options: RedisRequestLockOptions = {}): RequestLock {
  const keyPrefix = options.keyPrefix ?? "lock:";
  const leaseMs = options.leaseMs ?? 30_000;
  const acquireTimeoutMs = options.acquireTimeoutMs ?? 45_000;
  const retryMs = options.retryMs ?? 50;
  const local = new Map<string, Promise<unknown>>();

  const withRedisLock = async <T>(name: string, fn: () => T | PromiseLike<T>): Promise<T> => {
    const key = keyPrefix + name;
    const token = randomUUID();
    const started = Date.now();
    while ((await redis.set(key, token, "PX", leaseMs, "NX")) !== "OK") {
      const waited = Date.now() - started;
      if (waited >= acquireTimeoutMs) throw new LockTimeoutError(name, waited);
      await new Promise((resolve) => setTimeout(resolve, retryMs + Math.random() * retryMs));
    }
    const renew = setInterval(() => {
      redis.eval(EXTEND, 1, key, token, String(leaseMs)).catch(() => {
        // A failed renewal is retried on the next tick; the lease still runs.
      });
    }, Math.max(1, Math.floor(leaseMs / 3)));
    try {
      return await fn();
    } finally {
      clearInterval(renew);
      await redis.eval(RELEASE, 1, key, token).catch(() => {
        // Unreleased, it expires with the lease.
      });
    }
  };

  return <T>(name: string, fn: () => T | PromiseLike<T>): Promise<T> => {
    const previous = local.get(name) ?? Promise.resolve();
    const run = previous.then(
      () => withRedisLock(name, fn),
      () => withRedisLock(name, fn),
    );
    const settled = run.catch(() => undefined);
    local.set(name, settled);
    void settled.then(() => {
      if (local.get(name) === settled) local.delete(name);
    });
    return run;
  };
}
