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

export type ParsedJobDeepLink = {
  jobId: string;
  acceptCode?: string;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Parses deep links of the form `bodadispatch://jobs/<jobId>?code=<CODE>`
 * (from SMS fallbacks) into a job id and optional SMS accept code.
 */
export const parseJobDeepLink = (url: string): ParsedJobDeepLink | null => {
  try {
    const parsed = new URL(url);
    const segments = [parsed.hostname, ...parsed.pathname.split("/")].filter(
      Boolean,
    );
    const jobsIndex = segments.indexOf("jobs");
    const jobId = jobsIndex >= 0 ? segments[jobsIndex + 1] : undefined;
    if (!jobId || !UUID_RE.test(jobId)) return null;

    const code = parsed.searchParams.get("code")?.trim().toUpperCase();
    return code ? { jobId, acceptCode: code } : { jobId };
  } catch {
    return null;
  }
};
