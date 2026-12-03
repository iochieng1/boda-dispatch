import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";

import type { Database } from "../db/client.js";
import { refreshTokens } from "../db/schema.js";

export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Executor = Database | Tx;

/** Who a refresh token belongs to. */
export type TokenOwner = { kind: "dispatcher" | "rider"; id: string };

export type RotateResult =
  | { ok: true; owner: TokenOwner; refreshToken: string }
  | { ok: false; reason: "unknown" | "expired" | "revoked" | "reused" };

/** Only the SHA-256 hash is stored, so a database leak can't be replayed. */
export const hashRefreshToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/**
 * Serialises every rotation and revocation within one family. Without it, a
 * family revocation running alongside a rotation could miss the token the
 * rotation is inserting, and the newest token would survive.
 */
const lockFamily = (tx: Tx, familyId: string) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${familyId}, 0))`,
  );

const revokeFamilyLocked = (tx: Tx, familyId: string) =>
  tx
    .update(refreshTokens)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(refreshTokens.familyId, familyId),
        isNull(refreshTokens.revokedAt),
      ),
    );

const insertToken = async (
  db: Executor,
  owner: TokenOwner,
  familyId: string,
) => {
  // 256 bits of entropy: unguessable, so a fast hash (not argon2) is enough.
  const token = randomBytes(32).toString("base64url");
  await db.insert(refreshTokens).values({
    ...(owner.kind === "dispatcher"
      ? { dispatcherId: owner.id }
      : { riderId: owner.id }),
    familyId,
    tokenHash: hashRefreshToken(token),
    expiresAt: sql`now() + make_interval(secs => ${REFRESH_TOKEN_TTL_SECONDS})`,
  });
  return token;
};

/** Starts a new token family. Called on login. */
export const issueRefreshToken = (db: Database, owner: TokenOwner) =>
  insertToken(db, owner, randomUUID());

/** The token's family, if it exists and belongs to that kind of user. */
const findFamilyId = async (
  tx: Tx,
  tokenHash: string,
  kind: TokenOwner["kind"],
) => {
  const [row] = await tx
    .select({ familyId: refreshTokens.familyId })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.tokenHash, tokenHash),
        kind === "dispatcher"
          ? isNotNull(refreshTokens.dispatcherId)
          : isNotNull(refreshTokens.riderId),
      ),
    )
    .limit(1);
  return row?.familyId;
};

/**
 * Consumes a refresh token and issues its successor in the same family. A
 * token of the other kind (a rider's at the dispatcher endpoint, or the
 * reverse) is "unknown" and left untouched.
 * Presenting a token that was already used means it was copied: the whole
 * family is revoked, including the newest token. The exception is a token
 * used less than `graceSeconds` ago: the client most likely never received
 * the successor, so it gets another one.
 */
export const rotateRefreshToken = (
  db: Database,
  token: string,
  {
    graceSeconds,
    kind = "dispatcher",
  }: { graceSeconds: number; kind?: TokenOwner["kind"] },
): Promise<RotateResult> =>
  db.transaction(async (tx) => {
    const tokenHash = hashRefreshToken(token);
    const familyId = await findFamilyId(tx, tokenHash, kind);
    if (!familyId) return { ok: false, reason: "unknown" };

    await lockFamily(tx, familyId);

    // Re-read under the lock: a concurrent request may have just used it.
    const [row] = await tx
      .select({
        dispatcherId: refreshTokens.dispatcherId,
        riderId: refreshTokens.riderId,
        expired: sql<boolean>`${refreshTokens.expiresAt} <= now()`,
        usedAt: refreshTokens.usedAt,
        // clock_timestamp(), not now(): now() is when this transaction
        // began, which can be before a concurrent refresh marked the token
        // used, making a fresh reuse look like it happened "in the future".
        usedWithinGrace: sql<boolean>`${graceSeconds} > 0 and ${refreshTokens.usedAt} > clock_timestamp() - make_interval(secs => ${graceSeconds})`,
        revokedAt: refreshTokens.revokedAt,
      })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash));

    if (!row) return { ok: false, reason: "unknown" };
    if (row.revokedAt) return { ok: false, reason: "revoked" };
    if (row.expired) return { ok: false, reason: "expired" };
    // The check constraint guarantees exactly one of them is set.
    const owner: TokenOwner = row.dispatcherId
      ? { kind: "dispatcher", id: row.dispatcherId }
      : { kind: "rider", id: row.riderId! };
    if (row.usedAt) {
      if (row.usedWithinGrace) {
        const refreshToken = await insertToken(tx, owner, familyId);
        return { ok: true, owner, refreshToken };
      }
      await revokeFamilyLocked(tx, familyId);
      return { ok: false, reason: "reused" };
    }

    await tx
      .update(refreshTokens)
      .set({ usedAt: sql`now()` })
      .where(eq(refreshTokens.tokenHash, tokenHash));

    const refreshToken = await insertToken(tx, owner, familyId);
    return { ok: true, owner, refreshToken };
  });

/**
 * Revokes the family the token belongs to. Unknown tokens, and tokens of the
 * other kind of user, are a no-op.
 */
export const revokeRefreshTokenFamily = (
  db: Database,
  token: string,
  kind: TokenOwner["kind"] = "dispatcher",
) =>
  db.transaction(async (tx) => {
    const familyId = await findFamilyId(tx, hashRefreshToken(token), kind);
    if (!familyId) return;
    await lockFamily(tx, familyId);
    await revokeFamilyLocked(tx, familyId);
  });

/**
 * Deletes tokens past their expiry. Only expired rows go: a used but
 * unexpired row must stay, or presenting it again would look "unknown"
 * instead of revoking its family. Returns the number deleted.
 */
export const purgeExpiredRefreshTokens = async (db: Database) => {
  const deleted = await db
    .delete(refreshTokens)
    .where(lt(refreshTokens.expiresAt, sql`now()`))
    .returning({ id: refreshTokens.id });
  return deleted.length;
};
