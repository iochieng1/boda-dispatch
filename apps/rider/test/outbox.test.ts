import type { Job, Rider } from "@boda-dispatch/shared";
import { describe, expect, it } from "vitest";

import { HeldBusyError, JobConflictError, OfflineError } from "../src/lib/api";
import {
  applyPendingToJobs,
  applyPendingToRider,
  flushRiderOutbox,
  type NewRiderMutation,
  type QueuedRiderMutation,
  type RiderOutboxStore,
  type RiderOutboxTransport,
} from "../src/lib/outbox";

const RIDER_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const DISPATCHER_ID = "33333333-3333-4333-8333-333333333333";

const makeJob = (overrides: Partial<Job> = {}): Job => ({
  id: JOB_ID,
  pickup: { address: "Kenyatta Ave, Nairobi", lat: -1.2864, lng: 36.8172 },
  dropoff: { address: "Westlands, Nairobi", lat: -1.2676, lng: 36.8108 },
  parcelDescription: "Box of spare parts",
  status: "PICKED_UP",
  assignedRiderId: RIDER_ID,
  assignedAt: "2026-12-11T08:00:00.000Z",
  acceptedAt: "2026-12-11T08:01:00.000Z",
  declinedByRiderId: null,
  version: 3,
  createdBy: DISPATCHER_ID,
  createdAt: "2026-12-11T07:55:00.000Z",
  updatedAt: "2026-12-11T08:05:00.000Z",
  ...overrides,
});

const makeRider = (overrides: Partial<Rider> = {}): Rider => ({
  id: RIDER_ID,
  name: "Otieno Ouma",
  phone: "254712345678",
  status: "AVAILABLE",
  createdAt: "2026-12-01T08:00:00.000Z",
  ...overrides,
});

const createMemoryStore = (): RiderOutboxStore => {
  let seq = 0;
  let rows: QueuedRiderMutation[] = [];
  return {
    async list(riderId) {
      return rows
        .filter((r) => r.riderId === riderId)
        .sort((a, b) => a.seq - b.seq);
    },
    async add(mutation: NewRiderMutation) {
      const item: QueuedRiderMutation = { ...mutation, seq: ++seq };
      rows.push(item);
      return item;
    },
    async update(mutation) {
      rows = rows.map((r) => (r.seq === mutation.seq ? mutation : r));
    },
    async remove(targetSeq) {
      rows = rows.filter((r) => r.seq !== targetSeq);
    },
  };
};

describe("RiderOutbox", () => {
  it("queues mark-delivered in airplane mode, shows it optimistically, and syncs on reconnect", async () => {
    const store = createMemoryStore();
    const initialJob = makeJob({ status: "PICKED_UP", version: 3 });

    const queued = await store.add({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      riderId: RIDER_ID,
      queuedAt: "2026-12-11T08:10:00.000Z",
      state: { kind: "pending" },
      payload: {
        kind: "job_status",
        jobId: JOB_ID,
        status: "DELIVERED",
        baseVersion: 3,
      },
    });

    // Optimistic view while still in airplane mode.
    const displayed = applyPendingToJobs(
      [initialJob],
      await store.list(RIDER_ID),
    );
    expect(displayed[0]?.status).toBe("DELIVERED");
    expect(displayed[0]?.hasPendingSync).toBe(true);

    // First flush attempt happens while offline -> mutation stays pending.
    let online = false;
    const calls: { status: string; baseVersion: number; mutationId: string }[] =
      [];
    const transport: RiderOutboxTransport = {
      acceptJob: async () => initialJob,
      declineJob: async () => initialJob,
      setStatus: async () => makeRider(),
      updateJobStatus: async (_jobId, status, baseVersion, mutationId) => {
        calls.push({ status, baseVersion, mutationId });
        if (!online) throw new OfflineError();
        return makeJob({ status, version: baseVersion + 1 });
      },
    };

    const syncedJobs: Job[] = [];
    const offlineResult = await flushRiderOutbox({
      riderId: RIDER_ID,
      store,
      transport,
      onJobSynced: (j) => syncedJobs.push(j),
      onRiderSynced: () => {},
    });
    expect(offlineResult.stoppedOffline).toBe(true);
    expect(offlineResult.remaining).toBe(1);
    expect(syncedJobs).toHaveLength(0);

    // Network returns -> replays with the exact same clientMutationId.
    online = true;
    const onlineResult = await flushRiderOutbox({
      riderId: RIDER_ID,
      store,
      transport,
      onJobSynced: (j) => syncedJobs.push(j),
      onRiderSynced: () => {},
    });
    expect(onlineResult).toEqual({
      applied: 1,
      remaining: 0,
      stoppedOffline: false,
      signedOut: false,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.mutationId).toBe(queued.id);
    expect(calls[1]?.mutationId).toBe(queued.id);
    expect(syncedJobs[0]?.status).toBe("DELIVERED");
    expect(syncedJobs[0]?.version).toBe(4);
    expect(await store.list(RIDER_ID)).toHaveLength(0);
  });

  it("chains offline accept -> picked up -> delivered with updated server versions", async () => {
    const store = createMemoryStore();
    await store.add({
      id: "10000000-0000-4000-8000-000000000001",
      riderId: RIDER_ID,
      queuedAt: "2026-12-11T08:01:00.000Z",
      state: { kind: "pending" },
      payload: { kind: "accept", jobId: JOB_ID },
    });
    await store.add({
      id: "10000000-0000-4000-8000-000000000002",
      riderId: RIDER_ID,
      queuedAt: "2026-12-11T08:02:00.000Z",
      state: { kind: "pending" },
      payload: {
        kind: "job_status",
        jobId: JOB_ID,
        status: "PICKED_UP",
        baseVersion: 2,
      },
    });
    await store.add({
      id: "10000000-0000-4000-8000-000000000003",
      riderId: RIDER_ID,
      queuedAt: "2026-12-11T08:03:00.000Z",
      state: { kind: "pending" },
      payload: {
        kind: "job_status",
        jobId: JOB_ID,
        status: "DELIVERED",
        baseVersion: 2,
      },
    });

    const versionsSent: number[] = [];
    let current = makeJob({ status: "ASSIGNED", acceptedAt: null, version: 2 });
    const transport: RiderOutboxTransport = {
      acceptJob: async () => {
        current = {
          ...current,
          acceptedAt: "2026-12-11T08:01:00.000Z",
          version: current.version + 1,
        };
        return current;
      },
      declineJob: async () => current,
      setStatus: async () => makeRider(),
      updateJobStatus: async (_id, status, baseVersion) => {
        versionsSent.push(baseVersion);
        current = { ...current, status, version: baseVersion + 1 };
        return current;
      },
    };

    const result = await flushRiderOutbox({
      riderId: RIDER_ID,
      store,
      transport,
      onJobSynced: () => {},
      onRiderSynced: () => {},
    });

    expect(result.applied).toBe(3);
    expect(result.remaining).toBe(0);
    // Accept bumped 2 -> 3, Picked up used 3 -> 4, Delivered used 4 -> 5.
    expect(versionsSent).toEqual([3, 4]);
    expect(current.status).toBe("DELIVERED");
    expect(current.version).toBe(5);
  });

  it("rebases a rider status change on 409 VERSION_CONFLICT keeping clientMutationId", async () => {
    const store = createMemoryStore();
    const mutationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await store.add({
      id: mutationId,
      riderId: RIDER_ID,
      queuedAt: "2026-12-11T08:10:00.000Z",
      state: { kind: "pending" },
      payload: {
        kind: "job_status",
        jobId: JOB_ID,
        status: "DELIVERED",
        baseVersion: 3,
      },
    });

    const attempts: { baseVersion: number; mutationId: string }[] = [];
    const transport: RiderOutboxTransport = {
      acceptJob: async () => makeJob(),
      declineJob: async () => makeJob(),
      setStatus: async () => makeRider(),
      updateJobStatus: async (_id, status, baseVersion, id) => {
        attempts.push({ baseVersion, mutationId: id });
        if (baseVersion === 3) {
          // Dispatcher edited the parcel description while rider was offline (version -> 4).
          throw new JobConflictError({
            statusCode: 409,
            error: "Conflict",
            code: "VERSION_CONFLICT",
            message: "Job changed",
            job: makeJob({
              status: "PICKED_UP",
              parcelDescription: "Updated note",
              version: 4,
            }),
          });
        }
        return makeJob({
          status,
          parcelDescription: "Updated note",
          version: 5,
        });
      },
    };

    const synced: Job[] = [];
    const outcome = await flushRiderOutbox({
      riderId: RIDER_ID,
      store,
      transport,
      onJobSynced: (j) => synced.push(j),
      onRiderSynced: () => {},
    });

    expect(outcome.applied).toBe(1);
    expect(attempts).toEqual([
      { baseVersion: 3, mutationId },
      { baseVersion: 4, mutationId },
    ]);
    expect(synced[0]?.status).toBe("DELIVERED");
    expect(synced[0]?.version).toBe(5);
  });

  it("marks refused when a dispatcher held the rider BUSY or closed the job", async () => {
    const store = createMemoryStore();
    await store.add({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      riderId: RIDER_ID,
      queuedAt: "2026-12-11T08:10:00.000Z",
      state: { kind: "pending" },
      payload: { kind: "rider_status", status: "AVAILABLE" },
    });

    const overlaid = applyPendingToRider(
      makeRider({ status: "OFFLINE" }),
      await store.list(RIDER_ID),
    );
    expect(overlaid?.status).toBe("AVAILABLE");

    const busyRider = makeRider({ status: "BUSY" });
    const syncedRiders: Rider[] = [];
    const transport: RiderOutboxTransport = {
      acceptJob: async () => makeJob(),
      declineJob: async () => makeJob(),
      updateJobStatus: async () => makeJob(),
      setStatus: async () => {
        throw new HeldBusyError("Dispatcher marked you busy", busyRider);
      },
    };

    await flushRiderOutbox({
      riderId: RIDER_ID,
      store,
      transport,
      onJobSynced: () => {},
      onRiderSynced: (r) => syncedRiders.push(r),
    });

    expect(syncedRiders[0]?.status).toBe("BUSY");
    const items = await store.list(RIDER_ID);
    expect(items[0]?.state).toEqual({
      kind: "refused",
      message: "Dispatcher marked you busy",
    });
  });
});
