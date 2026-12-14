import {
  acceptByCodeInputSchema,
  acceptJobInputSchema,
  declineJobInputSchema,
  refreshInputSchema,
  registerPushTokenInputSchema,
  requestRiderCodeInputSchema,
  type Rider,
  riderJobUpdateInputSchema,
  type RiderJobList,
  riderLoginInputSchema,
  riderLogoutInputSchema,
  riderSetStatusInputSchema,
  type RiderTokenPair,
  unregisterPushTokenInputSchema,
} from "@boda-dispatch/shared";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";

import { ACCESS_TOKEN_TTL_SECONDS } from "../auth/authenticate.js";
import {
  issueRefreshToken,
  REFRESH_TOKEN_TTL_SECONDS,
  revokeRefreshTokenFamily,
  rotateRefreshToken,
} from "../auth/refresh-tokens.js";
import {
  acceptJob,
  changeJob,
  declineJob,
  getRiderJob,
  listRiderJobs,
  riderActor,
} from "../jobs/service.js";
import {
  ackAssignmentNotification,
  lookupAssignmentByCode,
  registerPushToken,
  unregisterPushToken,
  unregisterPushTokenByRefreshToken,
} from "../notifications/service.js";
import { publishRider } from "../realtime/publish.js";
import {
  findRider,
  findRiderByPhone,
  setOwnStatus,
} from "../riders/service.js";
import { jobNotFound, jobParamsSchema, sendChangeResult } from "./jobs.js";
import { parseInput } from "./validate.js";

const unauthorized = (reply: FastifyReply, message: string) =>
  reply.code(401).send({ statusCode: 401, error: "Unauthorized", message });

const tooManyAttempts = (reply: FastifyReply, retryAfterSeconds: number) =>
  reply.code(429).header("retry-after", String(retryAfterSeconds)).send({
    statusCode: 429,
    error: "Too Many Requests",
    message: "Too many attempts. Try again later.",
  });

/** Rider sign-in by phone and one-time code: `/v1/rider/auth`. */
const riderAuthRoutes: FastifyPluginAsync = async (app) => {
  const tokenPair = (rider: Rider, refreshToken: string): RiderTokenPair => ({
    access_token: app.jwt.sign({ sub: rider.id, role: "rider" }),
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    refresh_expires_in: REFRESH_TOKEN_TTL_SECONDS,
    rider,
  });

  /** Looks the phone up and, if it is a rider's, texts them a new code. */
  const sendCode = async (phone: string) => {
    const rider = await findRiderByPhone(app.db, phone);
    if (!rider) return;
    const code = await app.riderCodes.issue(rider.phone);
    // Rounded up, so a 30-second code doesn't say "expires in 0 min".
    const minutes = Math.ceil(app.config.RIDER_CODE_TTL_SECONDS / 60);
    await app.sms.send(
      rider.phone,
      `Your Boda Dispatch code is ${code}. It expires in ${minutes} min. Don't share it.`,
    );
  };

  /**
   * Texts a code to the phone if it is a rider's. Always 202 (after the rate
   * limit), so nobody learns which numbers belong to riders. The lookup and
   * the SMS run after the reply: answering only once they finished would
   * let response times tell riders' numbers (an SMS call is slow) apart.
   */
  app.post("/code", async (request, reply) => {
    const body = parseInput(requestRiderCodeInputSchema, request.body, reply);
    if (!body) return reply;

    const limit = await app.riderCodeLimiter(request.ip, body.phone);
    if (!limit.allowed) return tooManyAttempts(reply, limit.retryAfterSeconds);

    await reply.code(202).send({ statusCode: 202, message: "Code sent" });
    sendCode(body.phone).catch((err: unknown) =>
      // The rider can ask again; the caller learns nothing either way.
      request.log.error({ err }, "Failed to send rider sign-in code"),
    );
    return reply;
  });

  app.post("/login", async (request, reply) => {
    const body = parseInput(riderLoginInputSchema, request.body, reply);
    if (!body) return reply;

    const limit = await app.riderLoginLimiter(request.ip, body.phone);
    if (!limit.allowed) return tooManyAttempts(reply, limit.retryAfterSeconds);

    const valid = await app.riderCodes.verify(body.phone, body.code);
    const rider = valid && (await findRiderByPhone(app.db, body.phone));
    if (!rider) return unauthorized(reply, "Wrong or expired code");

    const refreshToken = await issueRefreshToken(app.db, {
      kind: "rider",
      id: rider.id,
    });
    return reply.send(tokenPair(rider, refreshToken));
  });

  app.post("/refresh", async (request, reply) => {
    const body = parseInput(refreshInputSchema, request.body, reply);
    if (!body) return reply;

    const result = await rotateRefreshToken(app.db, body.refresh_token, {
      graceSeconds: app.config.REFRESH_REUSE_GRACE_SECONDS,
      kind: "rider",
    });
    if (!result.ok) {
      if (result.reason === "reused") {
        request.log.warn("Rider refresh token reuse detected; family revoked");
      }
      return unauthorized(reply, "Invalid refresh token");
    }

    const rider = await findRider(app.db, result.owner.id);
    if (!rider) return unauthorized(reply, "Invalid refresh token");
    return reply.send(tokenPair(rider, result.refreshToken));
  });

  app.post("/logout", async (request, reply) => {
    const body = parseInput(riderLogoutInputSchema, request.body, reply);
    if (!body) return reply;
    if (body.push_token) {
      await unregisterPushTokenByRefreshToken(
        app.db,
        body.refresh_token,
        body.push_token,
      );
    }
    await revokeRefreshTokenFamily(app.db, body.refresh_token, "rider");
    return reply.code(204).send();
  });
};

/** What a signed-in rider can see and do: `/v1/rider`. */
const riderAppRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticateRider);

  app.get("/me", async (request) => request.rider);

  /** On call (AVAILABLE) or off call (OFFLINE). */
  app.put("/me/status", async (request, reply) => {
    const body = parseInput(riderSetStatusInputSchema, request.body, reply);
    if (!body) return reply;
    const result = await setOwnStatus(app.db, request.rider.id, body.status);
    if (result.kind === "held_busy") {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        code: "HELD_BUSY",
        message: "A dispatcher marked you busy; ask them to change it",
        rider: result.rider,
      });
    }
    // The rider was authenticated a moment ago; deleted meanwhile is a 401.
    if (result.kind !== "ok") return unauthorized(reply, "Rider not found");
    if (result.changed) publishRider(app, result.rider);
    return result.rider;
  });

  app.put("/me/push-token", async (request, reply) => {
    const body = parseInput(registerPushTokenInputSchema, request.body, reply);
    if (!body) return reply;
    await registerPushToken(app.db, request.rider.id, body);
    return reply.code(204).send();
  });

  app.delete("/me/push-token", async (request, reply) => {
    const body = parseInput(
      unregisterPushTokenInputSchema,
      request.body,
      reply,
    );
    if (!body) return reply;
    await unregisterPushToken(app.db, request.rider.id, body.token);
    return reply.code(204).send();
  });

  app.post("/notifications/:id/ack", async (request, reply) => {
    const params = parseInput(
      z.object({ id: z.uuid() }),
      request.params,
      reply,
      "notification id",
    );
    if (!params) return reply;
    const found = await ackAssignmentNotification(
      app.db,
      request.rider.id,
      params.id,
    );
    if (!found) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Notification not found",
      });
    }
    return { ok: true as const };
  });

  app.post("/jobs/accept-by-code", async (request, reply) => {
    const body = parseInput(acceptByCodeInputSchema, request.body, reply);
    if (!body) return reply;
    const match = await lookupAssignmentByCode(app.db, body.code);
    if (!match || match.riderId !== request.rider.id) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Accept code not found or expired",
      });
    }
    return sendChangeResult(
      app,
      reply,
      await acceptJob(app.db, request.rider.id, match.jobId, {
        clientMutationId: body.clientMutationId,
      }),
    );
  });

  app.get("/jobs", async (request): Promise<RiderJobList> => ({
    jobs: await listRiderJobs(app.db, request.rider.id),
  }));

  app.get("/jobs/:id", async (request, reply) => {
    const params = parseInput(jobParamsSchema, request.params, reply, "job id");
    if (!params) return reply;
    // Another rider's job is "not found": riders don't learn of other jobs.
    return (
      (await getRiderJob(app.db, request.rider.id, params.id)) ??
      jobNotFound(reply)
    );
  });

  app.patch("/jobs/:id", async (request, reply) => {
    const params = parseInput(jobParamsSchema, request.params, reply, "job id");
    if (!params) return reply;
    const body = parseInput(riderJobUpdateInputSchema, request.body, reply);
    if (!body) return reply;
    return sendChangeResult(
      app,
      reply,
      await changeJob(app.db, riderActor(request.rider.id), params.id, body),
    );
  });

  app.post("/jobs/:id/accept", async (request, reply) => {
    const params = parseInput(jobParamsSchema, request.params, reply, "job id");
    if (!params) return reply;
    const body = parseInput(acceptJobInputSchema, request.body ?? {}, reply);
    if (!body) return reply;
    return sendChangeResult(
      app,
      reply,
      await acceptJob(app.db, request.rider.id, params.id, body),
    );
  });

  app.post("/jobs/:id/decline", async (request, reply) => {
    const params = parseInput(jobParamsSchema, request.params, reply, "job id");
    if (!params) return reply;
    const body = parseInput(declineJobInputSchema, request.body ?? {}, reply);
    if (!body) return reply;
    return sendChangeResult(
      app,
      reply,
      await declineJob(app.db, request.rider.id, params.id, body),
    );
  });
};

const riderRoutes: FastifyPluginAsync = async (app) => {
  await app.register(riderAuthRoutes, { prefix: "/auth" });
  await app.register(riderAppRoutes);
};

export default riderRoutes;
