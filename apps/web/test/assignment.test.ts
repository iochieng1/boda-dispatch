import type { Job } from "@boda-dispatch/shared";
import { describe, expect, it } from "vitest";

import { elapsed, isAcceptOverdue } from "../src/lib/assignment";

const assignedAt = "2026-12-02T08:00:00.000Z";
const t0 = Date.parse(assignedAt);
const job = {
  status: "ASSIGNED",
  assignedAt,
  acceptedAt: null,
} as Job;

describe("isAcceptOverdue", () => {
  it("flags an assigned job not accepted within the limit", () => {
    expect(isAcceptOverdue(job, t0 + 4 * 60_000, 5)).toBe(false);
    expect(isAcceptOverdue(job, t0 + 5 * 60_000, 5)).toBe(true);
  });

  it("never flags an accepted job, or one not waiting on a rider", () => {
    const late = t0 + 60 * 60_000;
    expect(isAcceptOverdue({ ...job, acceptedAt: assignedAt }, late, 5)).toBe(
      false,
    );
    for (const status of ["CREATED", "PICKED_UP", "CANCELLED"] as const) {
      expect(isAcceptOverdue({ ...job, status }, late, 5)).toBe(false);
    }
  });
});

describe("elapsed", () => {
  it("says minutes, then hours and minutes", () => {
    expect(elapsed(assignedAt, t0 + 30_000)).toBe("0 min");
    expect(elapsed(assignedAt, t0 + 7 * 60_000)).toBe("7 min");
    expect(elapsed(assignedAt, t0 + 60 * 60_000)).toBe("1 h");
    expect(elapsed(assignedAt, t0 + 65 * 60_000)).toBe("1 h 5 min");
  });
});
