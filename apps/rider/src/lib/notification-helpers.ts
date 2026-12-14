import {
  type JobAssignedPushData,
  jobAssignedPushDataSchema,
} from "@boda-dispatch/shared";

/** Matches the Android notification channel id configured on the server. */
export const JOB_ASSIGNED_CHANNEL_ID = "job-assignments";

/** Extracts validated job-assignment push payload data, or null if unrelated. */
export const parseJobPushData = (data: unknown): JobAssignedPushData | null => {
  const parsed = jobAssignedPushDataSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
};

const parseJsonString = (value: unknown): unknown => {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

/**
 * Extracts job-assignment push data from a background notification task
 * payload. That payload is either a notification response (a tap), or the raw
 * remote message whose data arrives as a JSON string (`dataString`, or `body`
 * as sent by Expo's push service) or as plain fields.
 */
export const parseBackgroundPushData = (
  payload: unknown,
): JobAssignedPushData | null => {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as {
    notification?: { request?: { content?: { data?: unknown } } } | null;
    data?: Record<string, unknown>;
  };
  const candidates = [
    p.notification?.request?.content?.data,
    parseJsonString(p.data?.dataString),
    parseJsonString(p.data?.body),
    p.data,
  ];
  for (const candidate of candidates) {
    const parsed = parseJobPushData(candidate);
    if (parsed) return parsed;
  }
  return null;
};
