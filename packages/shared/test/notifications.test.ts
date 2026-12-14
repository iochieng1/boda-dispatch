import { describe, expect, it } from "vitest";

import {
  acceptByCodeInputSchema,
  jobAssignedPushDataSchema,
  registerPushTokenInputSchema,
  unregisterPushTokenInputSchema,
} from "../src/index.js";

describe("notification schemas", () => {
  it("validates push token registration and defaults platform to android", () => {
    const parsed = registerPushTokenInputSchema.parse({
      token: "  ExponentPushToken[abc123]  ",
    });
    expect(parsed).toEqual({
      token: "ExponentPushToken[abc123]",
      platform: "android",
    });

    expect(
      registerPushTokenInputSchema.safeParse({ token: "   " }).success,
    ).toBe(false);
    expect(
      registerPushTokenInputSchema.safeParse({
        token: "tok",
        platform: "windows",
      }).success,
    ).toBe(false);
  });

  it("validates push token unregistration", () => {
    expect(
      unregisterPushTokenInputSchema.parse({ token: " ExponentPushToken[x] " }),
    ).toEqual({ token: "ExponentPushToken[x]" });
  });

  it("validates job-assigned push payload data", () => {
    const data = {
      type: "job_assigned" as const,
      jobId: "11111111-1111-4111-8111-111111111111",
      notificationId: "22222222-2222-4222-8222-222222222222",
    };
    expect(jobAssignedPushDataSchema.parse(data)).toEqual(data);
    expect(
      jobAssignedPushDataSchema.safeParse({ ...data, jobId: "not-a-uuid" })
        .success,
    ).toBe(false);
  });

  it("normalises accept-by-code input to uppercase", () => {
    expect(acceptByCodeInputSchema.parse({ code: " abcd2345 " })).toEqual({
      code: "ABCD2345",
    });
    expect(acceptByCodeInputSchema.safeParse({ code: "123" }).success).toBe(
      false,
    );
    expect(
      acceptByCodeInputSchema.safeParse({ code: "BAD-CODE!" }).success,
    ).toBe(false);
  });
});
