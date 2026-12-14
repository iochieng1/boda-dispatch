import { z } from "zod";

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().positive().default(4000),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    DATABASE_URL: z.url(),
    REDIS_URL: z.url(),
    // HS256 signing key for access tokens. 32+ characters so it can't be
    // brute-forced; generate one with: openssl rand -base64 48
    JWT_SECRET: z.string().min(32),
    // A refresh token presented again within this many seconds of its first use
    // is a lost response (page reload mid-refresh, flaky network), not theft:
    // it is rotated again instead of revoking the session. 0 disables.
    // Login attempts allowed per window, per client IP and per email. Checked
    // before hashing, so guessing is throttled and argon2 can't be flooded.
    LOGIN_MAX_ATTEMPTS_PER_IP: z.coerce.number().int().positive().default(20),
    LOGIN_MAX_ATTEMPTS_PER_EMAIL: z.coerce
      .number()
      .int()
      .positive()
      .default(10),
    LOGIN_RATE_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
    // Trust X-Forwarded-For for the client IP. Only enable behind a proxy that
    // sets it (e.g. Render); otherwise clients could spoof their IP and dodge
    // the per-IP login limit.
    TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).default(30),
    // Browser origins allowed to open a socket (the dispatcher dashboard).
    CORS_ORIGINS: z
      .string()
      .default("http://localhost:3000")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.url()).min(1)),
    // Who sends text messages (rider sign-in codes). "console" only logs them,
    // for development; production needs a real provider.
    SMS_PROVIDER: z.enum(["console", "africastalking"]).default("console"),
    // Africa's Talking credentials. Username "sandbox" uses their sandbox.
    AFRICASTALKING_USERNAME: z.string().min(1).optional(),
    AFRICASTALKING_API_KEY: z.string().min(1).optional(),
    // Optional registered sender id / short code; omitted, AT picks one.
    AFRICASTALKING_SENDER_ID: z.string().min(1).optional(),
    // Rider sign-in codes: how long one is valid, how many wrong guesses end
    // it, and how many may be requested per phone per LOGIN_RATE_WINDOW_SECONDS
    // (codes cost money and annoy the rider when someone else asks for them).
    RIDER_CODE_TTL_SECONDS: z.coerce.number().int().min(30).default(300),
    RIDER_CODE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
    RIDER_CODE_MAX_PER_PHONE: z.coerce.number().int().positive().default(5),
    // Rider code requests and sign-ins per IP per LOGIN_RATE_WINDOW_SECONDS.
    // Higher than dispatchers' cap: riders are on mobile data, where a
    // carrier puts many phones behind one public address (CGNAT), and the
    // per-phone limits already stop guessing.
    RIDER_MAX_REQUESTS_PER_IP: z.coerce.number().int().positive().default(300),
    // Who sends push notifications when a job is assigned. "console" only logs
    // them (development); "expo" posts to the Expo Push Service (FCM / APNs).
    PUSH_PROVIDER: z.enum(["console", "expo"]).default("console"),
    // Optional Expo access token for Enhanced Push Security.
    EXPO_ACCESS_TOKEN: z.string().min(1).optional(),
    // Seconds to wait for a rider's phone to acknowledge a job push before
    // falling back to SMS.
    PUSH_ACK_FALLBACK_SECONDS: z.coerce.number().int().min(1).default(60),
    // Seconds to wait before retrying a fallback SMS the provider failed to send.
    SMS_FALLBACK_RETRY_SECONDS: z.coerce.number().int().min(1).default(30),
    // How often the server checks for overdue unacknowledged pushes to text.
    SMS_FALLBACK_POLL_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(50)
      .default(5000),
    // Public base URL of this API server (e.g. https://api.example.com). When
    // set, fallback SMSes include an HTTPS link to accept the job; otherwise
    // they include a bodadispatch:// deep link.
    PUBLIC_API_URL: z.url().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SMS_PROVIDER === "africastalking") {
      for (const key of [
        "AFRICASTALKING_USERNAME",
        "AFRICASTALKING_API_KEY",
      ] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Required when SMS_PROVIDER=africastalking",
          });
        }
      }
    }
  });

export type Config = z.infer<typeof envSchema>;

/** Parses and validates environment variables, failing fast on bad config. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const result = envSchema.safeParse(env);

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  return result.data;
};
