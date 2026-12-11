import {
  ACTOR_TYPES,
  JOB_STATUSES,
  RIDER_STATUSES,
} from "@boda-dispatch/shared";
import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// 6 decimal places is ~11 cm of precision: plenty for a doorstep.
const latitude = (name: string) =>
  numeric(name, { precision: 8, scale: 6, mode: "number" }).notNull();
const longitude = (name: string) =>
  numeric(name, { precision: 9, scale: 6, mode: "number" }).notNull();

export const riderStatus = pgEnum("rider_status", RIDER_STATUSES);
export const jobStatus = pgEnum("job_status", JOB_STATUSES);
export const actorType = pgEnum("actor_type", ACTOR_TYPES);

export const riders = pgTable(
  "riders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    // Normalised to 2547XXXXXXXX / 2541XXXXXXXX (see kenyanPhoneSchema).
    phone: text("phone").notNull().unique(),
    status: riderStatus("status").notNull().default("OFFLINE"),
    // Updated on every heartbeat; drives presence and "stale rider" detection.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("riders_status_idx").on(t.status)],
);

export const dispatchers = pgTable(
  "dispatchers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("dispatchers_email_lower_idx").on(sql`lower(${t.email})`),
  ],
);

/**
 * Rotating refresh tokens. Each login starts a family; every refresh marks the
 * presented token used and issues its successor in the same family. Presenting
 * a used token means it was copied, so the whole family is revoked. A token
 * belongs to a dispatcher or to a rider, never both.
 */
export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    dispatcherId: uuid("dispatcher_id").references(() => dispatchers.id, {
      onDelete: "cascade",
    }),
    riderId: uuid("rider_id").references(() => riders.id, {
      onDelete: "cascade",
    }),
    familyId: uuid("family_id").notNull(),
    // SHA-256 of the token: a database leak can't be replayed.
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("refresh_tokens_family_idx").on(t.familyId),
    index("refresh_tokens_dispatcher_idx").on(t.dispatcherId),
    index("refresh_tokens_rider_idx")
      .on(t.riderId)
      .where(sql`${t.riderId} is not null`),
    check(
      "refresh_tokens_one_owner",
      sql`num_nonnulls(${t.dispatcherId}, ${t.riderId}) = 1`,
    ),
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pickupAddress: text("pickup_address").notNull(),
    pickupLat: latitude("pickup_lat"),
    pickupLng: longitude("pickup_lng"),
    dropoffAddress: text("dropoff_address").notNull(),
    dropoffLat: latitude("dropoff_lat"),
    dropoffLng: longitude("dropoff_lng"),
    parcelDescription: text("parcel_description").notNull(),
    status: jobStatus("status").notNull().default("CREATED"),
    assignedRiderId: uuid("assigned_rider_id").references(() => riders.id),
    // When the current rider was assigned and when they accepted; both null
    // while nobody is assigned. The board flags a job not accepted in time.
    assignedAt: timestamp("assigned_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    // Who last declined it, so the board can say so until it is reassigned.
    declinedByRiderId: uuid("declined_by_rider_id").references(() => riders.id),
    /**
     * Optimistic concurrency control. Every write is a compare-and-swap:
     *
     *   UPDATE jobs SET ..., version = version + 1
     *   WHERE id = $id AND version = $baseVersion
     *
     * If two dispatchers (or a dispatcher and a rider coming back online) edit
     * the same job, exactly one update matches; the other affects zero rows and
     * the API answers 409 with the current job so the client can rebase its
     * change instead of silently overwriting someone else's.
     */
    version: integer("version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => dispatchers.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("jobs_version_positive", sql`${t.version} >= 1`),
    check(
      "jobs_pickup_coords_valid",
      sql`${t.pickupLat} between -90 and 90 and ${t.pickupLng} between -180 and 180`,
    ),
    check(
      "jobs_dropoff_coords_valid",
      sql`${t.dropoffLat} between -90 and 90 and ${t.dropoffLng} between -180 and 180`,
    ),
    // A job that is in a rider's hands must say whose.
    check(
      "jobs_rider_required_when_active",
      sql`${t.status} not in ('ASSIGNED', 'PICKED_UP', 'DELIVERED') or ${t.assignedRiderId} is not null`,
    ),
    // A new job waiting for a rider has none.
    check(
      "jobs_no_rider_when_created",
      sql`${t.status} <> 'CREATED' or ${t.assignedRiderId} is null`,
    ),
    // The live board: open jobs, newest first.
    index("jobs_status_created_idx").on(t.status, t.createdAt),
    index("jobs_assigned_rider_idx")
      .on(t.assignedRiderId)
      .where(sql`${t.assignedRiderId} is not null`),
  ],
);

// Append-only audit trail of everything that happened to a job.
export const jobEvents = pgTable(
  "job_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    actorType: actorType("actor_type").notNull(),
    // Dispatcher or rider id; null for SYSTEM events.
    actorId: uuid("actor_id"),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    /**
     * Client-generated id (UUID) of the mutation that produced this event.
     * Riders on patchy mobile data queue mutations offline and replay them when
     * they reconnect; a replay may arrive twice (retry after a lost ack). The
     * unique index makes the event insert the dedupe point: a duplicate fails
     * with a unique violation and the server returns the original result
     * instead of applying the change again. Null for server-originated events
     * (Postgres treats NULLs as distinct, so they never collide).
     */
    clientMutationId: text("client_mutation_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("job_events_job_idx").on(t.jobId, t.id),
    uniqueIndex("job_events_client_mutation_id_idx").on(t.clientMutationId),
  ],
);

/**
 * Push notification tokens registered by riders' devices (Expo Push / FCM).
 * One rider may have more than one device; a token belongs to whichever rider
 * most recently registered it (e.g. a handed-down phone).
 */
export const riderPushTokens = pgTable(
  "rider_push_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    riderId: uuid("rider_id")
      .notNull()
      .references(() => riders.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    platform: text("platform").notNull().default("android"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("rider_push_tokens_rider_idx").on(t.riderId)],
);

/**
 * Tracks push delivery and one-time SMS fallback for each job assignment.
 *
 * When a job is assigned, a row is inserted with `smsDueAt` set to now +
 * PUSH_ACK_FALLBACK_SECONDS (or now if the rider has no push token or push
 * fails). If the rider's app acknowledges the push (`pushAcknowledgedAt`) or
 * the job is accepted/declined/unassigned/closed (`cancelledAt`) before
 * `smsDueAt`, no SMS is sent. Otherwise the fallback worker claims the row
 * under `FOR UPDATE SKIP LOCKED`, stamps `smsSentAt`, and texts the rider once.
 */
export const assignmentNotifications = pgTable(
  "assignment_notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    riderId: uuid("rider_id")
      .notNull()
      .references(() => riders.id, { onDelete: "cascade" }),
    /** Short code texted in the SMS fallback so the rider can accept via link or code. */
    acceptCode: text("accept_code").notNull().unique(),
    pushSentAt: timestamp("push_sent_at", { withTimezone: true }),
    pushAcknowledgedAt: timestamp("push_acknowledged_at", {
      withTimezone: true,
    }),
    smsDueAt: timestamp("sms_due_at", { withTimezone: true }).notNull(),
    smsSentAt: timestamp("sms_sent_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("assignment_notifications_job_idx").on(t.jobId),
    index("assignment_notifications_due_idx")
      .on(t.smsDueAt)
      .where(
        sql`${t.smsSentAt} is null and ${t.pushAcknowledgedAt} is null and ${t.cancelledAt} is null`,
      ),
  ],
);
