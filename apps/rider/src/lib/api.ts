import {
  type Job,
  type JobConflict,
  jobConflictSchema,
  jobSchema,
  type PushPlatform,
  type Rider,
  riderJobListSchema,
  riderSchema,
  type RiderTokenPair,
  riderTokenPairSchema,
} from "@boda-dispatch/shared";

import type { StoredSession } from "./storage";

const REQUEST_TIMEOUT_MS = 12_000;

/** Network unreachable, timed out, or 5xx transient server failure. */
export class OfflineError extends Error {
  constructor(message = "No network connection") {
    super(message);
    this.name = "OfflineError";
  }
}

/** Session ended (refresh token revoked/expired); rider must sign in again. */
export class SignedOutError extends Error {
  constructor(message = "Your session has ended. Please sign in again.") {
    super(message);
    this.name = "SignedOutError";
  }
}

/** Server returned 409 Conflict for a job mutation (carries latest job). */
export class JobConflictError extends Error {
  constructor(readonly conflict: JobConflict) {
    super(conflict.message);
    this.name = "JobConflictError";
  }
}

/** Server returned 409 HELD_BUSY when a rider tries to lift a dispatcher's BUSY. */
export class HeldBusyError extends Error {
  constructor(
    message: string,
    readonly rider: Rider,
  ) {
    super(message);
    this.name = "HeldBusyError";
  }
}

/** Permanent 4xx rejection from the API. */
export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export type SessionStore = {
  get: () => StoredSession | null;
  set: (session: StoredSession) => Promise<void>;
  clear: () => Promise<void>;
};

const fetchWithTimeout = async (
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    throw new OfflineError("Unable to reach server");
  } finally {
    clearTimeout(timer);
  }
};

const parseJsonSafe = async (res: Response): Promise<unknown> => {
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const extractErrorMessage = (body: unknown, fallback: string): string => {
  if (
    body &&
    typeof body === "object" &&
    "message" in body &&
    typeof (body as { message?: unknown }).message === "string"
  ) {
    return (body as { message: string }).message;
  }
  return fallback;
};

export const sessionFromTokenPair = (pair: RiderTokenPair): StoredSession => ({
  accessToken: pair.access_token,
  refreshToken: pair.refresh_token,
  expiresAt: Date.now() + pair.expires_in * 1000,
  rider: pair.rider,
});

export type RiderApiClient = ReturnType<typeof createRiderApiClient>;

export const createRiderApiClient = (options: {
  baseUrl: string;
  session: SessionStore;
  fetch?: typeof fetch;
}) => {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");

  // Single-flight refresh lock so parallel 401s don't trip refresh-token reuse detection.
  let refreshInFlight: Promise<StoredSession> | null = null;

  const refreshSession = async (): Promise<StoredSession> => {
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      const current = options.session.get();
      if (!current) throw new SignedOutError();

      const res = await fetchWithTimeout(
        `${baseUrl}/v1/rider/auth/refresh`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ refresh_token: current.refreshToken }),
        },
        doFetch,
      );

      if (res.status >= 500) {
        throw new OfflineError(`Server error (${res.status})`);
      }
      if (res.status === 401) {
        await options.session.clear();
        throw new SignedOutError();
      }
      const body = await parseJsonSafe(res);
      if (!res.ok) {
        throw new ApiRequestError(
          extractErrorMessage(body, "Unable to refresh session"),
          res.status,
        );
      }

      const pair = riderTokenPairSchema.parse(body);
      const next = sessionFromTokenPair(pair);
      await options.session.set(next);
      return next;
    })().finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  };

  /** Ensures a valid access token is ready (refreshing proactively near expiry). */
  const getValidAccessToken = async (): Promise<string> => {
    const current = options.session.get();
    if (!current) throw new SignedOutError();
    if (Date.now() >= current.expiresAt - 60_000) {
      const refreshed = await refreshSession();
      return refreshed.accessToken;
    }
    return current.accessToken;
  };

  const authedRequest = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const token = await getValidAccessToken();
    const run = (accessToken: string) =>
      fetchWithTimeout(
        `${baseUrl}${path}`,
        {
          ...init,
          headers: {
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(init.headers as Record<string, string> | undefined),
            authorization: `Bearer ${accessToken}`,
          },
        },
        doFetch,
      );

    let res = await run(token);
    if (res.status === 401) {
      const refreshed = await refreshSession();
      res = await run(refreshed.accessToken);
      if (res.status === 401) {
        await options.session.clear();
        throw new SignedOutError();
      }
    }
    if (res.status >= 500) {
      throw new OfflineError(`Server unavailable (${res.status})`);
    }
    return res;
  };

  const parseJobOrThrow = async (res: Response): Promise<Job> => {
    const body = await parseJsonSafe(res);
    if (res.status === 409) {
      const conflict = jobConflictSchema.safeParse(body);
      if (conflict.success) throw new JobConflictError(conflict.data);
    }
    if (!res.ok) {
      throw new ApiRequestError(
        extractErrorMessage(body, `Request failed (${res.status})`),
        res.status,
      );
    }
    return jobSchema.parse(body);
  };

  /**
   * Revokes `refreshToken` on the server and removes `pushToken` from this
   * device's registrations. Needs no access token. Returns false if the
   * server couldn't be reached, so the caller can retry later.
   */
  const sendLogout = async (
    refreshToken: string,
    pushToken?: string | null,
  ): Promise<boolean> => {
    try {
      const res = await fetchWithTimeout(
        `${baseUrl}/v1/rider/auth/logout`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            refresh_token: refreshToken,
            ...(pushToken ? { push_token: pushToken } : {}),
          }),
        },
        doFetch,
      );
      return res.status < 500;
    } catch {
      return false;
    }
  };

  return {
    getValidAccessToken,
    refreshSession,

    async requestCode(phone: string): Promise<void> {
      const res = await fetchWithTimeout(
        `${baseUrl}/v1/rider/auth/code`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ phone }),
        },
        doFetch,
      );
      if (res.status >= 500) {
        throw new OfflineError(`Server unavailable (${res.status})`);
      }
      if (!res.ok) {
        const body = await parseJsonSafe(res);
        throw new ApiRequestError(
          extractErrorMessage(body, "Could not send code"),
          res.status,
        );
      }
    },

    async login(phone: string, code: string): Promise<StoredSession> {
      const res = await fetchWithTimeout(
        `${baseUrl}/v1/rider/auth/login`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ phone, code }),
        },
        doFetch,
      );
      if (res.status >= 500) {
        throw new OfflineError(`Server unavailable (${res.status})`);
      }
      const body = await parseJsonSafe(res);
      if (!res.ok) {
        throw new ApiRequestError(
          extractErrorMessage(body, "Wrong or expired code"),
          res.status,
        );
      }
      const pair = riderTokenPairSchema.parse(body);
      const session = sessionFromTokenPair(pair);
      await options.session.set(session);
      return session;
    },

    sendLogout,

    /**
     * Signs out locally, and on the server when reachable. Returns false if
     * the server couldn't be reached (local tokens are cleared regardless).
     */
    async logout(pushToken?: string | null): Promise<boolean> {
      const current = options.session.get();
      const delivered = current
        ? await sendLogout(current.refreshToken, pushToken)
        : true;
      await options.session.clear();
      return delivered;
    },

    async getMe(): Promise<Rider> {
      const res = await authedRequest("/v1/rider/me");
      const body = await parseJsonSafe(res);
      if (!res.ok) {
        throw new ApiRequestError(
          extractErrorMessage(body, "Could not load rider profile"),
          res.status,
        );
      }
      return riderSchema.parse(body);
    },

    async setStatus(status: "AVAILABLE" | "OFFLINE"): Promise<Rider> {
      const res = await authedRequest("/v1/rider/me/status", {
        method: "PUT",
        body: JSON.stringify({ status }),
      });
      const body = await parseJsonSafe(res);
      if (
        res.status === 409 &&
        body &&
        typeof body === "object" &&
        (body as { code?: unknown }).code === "HELD_BUSY"
      ) {
        const rider = riderSchema.parse((body as { rider: unknown }).rider);
        throw new HeldBusyError(
          extractErrorMessage(body, "Dispatcher marked you busy"),
          rider,
        );
      }
      if (!res.ok) {
        throw new ApiRequestError(
          extractErrorMessage(body, "Could not update availability"),
          res.status,
        );
      }
      return riderSchema.parse(body);
    },

    async listJobs(): Promise<Job[]> {
      const res = await authedRequest("/v1/rider/jobs");
      const body = await parseJsonSafe(res);
      if (!res.ok) {
        throw new ApiRequestError(
          extractErrorMessage(body, "Could not load jobs"),
          res.status,
        );
      }
      return riderJobListSchema.parse(body).jobs;
    },

    async getJob(jobId: string): Promise<Job> {
      const res = await authedRequest(`/v1/rider/jobs/${jobId}`);
      return parseJobOrThrow(res);
    },

    async acceptJob(jobId: string, clientMutationId: string): Promise<Job> {
      const res = await authedRequest(`/v1/rider/jobs/${jobId}/accept`, {
        method: "POST",
        body: JSON.stringify({ clientMutationId }),
      });
      return parseJobOrThrow(res);
    },

    async declineJob(
      jobId: string,
      clientMutationId: string,
      reason?: string,
    ): Promise<Job> {
      const res = await authedRequest(`/v1/rider/jobs/${jobId}/decline`, {
        method: "POST",
        body: JSON.stringify({
          clientMutationId,
          ...(reason ? { reason } : {}),
        }),
      });
      return parseJobOrThrow(res);
    },

    async updateJobStatus(
      jobId: string,
      status: "PICKED_UP" | "DELIVERED",
      baseVersion: number,
      clientMutationId: string,
    ): Promise<Job> {
      const res = await authedRequest(`/v1/rider/jobs/${jobId}`, {
        method: "PATCH",
        body: JSON.stringify({ status, baseVersion, clientMutationId }),
      });
      return parseJobOrThrow(res);
    },

    async acceptJobByCode(
      code: string,
      clientMutationId: string,
    ): Promise<Job> {
      const res = await authedRequest("/v1/rider/jobs/accept-by-code", {
        method: "POST",
        body: JSON.stringify({ code, clientMutationId }),
      });
      return parseJobOrThrow(res);
    },

    async registerPushToken(
      token: string,
      platform: PushPlatform,
    ): Promise<void> {
      const res = await authedRequest("/v1/rider/me/push-token", {
        method: "PUT",
        body: JSON.stringify({ token, platform }),
      });
      if (!res.ok) {
        const body = await parseJsonSafe(res);
        throw new ApiRequestError(
          extractErrorMessage(body, "Could not register push token"),
          res.status,
        );
      }
    },

    async ackNotification(notificationId: string): Promise<void> {
      const res = await authedRequest(
        `/v1/rider/notifications/${notificationId}/ack`,
        { method: "POST" },
      );
      if (!res.ok && res.status !== 404) {
        const body = await parseJsonSafe(res);
        throw new ApiRequestError(
          extractErrorMessage(body, "Could not acknowledge notification"),
          res.status,
        );
      }
    },
  };
};
