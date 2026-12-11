import {
  canTransition,
  type Job,
  type Rider,
  type RiderStatus,
} from "@boda-dispatch/shared";

import {
  ApiRequestError,
  HeldBusyError,
  JobConflictError,
  OfflineError,
  SignedOutError,
} from "./api";

/**
 * Rider offline outbox.
 *
 * Every rider action (accept, decline, picked up, delivered, on/off call) is
 * written to persistent SQLite storage first, shown optimistically on screen,
 * and replayed in FIFO order whenever connectivity is available.
 *
 * Each mutation carries a stable `clientMutationId` across every retry and
 * rebase so a lost response never applies a transition twice on the server.
 */

export type RiderMutationState =
  { kind: "pending" } | { kind: "refused"; message: string };

export type RiderMutationPayload =
  | { kind: "accept"; jobId: string }
  | { kind: "decline"; jobId: string; reason?: string }
  | {
      kind: "job_status";
      jobId: string;
      status: "PICKED_UP" | "DELIVERED";
      baseVersion: number;
    }
  | {
      kind: "rider_status";
      status: Exclude<RiderStatus, "BUSY">;
    };

export type QueuedRiderMutation = {
  /** Stable clientMutationId (UUID), kept across every retry. */
  id: string;
  /** Autoincrement queue position assigned by SQLite; lower replays first. */
  seq: number;
  riderId: string;
  queuedAt: string;
  state: RiderMutationState;
  payload: RiderMutationPayload;
};

export type NewRiderMutation = Omit<QueuedRiderMutation, "seq">;

export interface RiderOutboxStore {
  list(riderId: string): Promise<QueuedRiderMutation[]>;
  add(mutation: NewRiderMutation): Promise<QueuedRiderMutation>;
  update(mutation: QueuedRiderMutation): Promise<void>;
  remove(seq: number): Promise<void>;
}

export interface RiderOutboxTransport {
  acceptJob(jobId: string, clientMutationId: string): Promise<Job>;
  declineJob(
    jobId: string,
    clientMutationId: string,
    reason?: string,
  ): Promise<Job>;
  updateJobStatus(
    jobId: string,
    status: "PICKED_UP" | "DELIVERED",
    baseVersion: number,
    clientMutationId: string,
  ): Promise<Job>;
  setStatus(status: "AVAILABLE" | "OFFLINE"): Promise<Rider>;
}

export type FlushOutcome = {
  applied: number;
  remaining: number;
  stoppedOffline: boolean;
  signedOut: boolean;
};

/**
 * Replays pending mutations for `riderId` in FIFO order.
 *
 * - On `OfflineError`: stops immediately, leaving pending mutations intact.
 * - On `409 VERSION_CONFLICT`: automatically rebases a rider's `PICKED_UP` or
 *   `DELIVERED` move onto the server's newer job version (for example if a
 *   dispatcher edited the parcel note while the rider was offline) while
 *   keeping the same `clientMutationId`.
 * - On terminal conflicts (`JOB_CLOSED`, `INVALID_TRANSITION`,
 *   `ALREADY_ACCEPTED`, `HELD_BUSY`, `403`, `400`): marks the mutation
 *   `refused` so the rider sees why, and continues with unrelated mutations.
 */
export const flushRiderOutbox = async (options: {
  riderId: string;
  store: RiderOutboxStore;
  transport: RiderOutboxTransport;
  onJobSynced: (job: Job) => void;
  onRiderSynced: (rider: Rider) => void;
}): Promise<FlushOutcome> => {
  const queue = await options.store.list(options.riderId);
  const latestJobVersions = new Map<string, number>();
  const blockedJobIds = new Set<string>();
  let applied = 0;

  for (const item of queue) {
    if (item.state.kind !== "pending") {
      if (item.payload.kind !== "rider_status") {
        blockedJobIds.add(item.payload.jobId);
      }
      continue;
    }

    if (
      item.payload.kind !== "rider_status" &&
      blockedJobIds.has(item.payload.jobId)
    ) {
      continue;
    }

    try {
      const { payload } = item;
      if (payload.kind === "accept") {
        const job = await options.transport.acceptJob(payload.jobId, item.id);
        latestJobVersions.set(job.id, job.version);
        options.onJobSynced(job);
      } else if (payload.kind === "decline") {
        const job = await options.transport.declineJob(
          payload.jobId,
          item.id,
          payload.reason,
        );
        latestJobVersions.set(job.id, job.version);
        options.onJobSynced(job);
      } else if (payload.kind === "job_status") {
        const versionToUse =
          latestJobVersions.get(payload.jobId) ?? payload.baseVersion;
        const job = await sendStatusWithRebase({
          riderId: options.riderId,
          jobId: payload.jobId,
          status: payload.status,
          baseVersion: versionToUse,
          clientMutationId: item.id,
          transport: options.transport,
        });
        latestJobVersions.set(job.id, job.version);
        options.onJobSynced(job);
      } else {
        const rider = await options.transport.setStatus(payload.status);
        options.onRiderSynced(rider);
      }

      await options.store.remove(item.seq);
      applied++;
    } catch (err) {
      if (err instanceof OfflineError) {
        const remaining = (await options.store.list(options.riderId)).filter(
          (m) => m.state.kind === "pending",
        ).length;
        return {
          applied,
          remaining,
          stoppedOffline: true,
          signedOut: false,
        };
      }

      if (err instanceof SignedOutError) {
        const remaining = (await options.store.list(options.riderId)).filter(
          (m) => m.state.kind === "pending",
        ).length;
        return {
          applied,
          remaining,
          stoppedOffline: false,
          signedOut: true,
        };
      }

      if (err instanceof JobConflictError) {
        options.onJobSynced(err.conflict.job);
        latestJobVersions.set(err.conflict.job.id, err.conflict.job.version);
        await options.store.update({
          ...item,
          state: { kind: "refused", message: err.conflict.message },
        });
        if (item.payload.kind !== "rider_status") {
          blockedJobIds.add(item.payload.jobId);
        }
        continue;
      }

      if (err instanceof HeldBusyError) {
        options.onRiderSynced(err.rider);
        await options.store.update({
          ...item,
          state: { kind: "refused", message: err.message },
        });
        continue;
      }

      if (err instanceof ApiRequestError) {
        await options.store.update({
          ...item,
          state: { kind: "refused", message: err.message },
        });
        if (item.payload.kind !== "rider_status") {
          blockedJobIds.add(item.payload.jobId);
        }
        continue;
      }

      throw err;
    }
  }

  const remaining = (await options.store.list(options.riderId)).filter(
    (m) => m.state.kind === "pending",
  ).length;
  return {
    applied,
    remaining,
    stoppedOffline: false,
    signedOut: false,
  };
};

const MAX_REBASE_ATTEMPTS = 3;

const sendStatusWithRebase = async (params: {
  riderId: string;
  jobId: string;
  status: "PICKED_UP" | "DELIVERED";
  baseVersion: number;
  clientMutationId: string;
  transport: RiderOutboxTransport;
}): Promise<Job> => {
  let version = params.baseVersion;

  for (let attempt = 0; attempt < MAX_REBASE_ATTEMPTS; attempt++) {
    try {
      return await params.transport.updateJobStatus(
        params.jobId,
        params.status,
        version,
        params.clientMutationId,
      );
    } catch (err) {
      if (
        err instanceof JobConflictError &&
        err.conflict.code === "VERSION_CONFLICT"
      ) {
        const latest = err.conflict.job;
        // Already moved to the desired status (e.g. by another device/dispatcher).
        if (latest.status === params.status) {
          return latest;
        }
        // Still assigned to this rider and transition is valid -> rebase & retry.
        if (
          latest.assignedRiderId === params.riderId &&
          canTransition(latest.status, params.status)
        ) {
          version = latest.version;
          continue;
        }
      }
      throw err;
    }
  }

  // Final attempt failed after max rebases: surface the conflict to the rider.
  return params.transport.updateJobStatus(
    params.jobId,
    params.status,
    version,
    params.clientMutationId,
  );
};

export type DisplayJob = Job & {
  /** True when this job has local queued mutations waiting to sync. */
  hasPendingSync: boolean;
  /** True when the rider declined this job offline and it's waiting to sync. */
  pendingDecline: boolean;
};

/**
 * Overlays pending local mutations onto the server-known jobs so the rider
 * immediately sees accepted / picked-up / delivered state even in airplane mode.
 */
export const applyPendingToJobs = (
  serverJobs: Job[],
  queue: QueuedRiderMutation[],
): DisplayJob[] => {
  const byId = new Map<string, DisplayJob>(
    serverJobs.map((job) => [
      job.id,
      { ...job, hasPendingSync: false, pendingDecline: false },
    ]),
  );

  for (const item of queue) {
    if (item.state.kind !== "pending") continue;
    const { payload } = item;
    if (payload.kind === "rider_status") continue;
    const job = byId.get(payload.jobId);
    if (!job) continue;

    if (payload.kind === "accept") {
      byId.set(job.id, {
        ...job,
        acceptedAt: job.acceptedAt ?? item.queuedAt,
        hasPendingSync: true,
      });
    } else if (payload.kind === "decline") {
      byId.set(job.id, {
        ...job,
        hasPendingSync: true,
        pendingDecline: true,
      });
    } else if (payload.kind === "job_status") {
      byId.set(job.id, {
        ...job,
        status: payload.status,
        acceptedAt:
          payload.status === "PICKED_UP"
            ? (job.acceptedAt ?? item.queuedAt)
            : job.acceptedAt,
        hasPendingSync: true,
      });
    }
  }

  return [...byId.values()];
};

/** Overlays the latest pending on-call / off-call status toggle onto the rider. */
export const applyPendingToRider = (
  rider: Rider | null,
  queue: QueuedRiderMutation[],
): Rider | null => {
  if (!rider) return null;
  let status = rider.status;
  for (const item of queue) {
    if (item.state.kind === "pending" && item.payload.kind === "rider_status") {
      status = item.payload.status;
    }
  }
  return status === rider.status ? rider : { ...rider, status };
};
