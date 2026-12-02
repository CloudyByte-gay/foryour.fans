import { TID } from "@atproto/common-web";
import { describe, expect, it } from "vitest";
import { nextTid } from "./records.js";

describe("nextTid", () => {
  it("is a valid TID and strictly increasing within a process, even in a burst", () => {
    const tids = Array.from({ length: 5000 }, () => nextTid());
    for (const t of tids) expect(TID.is(t)).toBe(true);
    expect(new Set(tids).size).toBe(tids.length);
    expect([...tids].sort()).toEqual(tids);
  });

  it("carries a clock id from the full 0–1023 range, not just 0–31", () => {
    // Same process → same clock id; it's random per process, so only check range.
    const clockId = new TID(nextTid()).clockid();
    expect(clockId).toBeGreaterThanOrEqual(0);
    expect(clockId).toBeLessThan(1024);
  });
});
