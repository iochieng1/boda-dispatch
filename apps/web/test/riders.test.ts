import type { Job, Rider } from "@boda-dispatch/shared";
import { describe, expect, it } from "vitest";

import { busyRiderIds, formatPhone, ridersForPicking } from "../src/lib/riders";

const rider = (name: string, status: Rider["status"]): Rider => ({
  id: `id-${name}`,
  name,
  phone: "254712345678",
  status,
  createdAt: "2026-12-01T00:00:00.000Z",
});

describe("ridersForPicking", () => {
  it("puts free on-call riders first, then off call, then anyone busy", () => {
    const riders = [
      rider("Zawadi", "OFFLINE"),
      rider("Baraka", "BUSY"),
      rider("Wanjiku", "AVAILABLE"),
      rider("Amani", "AVAILABLE"),
      rider("Kip", "OFFLINE"),
    ];
    const picked = ridersForPicking(riders, new Set(["id-Amani"]));
    expect(picked.map((r) => [r.name, r.onJob])).toEqual([
      ["Wanjiku", false],
      ["Kip", false],
      ["Zawadi", false],
      ["Amani", true],
      ["Baraka", false],
    ]);
  });
});

describe("busyRiderIds", () => {
  it("collects riders on assigned and picked-up jobs only", () => {
    const jobs = [
      { status: "ASSIGNED", assignedRiderId: "a" },
      { status: "PICKED_UP", assignedRiderId: "b" },
      { status: "DELIVERED", assignedRiderId: "c" },
      { status: "CREATED", assignedRiderId: null },
    ] as Job[];
    expect([...busyRiderIds(jobs)]).toEqual(["a", "b"]);
  });
});

describe("formatPhone", () => {
  it("writes a normalised number the local way", () => {
    expect(formatPhone("254712345678")).toBe("0712 345 678");
    expect(formatPhone("+1 555")).toBe("+1 555");
  });
});
