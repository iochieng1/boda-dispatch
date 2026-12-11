import type {
  CreateRiderInput,
  Rider,
  RiderStatus,
  UpdateRiderInput,
} from "@boda-dispatch/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import type { Database } from "../db/client.js";
import { refreshTokens, riderPushTokens, riders } from "../db/schema.js";

export type RiderRow = typeof riders.$inferSelect;

export const toRider = (row: RiderRow): Rider => ({
  id: row.id,
  name: row.name,
  phone: row.phone,
  status: row.status,
  createdAt: row.createdAt.toISOString(),
});

const PHONE_UNIQUE = "riders_phone_unique";

/** Whether `err` is the unique violation on riders.phone (searched through causes). */
const isPhoneTaken = (err: unknown): boolean => {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    const { code, constraint_name, cause } = current as {
      code?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (code === "23505" && constraint_name === PHONE_UNIQUE) return true;
    current = cause;
  }
  return false;
};

export const findRider = async (
  db: Database,
  id: string,
): Promise<Rider | undefined> => {
  const [row] = await db.select().from(riders).where(eq(riders.id, id));
  return row && toRider(row);
};

/** `phone` must already be normalised (kenyanPhoneSchema). */
export const findRiderByPhone = async (
  db: Database,
  phone: string,
): Promise<Rider | undefined> => {
  const [row] = await db.select().from(riders).where(eq(riders.phone, phone));
  return row && toRider(row);
};

/** Every rider, by name. */
export const listRiders = async (db: Database): Promise<Rider[]> => {
  const rows = await db
    .select()
    .from(riders)
    .orderBy(asc(sql`lower(${riders.name})`), asc(riders.id));
  return rows.map(toRider);
};

export type SaveRiderResult =
  | { kind: "ok"; rider: Rider; changed: boolean }
  | { kind: "not_found" }
  | { kind: "phone_taken" };

export const createRider = async (
  db: Database,
  input: CreateRiderInput,
): Promise<SaveRiderResult> => {
  try {
    const [row] = await db.insert(riders).values(input).returning();
    return { kind: "ok", rider: toRider(row!), changed: true };
  } catch (err) {
    if (isPhoneTaken(err)) return { kind: "phone_taken" };
    throw err;
  }
};

export const updateRider = async (
  db: Database,
  id: string,
  input: UpdateRiderInput,
): Promise<SaveRiderResult> => {
  const set = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  ) as UpdateRiderInput;
  try {
    return await db.transaction(async (tx): Promise<SaveRiderResult> => {
      const [current] = await tx
        .select()
        .from(riders)
        .where(eq(riders.id, id))
        .for("update");
      if (!current) return { kind: "not_found" };
      const changed = (Object.keys(set) as (keyof UpdateRiderInput)[]).some(
        (key) => set[key] !== current[key],
      );
      if (!changed) return { kind: "ok", rider: toRider(current), changed };
      const [row] = await tx
        .update(riders)
        .set(set)
        .where(eq(riders.id, id))
        .returning();
      // A new number usually means a lost or stolen phone: sign the rider
      // out everywhere and drop old push tokens. Access tokens left expire
      // within 15 minutes.
      if (set.phone !== undefined && set.phone !== current.phone) {
        await tx
          .update(refreshTokens)
          .set({ revokedAt: sql`now()` })
          .where(
            and(eq(refreshTokens.riderId, id), isNull(refreshTokens.revokedAt)),
          );
        await tx.delete(riderPushTokens).where(eq(riderPushTokens.riderId, id));
      }
      return { kind: "ok", rider: toRider(row!), changed };
    });
  } catch (err) {
    if (isPhoneTaken(err)) return { kind: "phone_taken" };
    throw err;
  }
};

/**
 * A rider going on or off call from the app. BUSY is a dispatcher's hold
 * (assignments to the rider are refused), so a rider can't lift it.
 */
export const setOwnStatus = async (
  db: Database,
  id: string,
  status: Exclude<RiderStatus, "BUSY">,
): Promise<SaveRiderResult | { kind: "held_busy"; rider: Rider }> => {
  const [row] = await db
    .update(riders)
    .set({ status })
    .where(
      and(
        eq(riders.id, id),
        sql`${riders.status} <> 'BUSY'`,
        sql`${riders.status} <> ${status}`,
      ),
    )
    .returning();
  if (row) return { kind: "ok", rider: toRider(row), changed: true };
  // Nothing updated: the rider is gone, held BUSY, or already has this
  // status (the app re-sends it on resume; dispatchers needn't hear of it).
  const rider = await findRider(db, id);
  if (!rider) return { kind: "not_found" };
  if (rider.status === "BUSY") return { kind: "held_busy", rider };
  return { kind: "ok", rider, changed: false };
};
