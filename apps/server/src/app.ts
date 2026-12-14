import fastifyJwt from "@fastify/jwt";
import Fastify from "fastify";
import { Redis } from "ioredis";

import {
  ACCESS_TOKEN_TTL_SECONDS,
  authenticate,
  authenticateRider,
} from "./auth/authenticate.js";
import { createLoginLimiter, type LoginLimiter } from "./auth/login-limit.js";
import { prepareDummyHash } from "./auth/password.js";
import { purgeExpiredRefreshTokens } from "./auth/refresh-tokens.js";
import { createRiderCodes, type RiderCodes } from "./auth/rider-codes.js";
import type { Config } from "./config.js";
import { createDb, type Database } from "./db/client.js";
import { processDueSmsFallbacks } from "./notifications/service.js";
import { createPushSender, type PushSender } from "./push/sender.js";
import { attachSocketServer, type SocketServer } from "./realtime/socket.js";
import acceptRoutes from "./routes/accept.js";
import notificationRoutes from "./routes/notifications.js";
import authRoutes from "./routes/auth.js";
import healthRoutes from "./routes/health.js";
import jobRoutes from "./routes/jobs.js";
import riderRoutes from "./routes/rider.js";
import riderAdminRoutes from "./routes/riders.js";
import { createSmsSender, type SmsSender } from "./sms/sender.js";

const REFRESH_TOKEN_PURGE_INTERVAL_MS = 60 * 60 * 1000;

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    db: Database;
    redis: Redis;
    io: SocketServer;
    loginLimiter: LoginLimiter;
    /** Rider sign-in code requests, per IP and per phone. */
    riderCodeLimiter: LoginLimiter;
    /** Rider sign-in attempts, per IP and per phone. */
    riderLoginLimiter: LoginLimiter;
    /** Public SMS accept link attempts, per IP and per code. */
    smsAcceptLimiter: LoginLimiter;
    riderCodes: RiderCodes;
    sms: SmsSender;
    push: PushSender;
    /** Runs a post-reply background task and drains it before shutdown. */
    runBackground: (task: Promise<unknown>, errorMessage: string) => void;
  }
}

export type BuildAppOptions = {
  /**
   * Redis key prefix for login rate limits and rider codes; tests give each
   * app its own.
   */
  rateLimitPrefix?: string;
  /** Replaces the configured SMS provider (tests capture messages). */
  sms?: SmsSender;
  /** Replaces the configured push provider (tests capture pushes). */
  push?: PushSender;
  /**
   * Socket.IO adapter channel in Redis. Instances on the same channel relay
   * events to each other (production: all of them); tests keep apart.
   */
  socketChannel?: string;
};

export const buildApp = async (
  config: Config,
  {
    rateLimitPrefix = "ratelimit:login",
    sms,
    push,
    socketChannel,
  }: BuildAppOptions = {},
) => {
  const app = Fastify({
    trustProxy: config.TRUST_PROXY,
    logger: {
      level: config.LOG_LEVEL,
      transport:
        config.NODE_ENV === "development"
          ? { target: "pino-pretty" }
          : undefined,
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
  });

  // A POST whose body is optional (cancel, accept, decline) may arrive as
  // "Content-Type: application/json" with no body, which Fastify's parser
  // refuses. Treat it as no body; anything else goes to the default parser,
  // with its prototype-poisoning checks.
  const jsonParser = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (request, body, done) => {
      const text = body.toString();
      if (text === "") {
        done(null, undefined);
        return;
      }
      jsonParser(request, text, done);
    },
  );

  const { db, sql } = createDb(config.DATABASE_URL);
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  redis.on("error", (err) => app.log.error({ err }, "Redis error"));

  app.decorate("config", config);
  app.decorate("db", db);
  app.decorate("redis", redis);
  app.decorate(
    "loginLimiter",
    createLoginLimiter({
      redis,
      log: app.log,
      prefix: rateLimitPrefix,
      maxPerIp: config.LOGIN_MAX_ATTEMPTS_PER_IP,
      maxPerEmail: config.LOGIN_MAX_ATTEMPTS_PER_EMAIL,
      windowSeconds: config.LOGIN_RATE_WINDOW_SECONDS,
    }),
  );
  app.decorate(
    "riderCodeLimiter",
    createLoginLimiter({
      redis,
      log: app.log,
      prefix: `${rateLimitPrefix}:rider-code`,
      maxPerIp: config.RIDER_MAX_REQUESTS_PER_IP,
      maxPerEmail: config.RIDER_CODE_MAX_PER_PHONE,
      windowSeconds: config.LOGIN_RATE_WINDOW_SECONDS,
    }),
  );
  app.decorate(
    "riderLoginLimiter",
    createLoginLimiter({
      redis,
      log: app.log,
      prefix: `${rateLimitPrefix}:rider-login`,
      maxPerIp: config.RIDER_MAX_REQUESTS_PER_IP,
      maxPerEmail: config.LOGIN_MAX_ATTEMPTS_PER_EMAIL,
      windowSeconds: config.LOGIN_RATE_WINDOW_SECONDS,
    }),
  );
  app.decorate(
    "smsAcceptLimiter",
    createLoginLimiter({
      redis,
      log: app.log,
      prefix: `${rateLimitPrefix}:sms-accept`,
      maxPerIp: config.RIDER_MAX_REQUESTS_PER_IP,
      maxPerEmail: config.LOGIN_MAX_ATTEMPTS_PER_EMAIL,
      windowSeconds: config.LOGIN_RATE_WINDOW_SECONDS,
    }),
  );
  app.decorate(
    "riderCodes",
    createRiderCodes({
      redis,
      secret: config.JWT_SECRET,
      prefix: `${rateLimitPrefix}:rider-otp`,
      ttlSeconds: config.RIDER_CODE_TTL_SECONDS,
      maxAttempts: config.RIDER_CODE_MAX_ATTEMPTS,
    }),
  );
  app.decorate("sms", sms ?? createSmsSender(config, app.log));
  app.decorate("push", push ?? createPushSender(config, app.log));

  const backgroundTasks = new Set<Promise<unknown>>();
  let closing = false;
  app.decorate(
    "runBackground",
    (task: Promise<unknown>, errorMessage: string) => {
      const tracked = task
        .catch((err: unknown) => {
          if (!closing) app.log.error({ err }, errorMessage);
        })
        .finally(() => {
          backgroundTasks.delete(tracked);
        });
      backgroundTasks.add(tracked);
    },
  );
  if (
    !sms &&
    config.SMS_PROVIDER === "console" &&
    config.NODE_ENV === "production"
  ) {
    app.log.warn(
      "SMS_PROVIDER=console: rider sign-in codes are only logged, so riders can't sign in",
    );
  }
  if (
    !push &&
    config.PUSH_PROVIDER === "console" &&
    config.NODE_ENV === "production"
  ) {
    app.log.warn(
      "PUSH_PROVIDER=console: job assignment pushes are only logged",
    );
  }

  await app.register(fastifyJwt, {
    secret: config.JWT_SECRET,
    // @fastify/jwt treats a numeric expiresIn as seconds.
    sign: { algorithm: "HS256", expiresIn: ACCESS_TOKEN_TTL_SECONDS },
    verify: { algorithms: ["HS256"] },
  });
  app.decorateRequest("dispatcher");
  app.decorateRequest("rider");
  app.decorate("authenticate", authenticate);
  app.decorate("authenticateRider", authenticateRider);

  app.decorate("io", attachSocketServer(app, redis, socketChannel));

  // Expired tokens are already rejected; this just keeps the table small.
  const purgeTimer = setInterval(() => {
    purgeExpiredRefreshTokens(db).then(
      (count) =>
        count > 0 && app.log.info({ count }, "Purged expired refresh tokens"),
      (err: unknown) =>
        app.log.error({ err }, "Failed to purge expired refresh tokens"),
    );
  }, REFRESH_TOKEN_PURGE_INTERVAL_MS);
  purgeTimer.unref();

  // Poll for unacknowledged job-assignment pushes whose SMS fallback is due.
  let fallbackRunning = false;
  const fallbackTimer = setInterval(() => {
    if (fallbackRunning || closing) return;
    fallbackRunning = true;
    app.runBackground(
      processDueSmsFallbacks(app).finally(() => {
        fallbackRunning = false;
      }),
      "Failed to process SMS fallbacks",
    );
  }, config.SMS_FALLBACK_POLL_INTERVAL_MS);
  fallbackTimer.unref();

  app.addHook("onClose", async () => {
    closing = true;
    clearInterval(purgeTimer);
    clearInterval(fallbackTimer);
    await Promise.allSettled([...backgroundTasks]);
    await Promise.allSettled([sql.end(), redis.quit()]);
  });

  await prepareDummyHash();

  await app.register(healthRoutes);
  await app.register(authRoutes, { prefix: "/v1/auth" });
  await app.register(jobRoutes, { prefix: "/v1/jobs" });
  await app.register(riderAdminRoutes, { prefix: "/v1/riders" });
  await app.register(riderRoutes, { prefix: "/v1/rider" });
  await app.register(acceptRoutes, { prefix: "/v1/accept" });
  await app.register(notificationRoutes, { prefix: "/v1/notifications" });

  return app;
};
