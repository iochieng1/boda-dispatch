import { randomInt } from "node:crypto";

import {
  ACCEPT_CODE_LENGTH,
  type Job,
  type JobAssignedPushData,
  type RegisterPushTokenInput,
} from "@boda-dispatch/shared";
import { and, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

import { hashRefreshToken } from "../auth/refresh-tokens.js";
import type { Database } from "../db/client.js";
import {
  assignmentNotifications,
  jobs,
  refreshTokens,
  riderPushTokens,
  riders,
} from "../db/schema.js";
import { toJob } from "../jobs/service.js";
import type { PushMessage } from "../push/sender.js";

/** Unambiguous alphabet for SMS accept codes (omits 0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const generateAcceptCode = (length = ACCEPT_CODE_LENGTH): string => {
  let code = "";
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
};

const ACCEPT_CODE_INSERT_ATTEMPTS = 5;

/** Android notification channel for high-priority job assignment alerts. */
export const JOB_ASSIGNED_CHANNEL_ID = "job-assignments";

/**
 * Registers or reassigns a device's push token to `riderId`. Upserting on
 * `token` means if another rider signs in on the same phone, pushes go to the
 * current rider, never the previous one.
 */
export const registerPushToken = async (
  db: Database,
  riderId: string,
  { token, platform }: RegisterPushTokenInput,
) => {
  await db
    .insert(riderPushTokens)
    .values({ riderId, token, platform })
    .onConflictDoUpdate({
      target: riderPushTokens.token,
      set: { riderId, platform, updatedAt: sql`now()` },
    });
};

/** Removes a device's push token for `riderId` (called on logout). */
export const unregisterPushToken = async (
  db: Database,
  riderId: string,
  token: string,
) => {
  await db
    .delete(riderPushTokens)
    .where(
      and(
        eq(riderPushTokens.riderId, riderId),
        eq(riderPushTokens.token, token),
      ),
    );
};

/**
 * Removes a device's push token for the rider who owns `refreshToken` (called
 * on logout, which carries no access token).
 */
export const unregisterPushTokenByRefreshToken = async (
  db: Database,
  refreshToken: string,
  token: string,
) => {
  await db.delete(riderPushTokens).where(
    and(
      eq(riderPushTokens.token, token),
      inArray(
        riderPushTokens.riderId,
        db
          .select({ riderId: refreshTokens.riderId })
          .from(refreshTokens)
          .where(eq(refreshTokens.tokenHash, hashRefreshToken(refreshToken))),
      ),
    ),
  );
};

/**
 * Marks a push notification as acknowledged by the rider's phone so the
 * delayed SMS fallback won't fire. Idempotent. Returns false if the
 * notification doesn't exist or belongs to another rider.
 *
 * `riderId` is null for the unauthenticated receipt the app sends from its
 * background task: the random notification id, delivered only in the push,
 * is the proof, and an ack can do no more than suppress one SMS.
 */
export const ackAssignmentNotification = async (
  db: Database,
  riderId: string | null,
  notificationId: string,
): Promise<boolean> => {
  const [existing] = await db
    .select({ id: assignmentNotifications.id })
    .from(assignmentNotifications)
    .where(
      and(
        eq(assignmentNotifications.id, notificationId),
        riderId === null
          ? undefined
          : eq(assignmentNotifications.riderId, riderId),
      ),
    )
    .limit(1);
  if (!existing) return false;

  await db
    .update(assignmentNotifications)
    .set({
      pushAcknowledgedAt: sql`coalesce(${assignmentNotifications.pushAcknowledgedAt}, now())`,
    })
    .where(eq(assignmentNotifications.id, notificationId));
  return true;
};

/**
 * Cancels any pending SMS fallbacks for `jobId` (called when a job is
 * accepted, declined, unassigned, picked up, cancelled, or reassigned).
 */
export const cancelPendingAssignmentNotifications = async (
  db: Database,
  jobId: string,
) => {
  await db
    .update(assignmentNotifications)
    .set({ cancelledAt: sql`now()` })
    .where(
      and(
        eq(assignmentNotifications.jobId, jobId),
        isNull(assignmentNotifications.smsSentAt),
        isNull(assignmentNotifications.cancelledAt),
      ),
    );
};

/** Formats the SMS fallback body with parcel, pickup, drop-off, and accept link/code. */
export const formatAssignmentSms = (
  job: Pick<Job, "id" | "parcelDescription" | "pickup" | "dropoff">,
  acceptCode: string,
  publicApiUrl?: string,
): string => {
  const link = publicApiUrl
    ? `${publicApiUrl.replace(/\/+$/, "")}/v1/accept/${acceptCode}`
    : `bodadispatch://jobs/${job.id}?code=${acceptCode}`;
  return `New Boda Dispatch job: ${job.parcelDescription}. Pickup: ${job.pickup.address}. Drop-off: ${job.dropoff.address}. Accept: ${link} (code ${acceptCode})`;
};

/**
 * Sends a push notification for a newly assigned job and schedules the SMS
 * fallback. If the rider has no push tokens (or every push fails), the SMS
 * fallback fires right away instead of waiting for the ack timeout.
 */
export const notifyJobAssigned = async (
  app: FastifyInstance,
  job: Job,
  generateCode: () => string = generateAcceptCode,
): Promise<void> => {
  const riderId = job.assignedRiderId;
  if (!riderId || job.status !== "ASSIGNED") return;

  await cancelPendingAssignmentNotifications(app.db, job.id);

  const fallbackSeconds = app.config.PUSH_ACK_FALLBACK_SECONDS;
  let notification: typeof assignmentNotifications.$inferSelect | undefined;
  // Codes are random, so retry with a fresh one on the rare unique collision.
  for (
    let attempt = 0;
    attempt < ACCEPT_CODE_INSERT_ATTEMPTS && !notification;
    attempt++
  ) {
    [notification] = await app.db
      .insert(assignmentNotifications)
      .values({
        jobId: job.id,
        riderId,
        acceptCode: generateCode(),
        smsDueAt: sql`now() + make_interval(secs => ${fallbackSeconds})`,
      })
      .onConflictDoNothing({ target: assignmentNotifications.acceptCode })
      .returning();
  }

  if (!notification) {
    throw new Error("Could not generate a unique SMS accept code");
  }

  const tokens = await app.db
    .select({ id: riderPushTokens.id, token: riderPushTokens.token })
    .from(riderPushTokens)
    .where(eq(riderPushTokens.riderId, riderId));

  let pushSucceeded = false;

  if (tokens.length > 0) {
    const data: JobAssignedPushData = {
      type: "job_assigned",
      jobId: job.id,
      notificationId: notification.id,
    };
    const messages: PushMessage[] = tokens.map((row) => ({
      to: row.token,
      title: "New delivery job",
      body: `${job.parcelDescription} — ${job.pickup.address} → ${job.dropoff.address}`,
      data,
      channelId: JOB_ASSIGNED_CHANNEL_ID,
      sound: "default",
      priority: "high",
    }));

    try {
      const results = await app.push.send(messages);
      const invalidIds: string[] = [];

      results.forEach((result, idx) => {
        if (result.status === "ok") {
          pushSucceeded = true;
        } else if (result.status === "invalid_token") {
          const row = tokens[idx];
          if (row) invalidIds.push(row.id);
        } else {
          app.log.warn(
            { jobId: job.id, riderId, error: result.message },
            "Push send failed for rider token",
          );
        }
      });

      if (invalidIds.length > 0) {
        await app.db
          .delete(riderPushTokens)
          .where(inArray(riderPushTokens.id, invalidIds));
      }
    } catch (err) {
      app.log.error(
        { err, jobId: job.id, riderId },
        "Push provider threw while notifying rider",
      );
    }
  }

  if (pushSucceeded) {
    await app.db
      .update(assignmentNotifications)
      .set({ pushSentAt: sql`now()` })
      .where(eq(assignmentNotifications.id, notification.id));
    return;
  }

  // No push token or every push failed: fall back to SMS immediately.
  await app.db
    .update(assignmentNotifications)
    .set({ smsDueAt: sql`now()` })
    .where(eq(assignmentNotifications.id, notification.id));
  await processDueSmsFallbacks(app);
};

type PendingSms = {
  notificationId: string;
  phone: string;
  job: Job;
  acceptCode: string;
};

const SMS_FALLBACK_BATCH_SIZE = 20;

/**
 * Finds due, unacknowledged assignment notifications and texts each rider
 * once. Claiming runs under `FOR UPDATE SKIP LOCKED` and stamps `smsSentAt`
 * before the network call so multiple server instances or overlapping ticks
 * never send a duplicate SMS. If the provider call fails, the claim is
 * released and the row retried after SMS_FALLBACK_RETRY_SECONDS.
 */
export const processDueSmsFallbacks = async (
  app: FastifyInstance,
): Promise<number> => {
  const toSend = await app.db.transaction(async (tx): Promise<PendingSms[]> => {
    const due = await tx
      .select()
      .from(assignmentNotifications)
      .where(
        and(
          isNull(assignmentNotifications.smsSentAt),
          isNull(assignmentNotifications.pushAcknowledgedAt),
          isNull(assignmentNotifications.cancelledAt),
          lte(assignmentNotifications.smsDueAt, sql`now()`),
        ),
      )
      .orderBy(assignmentNotifications.smsDueAt)
      .limit(SMS_FALLBACK_BATCH_SIZE)
      .for("update", { skipLocked: true });

    const ready: PendingSms[] = [];

    for (const notif of due) {
      const [jobRow] = await tx
        .select()
        .from(jobs)
        .where(eq(jobs.id, notif.jobId))
        .limit(1);
      const [riderRow] = await tx
        .select({ phone: riders.phone })
        .from(riders)
        .where(eq(riders.id, notif.riderId))
        .limit(1);

      const stillRelevant =
        jobRow &&
        riderRow &&
        jobRow.status === "ASSIGNED" &&
        jobRow.assignedRiderId === notif.riderId &&
        jobRow.acceptedAt === null;

      if (!stillRelevant) {
        await tx
          .update(assignmentNotifications)
          .set({ cancelledAt: sql`now()` })
          .where(eq(assignmentNotifications.id, notif.id));
        continue;
      }

      await tx
        .update(assignmentNotifications)
        .set({ smsSentAt: sql`now()` })
        .where(eq(assignmentNotifications.id, notif.id));

      ready.push({
        notificationId: notif.id,
        phone: riderRow.phone,
        job: toJob(jobRow),
        acceptCode: notif.acceptCode,
      });
    }

    return ready;
  });

  for (const item of toSend) {
    const body = formatAssignmentSms(
      item.job,
      item.acceptCode,
      app.config.PUBLIC_API_URL,
    );
    try {
      await app.sms.send(item.phone, body);
    } catch (err) {
      app.log.error(
        { err, notificationId: item.notificationId, jobId: item.job.id },
        "Failed to send SMS fallback for job assignment; will retry",
      );
      // Release the claim so a later poll retries. The retry re-checks that the
      // job is still assigned and unaccepted, so it stops once that changes.
      await app.db
        .update(assignmentNotifications)
        .set({
          smsSentAt: null,
          smsDueAt: sql`now() + make_interval(secs => ${app.config.SMS_FALLBACK_RETRY_SECONDS})`,
        })
        .where(eq(assignmentNotifications.id, item.notificationId));
    }
  }

  return toSend.length;
};

export type AcceptCodeLookup = {
  notificationId: string;
  jobId: string;
  riderId: string;
  job: Job;
};

/** SMS accept codes stop working this long after they were issued. */
export const ACCEPT_CODE_MAX_AGE_HOURS = 24;

/**
 * Looks up an assignment by its SMS accept code. Returns undefined if the code
 * does not exist, is older than ACCEPT_CODE_MAX_AGE_HOURS, has been superseded
 * by a newer assignment notification for the same job, or the job is no
 * longer assigned to that rider.
 */
export const lookupAssignmentByCode = async (
  db: Database,
  code: string,
): Promise<AcceptCodeLookup | undefined> => {
  const normalised = code.trim().toUpperCase();
  const [notif] = await db
    .select()
    .from(assignmentNotifications)
    .where(
      and(
        eq(assignmentNotifications.acceptCode, normalised),
        gt(
          assignmentNotifications.createdAt,
          sql`now() - make_interval(hours => ${ACCEPT_CODE_MAX_AGE_HOURS})`,
        ),
      ),
    )
    .limit(1);
  if (!notif) return undefined;

  // Only the newest notification's code is valid: reassigning a job (even to
  // the same rider) retires every code texted for earlier assignments.
  const [latest] = await db
    .select({ id: assignmentNotifications.id })
    .from(assignmentNotifications)
    .where(eq(assignmentNotifications.jobId, notif.jobId))
    .orderBy(
      desc(assignmentNotifications.createdAt),
      desc(assignmentNotifications.id),
    )
    .limit(1);
  if (latest?.id !== notif.id) return undefined;

  const [jobRow] = await db
    .select()
    .from(jobs)
    .where(eq(jobs.id, notif.jobId))
    .limit(1);
  if (!jobRow || jobRow.assignedRiderId !== notif.riderId) return undefined;

  return {
    notificationId: notif.id,
    jobId: notif.jobId,
    riderId: notif.riderId,
    job: toJob(jobRow),
  };
};
