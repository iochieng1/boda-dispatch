import {
  type AcceptJobInput,
  type ActorType,
  canTransition,
  type CreateJobInput,
  type DeclineJobInput,
  isTerminalStatus,
  type Job,
  type JobChangesPage,
  type JobChangesQuery,
  type JobConflictCode,
  type JobAuditEvent,
  type JobEventsPage,
  type JobEventsQuery,
  type JobEventType,
  type JobPage,
  type ListJobsQuery,
  type Location,
  RIDER_JOB_STATUSES,
  type UpdateJobInput,
} from "@boda-dispatch/shared";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";

import type { Database } from "../db/client.js";
import { jobEvents, jobs, riders } from "../db/schema.js";

export type JobRow = typeof jobs.$inferSelect;

/** A database handle or an open transaction. */
export type Executor = Pick<Database, "insert" | "select" | "update">;

export const toJob = (row: JobRow): Job => ({
  id: row.id,
  pickup: {
    address: row.pickupAddress,
    lat: row.pickupLat,
    lng: row.pickupLng,
  },
  dropoff: {
    address: row.dropoffAddress,
    lat: row.dropoffLat,
    lng: row.dropoffLng,
  },
  parcelDescription: row.parcelDescription,
  status: row.status,
  assignedRiderId: row.assignedRiderId,
  assignedAt: row.assignedAt?.toISOString() ?? null,
  acceptedAt: row.acceptedAt?.toISOString() ?? null,
  declinedByRiderId: row.declinedByRiderId,
  version: row.version,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** Who is making a change: a dispatcher or a rider, by id. */
export type Actor = { type: Exclude<ActorType, "SYSTEM">; id: string };

export const dispatcherActor = (id: string): Actor => ({
  type: "DISPATCHER",
  id,
});
export const riderActor = (id: string): Actor => ({ type: "RIDER", id });

/** Appends to the audit trail. Call it in the same transaction as the change. */
export const appendJobEvent = async (
  tx: Executor,
  event: {
    jobId: string;
    actor: Actor;
    type: JobEventType;
    payload: Record<string, unknown>;
    /** Marks this event as the record of that client mutation. */
    clientMutationId?: string | undefined;
  },
) => {
  await tx.insert(jobEvents).values({
    jobId: event.jobId,
    actorType: event.actor.type,
    actorId: event.actor.id,
    type: event.type,
    payload: event.payload,
    clientMutationId: event.clientMutationId ?? null,
  });
};

const MUTATION_ID_INDEX = "job_events_client_mutation_id_idx";

/**
 * Whether `err` is a unique violation on job_events.client_mutation_id: the
 * same mutation was applied by a concurrent request that committed first.
 * Drizzle wraps driver errors, so the cause chain is searched.
 */
const isDuplicateMutation = (err: unknown): boolean => {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    const { code, constraint_name, cause } = current as {
      code?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (code === "23505" && constraint_name === MUTATION_ID_INDEX) return true;
    current = cause;
  }
  return false;
};

/** The event that recorded a client mutation, if it was applied. */
const findMutation = async (db: Executor, clientMutationId: string) => {
  const [event] = await db
    .select({
      jobId: jobEvents.jobId,
      actorType: jobEvents.actorType,
      actorId: jobEvents.actorId,
      type: jobEvents.type,
    })
    .from(jobEvents)
    .where(eq(jobEvents.clientMutationId, clientMutationId))
    .limit(1);
  return event;
};

export type CreateJobResult =
  | { kind: "created"; job: Job }
  /** The mutation was applied before; nothing was written this time. */
  | { kind: "replayed"; job: Job }
  /** The mutation id was already used by a different change. */
  | { kind: "mutation_id_reused" };

const replayedCreate = async (
  db: Database,
  dispatcherId: string,
  clientMutationId: string,
): Promise<CreateJobResult | undefined> => {
  const event = await findMutation(db, clientMutationId);
  if (!event) return undefined;
  if (
    event.type !== "JOB_CREATED" ||
    event.actorType !== "DISPATCHER" ||
    event.actorId !== dispatcherId
  ) {
    return { kind: "mutation_id_reused" };
  }
  const [row] = await db.select().from(jobs).where(eq(jobs.id, event.jobId));
  return { kind: "replayed", job: toJob(row!) };
};

/**
 * Creates a job. With a `clientMutationId`, a repeat of a create that already
 * happened returns that job instead of making a second one, even when both
 * requests race: the loser's event insert hits the unique index, its whole
 * transaction (the job included) rolls back, and it answers with the winner's
 * job.
 */
export const createJob = async (
  db: Database,
  dispatcherId: string,
  { clientMutationId, ...input }: CreateJobInput,
): Promise<CreateJobResult> => {
  if (clientMutationId) {
    const replay = await replayedCreate(db, dispatcherId, clientMutationId);
    if (replay) return replay;
  }

  try {
    return await db.transaction(async (tx): Promise<CreateJobResult> => {
      const [row] = await tx
        .insert(jobs)
        .values({
          pickupAddress: input.pickup.address,
          pickupLat: input.pickup.lat,
          pickupLng: input.pickup.lng,
          dropoffAddress: input.dropoff.address,
          dropoffLat: input.dropoff.lat,
          dropoffLng: input.dropoff.lng,
          parcelDescription: input.parcelDescription,
          createdBy: dispatcherId,
        })
        .returning();

      await appendJobEvent(tx, {
        jobId: row!.id,
        actor: dispatcherActor(dispatcherId),
        type: "JOB_CREATED",
        payload: input,
        clientMutationId,
      });

      return { kind: "created", job: toJob(row!) };
    });
  } catch (err) {
    if (clientMutationId && isDuplicateMutation(err)) {
      const replay = await replayedCreate(db, dispatcherId, clientMutationId);
      if (replay) return replay;
    }
    throw err;
  }
};

/**
 * Newest first, keyset-paginated: the cursor is the id of the last job on the
 * previous page. The comparison reads that job's own created_at inside
 * Postgres, so microsecond timestamps never lose precision on the way through
 * JavaScript, and the (status, created_at) index keeps serving the query.
 * Returns undefined when the cursor names no job.
 */
export const listJobs = async (
  db: Database,
  { status, cursor, limit }: ListJobsQuery,
): Promise<JobPage | undefined> => {
  if (cursor) {
    const [found] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.id, cursor))
      .limit(1);
    if (!found) return undefined;
  }

  const rows = await db
    .select()
    .from(jobs)
    .where(
      and(
        status ? eq(jobs.status, status) : undefined,
        cursor
          ? sql`(${jobs.createdAt}, ${jobs.id}) < (select j.created_at, j.id from jobs j where j.id = ${cursor})`
          : undefined,
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return {
    jobs: page.map(toJob),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
};

/**
 * Jobs touched at or after `since`, oldest change first, keyset-paginated. The
 * cursor is the last job's own (updated_at, id) as a microsecond-precision
 * string, not a job id: if that job were edited between two page fetches, a
 * cursor that looked its position up again would jump past every job changed
 * in between. A job edited mid-scan simply reappears later in the scan.
 * `since` has millisecond precision while updated_at has microseconds, so a
 * job changed within the same millisecond is returned again rather than
 * missed; clients dedupe by version.
 */
const UPDATED_AT_TEXT = sql<string>`to_char(${jobs.updatedAt} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const listJobChanges = async (
  db: Database,
  { since, cursor, limit }: JobChangesQuery,
): Promise<JobChangesPage> => {
  const [cursorTime, cursorId] = cursor ? cursor.split("_") : [];

  const rows = await db
    .select({ job: jobs, updatedAtText: UPDATED_AT_TEXT })
    .from(jobs)
    .where(
      and(
        sql`${jobs.updatedAt} >= ${since}::timestamptz`,
        cursor
          ? sql`(${jobs.updatedAt}, ${jobs.id}) > (${cursorTime}::timestamptz, ${cursorId}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(jobs.updatedAt), asc(jobs.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    jobs: page.map((row) => toJob(row.job)),
    nextCursor:
      rows.length > limit && last
        ? `${last.updatedAtText}_${last.job.id}`
        : null,
  };
};

/** One job, or undefined if there is none with that id. */
export const getJob = async (
  db: Database,
  jobId: string,
): Promise<Job | undefined> => {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, jobId));
  return row && toJob(row);
};

const toJobAuditEvent = (
  row: typeof jobEvents.$inferSelect,
): JobAuditEvent => ({
  id: row.id,
  jobId: row.jobId,
  actorType: row.actorType,
  actorId: row.actorId,
  type: row.type as JobEventType,
  payload: row.payload as Record<string, unknown>,
  createdAt: row.createdAt.toISOString(),
});

/**
 * A job's audit trail, oldest first, keyset-paginated on the event id (a
 * bigserial, so it orders events the way they were written and never ties).
 * The cursor is the last event's id; the (job_id, id) index serves the scan.
 * Returns undefined when the job doesn't exist.
 */
export const listJobEvents = async (
  db: Database,
  jobId: string,
  { cursor, limit }: JobEventsQuery,
): Promise<JobEventsPage | undefined> => {
  const rows = await db
    .select()
    .from(jobEvents)
    .where(
      and(
        eq(jobEvents.jobId, jobId),
        cursor ? gt(jobEvents.id, Number(cursor)) : undefined,
        // A replayed no-op edit is recorded only so its replay is recognised
        // (see changeJob); nothing happened to the job, so it isn't shown.
        sql`not (${jobEvents.type} = 'JOB_UPDATED' and ${jobEvents.payload} -> 'changes' = '{}'::jsonb)`,
      ),
    )
    .orderBy(asc(jobEvents.id))
    .limit(limit + 1);

  // Only an empty page needs to tell "no such job" from "no more events".
  if (rows.length === 0) {
    const [found] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!found) return undefined;
  }

  const page = rows.slice(0, limit);
  return {
    events: page.map(toJobAuditEvent),
    nextCursor: rows.length > limit ? String(page[page.length - 1]!.id) : null,
  };
};

export type ChangeJobResult =
  | {
      kind: "ok";
      job: Job;
      changed: boolean;
      /** Who had the job before the change: they may need telling. */
      previousRiderId: string | null;
      /** The mutation was applied before; `job` is how it is now. */
      replayed?: true;
    }
  | { kind: "not_found" }
  /** The mutation id was already used by a different change. */
  | { kind: "mutation_id_reused" }
  /** The rider in the request doesn't exist. */
  | { kind: "rider_not_found" }
  /** A rider tried to change a job that isn't theirs, or in a way they can't. */
  | { kind: "forbidden"; message: string }
  /** The job's current state doesn't allow the change. */
  | { kind: "conflict"; code: JobConflictCode; message: string; job: Job };

/** Statuses in which a job is in a rider's hands. */
const ACTIVE_STATUSES = ["ASSIGNED", "PICKED_UP"] as const;

const sameLocation = (a: Location, b: Location) =>
  a.address === b.address && a.lat === b.lat && a.lng === b.lng;

const locationOf = (row: JobRow, which: "pickup" | "dropoff"): Location =>
  toJob(row)[which];

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

type ChangeOk = Extract<ChangeJobResult, { kind: "ok" }>;

/** Columns to write; any of them may be an SQL expression such as now(). */
type JobSet = {
  [K in keyof typeof jobs.$inferInsert]?: (typeof jobs.$inferInsert)[K] | SQL;
};

type Locked = {
  tx: Tx;
  current: JobRow;
  conflict: (code: JobConflictCode, message: string) => ChangeJobResult;
  ok: (job: Job, changed: boolean) => ChangeOk;
};

/**
 * Runs one change to a job in a transaction holding the job's row lock
 * (SELECT ... FOR UPDATE), after the checks every change shares.
 *
 * Idempotent replay: with a `clientMutationId`, a change that was already
 * applied (its event carries that id) is answered with the job as it is now
 * and writes nothing, whatever has happened to the job since. The check runs
 * under the row lock, so two copies of one mutation racing each other are
 * serialised and the second sees the first's event. If the id was recorded
 * meanwhile by a change to another job (that one holds a different lock), the
 * insert hits the unique index and the whole change is run again, which then
 * finds that event.
 */
const lockedChange = async (
  db: Database,
  actor: Actor,
  jobId: string,
  clientMutationId: string | undefined,
  change: (locked: Locked) => Promise<ChangeJobResult>,
): Promise<ChangeJobResult> => {
  const attempt = () =>
    db.transaction(async (tx): Promise<ChangeJobResult> => {
      const [current] = await tx
        .select()
        .from(jobs)
        .where(eq(jobs.id, jobId))
        .for("update");
      if (!current) return { kind: "not_found" };

      const ok = (job: Job, changed: boolean): ChangeOk => ({
        kind: "ok",
        job,
        changed,
        previousRiderId: current.assignedRiderId,
      });

      // Before any other check: a replay of an applied change succeeds even
      // if the job has moved on or closed since.
      if (clientMutationId) {
        const applied = await findMutation(tx, clientMutationId);
        if (applied) {
          return applied.jobId === jobId &&
            applied.actorType === actor.type &&
            applied.actorId === actor.id &&
            applied.type !== "JOB_CREATED"
            ? { ...ok(toJob(current), false), replayed: true }
            : { kind: "mutation_id_reused" };
        }
      }

      const conflict = (
        code: JobConflictCode,
        message: string,
      ): ChangeJobResult => ({
        kind: "conflict",
        code,
        message,
        job: toJob(current),
      });

      return change({ tx, current, conflict, ok });
    });

  try {
    return await attempt();
  } catch (err) {
    if (clientMutationId && isDuplicateMutation(err)) return attempt();
    throw err;
  }
};

/** A rider may only touch a job that is assigned to them right now. */
const notTheirs = (current: JobRow, actor: Actor): ChangeJobResult | null =>
  actor.type === "RIDER" && current.assignedRiderId !== actor.id
    ? { kind: "forbidden", message: "This job isn't assigned to you" }
    : null;

/**
 * Records a change that turned out to be a no-op (an update with no changes),
 * so that a replay of its mutation is recognised instead of being judged
 * against a job that moved on since. Hidden from the audit trail.
 */
const recordNoOp = async (
  tx: Tx,
  jobId: string,
  actor: Actor,
  clientMutationId: string | undefined,
) => {
  if (!clientMutationId) return;
  await appendJobEvent(tx, {
    jobId,
    actor,
    type: "JOB_UPDATED",
    payload: { changes: {} },
    clientMutationId,
  });
};

/**
 * Writes `set` with a compare-and-swap on the version the checks were made
 * against. Unreachable failure while the row is locked; kept so the write is
 * safe even if the lock ever goes.
 */
const writeJob = async (tx: Tx, current: JobRow, set: JobSet) => {
  const [updated] = await tx
    .update(jobs)
    .set({ ...set, version: sql`${jobs.version} + 1`, updatedAt: sql`now()` })
    .where(and(eq(jobs.id, current.id), eq(jobs.version, current.version)))
    .returning();
  if (!updated) throw new Error(`Job ${current.id} changed under a row lock`);
  return updated;
};

/**
 * Edits a job and/or moves it to its next status, then appends what happened
 * to the audit trail, all in one transaction. See lockedChange for replays.
 *
 * Optimistic concurrency: the change names the `version` it was made against
 * (`baseVersion`). If the job has moved on since, nothing is written and the
 * caller gets a VERSION_CONFLICT with the job as it is now, to rebase onto.
 * The row is locked first so that check and the write see the same row, and
 * the UPDATE itself is a compare-and-swap on version as well.
 *
 * Assigning locks the rider too, so two jobs racing for one rider can't both
 * win: a rider who is BUSY or already holds an open job is refused. Moving an
 * ASSIGNED job back to CREATED unassigns its rider.
 *
 * A rider (actor type RIDER) may only move a job assigned to them, and only
 * to PICKED_UP or DELIVERED; anything else is `forbidden`.
 */
export const changeJob = (
  db: Database,
  actor: Actor,
  jobId: string,
  input: UpdateJobInput & { reason?: string },
): Promise<ChangeJobResult> =>
  lockedChange(
    db,
    actor,
    jobId,
    input.clientMutationId,
    async ({ tx, current, conflict, ok }) => {
      const { clientMutationId, status, assignedRiderId } = input;

      if (actor.type === "RIDER") {
        const refused = notTheirs(current, actor);
        if (refused) return refused;
        const riderMove =
          status &&
          (RIDER_JOB_STATUSES as readonly string[]).includes(status) &&
          !input.pickup &&
          !input.dropoff &&
          input.parcelDescription === undefined &&
          !assignedRiderId;
        if (!riderMove) {
          return {
            kind: "forbidden",
            message: "Riders can only mark their job picked up or delivered",
          };
        }
      }

      // A closed job can't change whatever version the client saw, and
      // saying so spares it a rebase that could only fail again.
      if (isTerminalStatus(current.status)) {
        return conflict(
          "JOB_CLOSED",
          `Job is ${current.status} and can no longer change`,
        );
      }

      if (current.version !== input.baseVersion) {
        return conflict(
          "VERSION_CONFLICT",
          `Job has changed since version ${input.baseVersion}; it is now at version ${current.version}`,
        );
      }

      if (status && !canTransition(current.status, status)) {
        return conflict(
          "INVALID_TRANSITION",
          `Cannot move a job from ${current.status} to ${status}`,
        );
      }

      if (assignedRiderId) {
        const [rider] = await tx
          .select({ id: riders.id, status: riders.status })
          .from(riders)
          .where(eq(riders.id, assignedRiderId))
          .for("update");
        if (!rider) return { kind: "rider_not_found" };

        const [otherJob] = await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(
            and(
              eq(jobs.assignedRiderId, assignedRiderId),
              inArray(jobs.status, ACTIVE_STATUSES),
              ne(jobs.id, jobId),
            ),
          )
          .limit(1);
        if (rider.status === "BUSY" || otherJob) {
          return conflict("RIDER_BUSY", "Rider is already on another job");
        }
      }

      // Only fields that actually differ are written and recorded.
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const set: JobSet = {};

      for (const which of ["pickup", "dropoff"] as const) {
        const next = input[which];
        const prev = locationOf(current, which);
        if (next && !sameLocation(prev, next)) {
          changes[which] = { from: prev, to: next };
          Object.assign(
            set,
            which === "pickup"
              ? {
                  pickupAddress: next.address,
                  pickupLat: next.lat,
                  pickupLng: next.lng,
                }
              : {
                  dropoffAddress: next.address,
                  dropoffLat: next.lat,
                  dropoffLng: next.lng,
                },
          );
        }
      }
      if (
        input.parcelDescription !== undefined &&
        input.parcelDescription !== current.parcelDescription
      ) {
        changes.parcelDescription = {
          from: current.parcelDescription,
          to: input.parcelDescription,
        };
        set.parcelDescription = input.parcelDescription;
      }

      const unassigning = status === "CREATED" && current.status === "ASSIGNED";
      if (status) {
        set.status = status;
        if (assignedRiderId) {
          Object.assign(set, {
            assignedRiderId,
            assignedAt: sql`now()`,
            acceptedAt: null,
            declinedByRiderId: null,
          });
        }
        if (unassigning) {
          Object.assign(set, {
            assignedRiderId: null,
            assignedAt: null,
            acceptedAt: null,
          });
        }
        // Picking the parcel up shows the rider took the job.
        if (status === "PICKED_UP" && !current.acceptedAt) {
          set.acceptedAt = sql`now()`;
        }
      }

      // Nothing differs: don't bump the version.
      if (Object.keys(set).length === 0) {
        await recordNoOp(tx, jobId, actor, clientMutationId);
        return ok(toJob(current), false);
      }

      const updated = await writeJob(tx, current, set);

      // The mutation id goes on the first event only (the index is unique).
      let mutationId = clientMutationId;
      if (Object.keys(changes).length > 0) {
        await appendJobEvent(tx, {
          jobId,
          actor,
          type: "JOB_UPDATED",
          payload: { changes },
          clientMutationId: mutationId,
        });
        mutationId = undefined;
      }
      if (status) {
        await appendJobEvent(tx, {
          jobId,
          actor,
          clientMutationId: mutationId,
          type: "JOB_STATUS_CHANGED",
          payload: {
            from: current.status,
            to: status,
            ...(assignedRiderId && { assignedRiderId }),
            ...(unassigning && { unassignedRiderId: current.assignedRiderId }),
            ...(input.reason && { reason: input.reason }),
          },
        });
      }

      return ok(toJob(updated), true);
    },
  );

/**
 * A rider accepts a job assigned to them: records `acceptedAt`, and the job
 * stays ASSIGNED. No `baseVersion`: accepting is about the assignment, which
 * is checked directly under the row lock, so a dispatcher's edit to the parcel
 * meanwhile doesn't get in the way. Accepting again changes nothing.
 */
export const acceptJob = (
  db: Database,
  riderId: string,
  jobId: string,
  { clientMutationId }: AcceptJobInput,
): Promise<ChangeJobResult> => {
  const actor = riderActor(riderId);
  return lockedChange(
    db,
    actor,
    jobId,
    clientMutationId,
    async ({ tx, current, conflict, ok }) => {
      const refused = notTheirs(current, actor);
      if (refused) return refused;
      if (isTerminalStatus(current.status)) {
        return conflict(
          "JOB_CLOSED",
          `Job is ${current.status} and can no longer change`,
        );
      }
      // Already accepted, or already picked up (which accepts it).
      if (current.acceptedAt) {
        await recordNoOp(tx, jobId, actor, clientMutationId);
        return ok(toJob(current), false);
      }

      const updated = await writeJob(tx, current, {
        acceptedAt: sql`now()`,
      });
      await appendJobEvent(tx, {
        jobId,
        actor,
        type: "JOB_ACCEPTED",
        payload: {},
        clientMutationId,
      });
      return ok(toJob(updated), true);
    },
  );
};

/**
 * A rider declines a job assigned to them: it goes back to CREATED, with no
 * rider, for the dispatcher to give to someone else, and the board shows who
 * declined. Only before they accepted it: after that they call the dispatcher,
 * who can unassign it, so a rider can't drop a job they promised to take.
 */
export const declineJob = (
  db: Database,
  riderId: string,
  jobId: string,
  { reason, clientMutationId }: DeclineJobInput,
): Promise<ChangeJobResult> => {
  const actor = riderActor(riderId);
  return lockedChange(
    db,
    actor,
    jobId,
    clientMutationId,
    async ({ tx, current, conflict, ok }) => {
      const refused = notTheirs(current, actor);
      if (refused) return refused;
      if (isTerminalStatus(current.status)) {
        return conflict(
          "JOB_CLOSED",
          `Job is ${current.status} and can no longer change`,
        );
      }
      if (current.status !== "ASSIGNED") {
        return conflict(
          "INVALID_TRANSITION",
          `Cannot decline a job that is ${current.status}`,
        );
      }
      if (current.acceptedAt) {
        return conflict(
          "ALREADY_ACCEPTED",
          "You accepted this job; call the dispatcher to hand it back",
        );
      }

      const updated = await writeJob(tx, current, {
        status: "CREATED",
        assignedRiderId: null,
        assignedAt: null,
        declinedByRiderId: riderId,
      });
      await appendJobEvent(tx, {
        jobId,
        actor,
        type: "JOB_DECLINED",
        payload: { ...(reason && { reason }) },
        clientMutationId,
      });
      return ok(toJob(updated), true);
    },
  );
};

/** The rider's open jobs (ASSIGNED and PICKED_UP), oldest assignment first. */
export const listRiderJobs = async (
  db: Database,
  riderId: string,
): Promise<Job[]> => {
  const rows = await db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.assignedRiderId, riderId),
        inArray(jobs.status, ACTIVE_STATUSES),
      ),
    )
    .orderBy(asc(jobs.assignedAt), asc(jobs.id));
  return rows.map(toJob);
};

/** One of the rider's jobs (any status); undefined if it isn't theirs. */
export const getRiderJob = async (
  db: Database,
  riderId: string,
  jobId: string,
): Promise<Job | undefined> => {
  const [row] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, jobId), eq(jobs.assignedRiderId, riderId)));
  return row && toJob(row);
};
