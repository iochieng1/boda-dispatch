import { describe, expect, it } from "vitest";

import {
  parseBackgroundPushData,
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

  it("parses job push data from background task payloads", () => {
    const payload = {
      type: "job_assigned",
      jobId: "11111111-1111-4111-8111-111111111111",
      notificationId: "22222222-2222-4222-8222-222222222222",
    };
    expect(
      parseBackgroundPushData({
        notification: null,
        data: { dataString: JSON.stringify(payload) },
      }),
    ).toEqual(payload);
    expect(
      parseBackgroundPushData({ data: { body: JSON.stringify(payload) } }),
    ).toEqual(payload);
    expect(parseBackgroundPushData({ data: payload })).toEqual(payload);
    expect(
      parseBackgroundPushData({
        actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        notification: { request: { content: { data: payload } } },
      }),
    ).toEqual(payload);
    expect(
      parseBackgroundPushData({ data: { dataString: "not json" } }),
    ).toBeNull();
    expect(parseBackgroundPushData(undefined)).toBeNull();
  });
});
