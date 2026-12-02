import { z } from "zod";

import {
  baseVersionSchema,
  jobSchema,
  jobStatusSchema,
  kenyanPhoneSchema,
  riderStatusSchema,
} from "./jobs.js";

const riderNameSchema = z.string().trim().min(1).max(100);

export const riderSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  /** Normalised: 2547XXXXXXXX / 2541XXXXXXXX. */
  phone: z.string(),
  status: riderStatusSchema,
  createdAt: z.iso.datetime(),
});
export type Rider = z.infer<typeof riderSchema>;

/** POST /v1/riders (dispatchers only). A phone can belong to one rider. */
export const createRiderInputSchema = z
  .object({
    name: riderNameSchema,
    phone: kenyanPhoneSchema,
    status: riderStatusSchema.optional(),
  })
  .strict();
export type CreateRiderInput = z.infer<typeof createRiderInputSchema>;

/** PATCH /v1/riders/:id (dispatchers only). */
export const updateRiderInputSchema = z
  .object({
    name: riderNameSchema.optional(),
    phone: kenyanPhoneSchema.optional(),
    status: riderStatusSchema.optional(),
  })
  .strict()
  .refine((input) => Object.values(input).some((v) => v !== undefined), {
    message: "Nothing to update",
  });
export type UpdateRiderInput = z.infer<typeof updateRiderInputSchema>;

/** GET /v1/riders: every rider, by name. One business has few riders. */
export const riderListSchema = z.object({ riders: z.array(riderSchema) });
export type RiderList = z.infer<typeof riderListSchema>;

/** `409` from POST/PATCH /v1/riders when another rider has the phone. */
export const PHONE_TAKEN = "PHONE_TAKEN";

// --- Rider sign-in ---------------------------------------------------------

/** Digits in a rider's one-time sign-in code. */
export const RIDER_CODE_LENGTH = 6;

/**
 * POST /v1/rider/auth/code. Texts a one-time code to the phone if it belongs
 * to a rider. Always `202`, so the endpoint doesn't reveal who is a rider.
 */
export const requestRiderCodeInputSchema = z
  .object({ phone: kenyanPhoneSchema })
  .strict();
export type RequestRiderCodeInput = z.infer<typeof requestRiderCodeInputSchema>;

/** POST /v1/rider/auth/login. */
export const riderLoginInputSchema = z
  .object({
    phone: kenyanPhoneSchema,
    code: z
      .string()
      .trim()
      .regex(new RegExp(`^\\d{${RIDER_CODE_LENGTH}}$`), "Enter the code"),
  })
  .strict();
export type RiderLoginInput = z.infer<typeof riderLoginInputSchema>;

/** Like the dispatcher's token pair, for a rider (`/v1/rider/auth/*`). */
export const riderTokenPairSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.literal("Bearer"),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1),
  refresh_expires_in: z.number().int().positive(),
  rider: riderSchema,
});
export type RiderTokenPair = z.infer<typeof riderTokenPairSchema>;

// --- What a signed-in rider can do -----------------------------------------

/** Statuses a rider sets themselves: on call or off call. */
export const RIDER_SETTABLE_STATUSES = ["AVAILABLE", "OFFLINE"] as const;

/**
 * PUT /v1/rider/me/status. BUSY is set by dispatchers only, and while a
 * rider is BUSY they can't change their own status (`409 HELD_BUSY`).
 */
export const riderSetStatusInputSchema = z
  .object({ status: z.enum(RIDER_SETTABLE_STATUSES) })
  .strict();
export type RiderSetStatusInput = z.infer<typeof riderSetStatusInputSchema>;

/** Statuses a rider can move their own job to. */
export const RIDER_JOB_STATUSES = ["PICKED_UP", "DELIVERED"] as const;

/**
 * PATCH /v1/rider/jobs/:id: the rider moves their own job on. Same
 * `baseVersion` and `clientMutationId` rules as a dispatcher's edit. Any
 * other status, or another rider's job, gets `403`.
 */
export const riderJobUpdateInputSchema = z
  .object({
    status: jobStatusSchema,
    baseVersion: baseVersionSchema,
    clientMutationId: z.uuid().optional(),
  })
  .strict();
export type RiderJobUpdateInput = z.infer<typeof riderJobUpdateInputSchema>;

/**
 * POST /v1/rider/jobs/:id/accept. Records `acceptedAt`; the job stays
 * ASSIGNED. Accepting again is a no-op.
 */
export const acceptJobInputSchema = z
  .object({ clientMutationId: z.uuid().optional() })
  .strict();
export type AcceptJobInput = z.infer<typeof acceptJobInputSchema>;

/**
 * POST /v1/rider/jobs/:id/decline. Returns the job to CREATED for someone
 * else. Only before the rider accepted it (`409 ALREADY_ACCEPTED` after: they
 * call the dispatcher, who can unassign it).
 */
export const declineJobInputSchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
    clientMutationId: z.uuid().optional(),
  })
  .strict();
export type DeclineJobInput = z.infer<typeof declineJobInputSchema>;

/** GET /v1/rider/jobs: the rider's open jobs (ASSIGNED and PICKED_UP). */
export const riderJobListSchema = z.object({ jobs: z.array(jobSchema) });
export type RiderJobList = z.infer<typeof riderJobListSchema>;
