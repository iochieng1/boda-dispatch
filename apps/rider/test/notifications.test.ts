import { describe, expect, it } from "vitest";

import {
  parseJobDeepLink,
  parseJobPushData,
} from "../src/lib/notification-helpers";

describe("rider notification and deep link helpers", () => {
  it("parses valid job_assigned push payloads and ignores others", () => {
    const payload = {
      type: "job_assigned",
      jobId: "11111111-1111-4111-8111-111111111111",
      notificationId: "22222222-2222-4222-8222-222222222222",
    };
    expect(parseJobPushData(payload)).toEqual(payload);
    expect(parseJobPushData({ type: "other" })).toBeNull();
    expect(parseJobPushData(null)).toBeNull();
  });

  it("parses bodadispatch:// job deep links with optional SMS accept code", () => {
    expect(
      parseJobDeepLink(
        "bodadispatch://jobs/11111111-1111-4111-8111-111111111111?code=abcd2345",
      ),
    ).toEqual({
      jobId: "11111111-1111-4111-8111-111111111111",
      acceptCode: "ABCD2345",
    });

    expect(
      parseJobDeepLink(
        "bodadispatch://jobs/11111111-1111-4111-8111-111111111111",
      ),
    ).toEqual({
      jobId: "11111111-1111-4111-8111-111111111111",
    });

    expect(parseJobDeepLink("bodadispatch://jobs/not-a-uuid")).toBeNull();
    expect(parseJobDeepLink("not a url")).toBeNull();
  });
});
