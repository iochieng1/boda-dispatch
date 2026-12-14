import { z } from "zod";

/** Platforms a rider device can register a push token from. */
export const PUSH_PLATFORMS = ["android", "ios"] as const;
export const pushPlatformSchema = z.enum(PUSH_PLATFORMS);
export type PushPlatform = z.infer<typeof pushPlatformSchema>;

/**
 * PUT /v1/rider/me/push-token. Registers (or reassigns) the device's Expo /
 * FCM push token to the signed-in rider so new job assignments wake the phone.
 */
export const registerPushTokenInputSchema = z
  .object({
    token: z.string().trim().min(1).max(255),
    platform: pushPlatformSchema.default("android"),
  })
  .strict();
export type RegisterPushTokenInput = z.infer<
  typeof registerPushTokenInputSchema
>;

/** DELETE /v1/rider/me/push-token. Stops pushes to this device on sign-out. */
export const unregisterPushTokenInputSchema = z
  .object({
    token: z.string().trim().min(1).max(255),
  })
  .strict();
export type UnregisterPushTokenInput = z.infer<
  typeof unregisterPushTokenInputSchema
>;

/**
 * POST /v1/rider/auth/logout. Revokes the refresh token and, when given,
 * removes this device's push token. Needs no access token, so a sign-out made
 * offline can be finished later with only the stored refresh token.
 */
export const riderLogoutInputSchema = z
  .object({
    refresh_token: z.string().min(1).max(128),
    push_token: z.string().trim().min(1).max(255).optional(),
  })
  .strict();
export type RiderLogoutInput = z.infer<typeof riderLogoutInputSchema>;

/**
 * Data payload attached to a job-assigned push notification. Shared by the
 * server (which sends it) and the rider app (which acks `notificationId` and
 * opens `jobId` when tapped).
 */
export const jobAssignedPushDataSchema = z.object({
  type: z.literal("job_assigned"),
  jobId: z.uuid(),
  notificationId: z.uuid(),
});
export type JobAssignedPushData = z.infer<typeof jobAssignedPushDataSchema>;

/** Length of the short accept code texted in an SMS fallback. */
export const ACCEPT_CODE_LENGTH = 8;

/**
 * POST /v1/rider/jobs/accept-by-code. Accepts the job named by an SMS fallback
 * code (case-insensitive).
 */
export const acceptByCodeInputSchema = z
  .object({
    code: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(
        z
          .string()
          .regex(/^[A-Z0-9]{6,16}$/, "Enter the accept code from the SMS"),
      ),
    clientMutationId: z.uuid().optional(),
  })
  .strict();
export type AcceptByCodeInput = z.infer<typeof acceptByCodeInputSchema>;

/** POST /v1/rider/notifications/:id/ack response. */
export const notificationAckResponseSchema = z.object({ ok: z.literal(true) });
export type NotificationAckResponse = z.infer<
  typeof notificationAckResponseSchema
>;
