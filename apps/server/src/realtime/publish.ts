import {
  DISPATCH_ROOM,
  type Job,
  type JobEvent,
  type Rider,
  type RiderEvent,
  riderRoom,
} from "@boda-dispatch/shared";
import type { FastifyInstance } from "fastify";

/**
 * Tells everyone who should know, on every server instance (the Redis adapter
 * relays it), that a job changed: every dispatcher, and the riders it concerns.
 * A rider who was just given the job gets `job:assigned`; a rider it was taken
 * from gets `job:updated` with someone else (or nobody) as its rider, so they
 * can drop it. Call it after the write has committed. The write already
 * succeeded, so a failure here is logged, never thrown: a client that misses
 * the event catches up when it resyncs.
 */
export const publishJob = (
  app: FastifyInstance,
  event: "job:created" | "job:updated",
  job: Job,
  previousRiderId: string | null = null,
) => {
  const payload: JobEvent = { job };
  try {
    app.io.to(DISPATCH_ROOM).emit(event, payload);

    const rider = job.assignedRiderId;
    const newlyAssigned = rider !== null && rider !== previousRiderId;
    if (newlyAssigned)
      app.io.to(riderRoom(rider)).emit("job:assigned", payload);
    const toUpdate = [
      ...(rider && !newlyAssigned ? [rider] : []),
      ...(previousRiderId && previousRiderId !== rider
        ? [previousRiderId]
        : []),
    ];
    if (toUpdate.length > 0) {
      app.io.to(toUpdate.map(riderRoom)).emit("job:updated", payload);
    }
  } catch (err) {
    app.log.error({ err, jobId: job.id, event }, "Failed to publish job event");
  }
};

/** Tells dispatchers a rider was added or changed. */
export const publishRider = (app: FastifyInstance, rider: Rider) => {
  const payload: RiderEvent = { rider };
  try {
    app.io.to(DISPATCH_ROOM).emit("rider:updated", payload);
  } catch (err) {
    app.log.error({ err, riderId: rider.id }, "Failed to publish rider event");
  }
};
