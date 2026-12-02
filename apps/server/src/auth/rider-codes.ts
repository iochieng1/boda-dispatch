import { createHmac, randomInt } from "node:crypto";

import { RIDER_CODE_LENGTH } from "@boda-dispatch/shared";
import type { Redis } from "ioredis";

/**
 * One-time sign-in codes for riders, kept in Redis under the rider's phone:
 * one live code per phone (asking again replaces it), valid for `ttlSeconds`,
 * and gone after it is used or after `maxAttempts` wrong guesses. Only an
 * HMAC of the code is stored, so reading Redis doesn't reveal it.
 */
export type RiderCodes = {
  /** Makes a new code for the phone, replacing any earlier one. */
  issue(phone: string): Promise<string>;
  /** Whether `code` is the phone's live code; a right code is used up. */
  verify(phone: string, code: string): Promise<boolean>;
};

// Atomic check: a right code is deleted at once, so it can't be used twice;
// a wrong one counts against the code, and the last allowed miss deletes it.
const VERIFY_SCRIPT = `
local stored = redis.call("HGET", KEYS[1], "hash")
if not stored then return 0 end
if stored == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return 1
end
local misses = redis.call("HINCRBY", KEYS[1], "misses", 1)
if misses >= tonumber(ARGV[2]) then redis.call("DEL", KEYS[1]) end
return 0
`;

export const createRiderCodes = (options: {
  redis: Redis;
  /** Keys the HMAC; the JWT secret will do. */
  secret: string;
  prefix: string;
  ttlSeconds: number;
  maxAttempts: number;
}): RiderCodes => {
  const { redis, secret, prefix, ttlSeconds, maxAttempts } = options;
  const key = (phone: string) => `${prefix}:${phone}`;
  const hash = (phone: string, code: string) =>
    createHmac("sha256", secret).update(`${phone}:${code}`).digest("hex");

  return {
    async issue(phone) {
      const code = String(randomInt(0, 10 ** RIDER_CODE_LENGTH)).padStart(
        RIDER_CODE_LENGTH,
        "0",
      );
      await redis
        .multi()
        .del(key(phone))
        .hset(key(phone), { hash: hash(phone, code), misses: 0 })
        .expire(key(phone), ttlSeconds)
        .exec();
      return code;
    },

    async verify(phone, code) {
      const ok = await redis.eval(
        VERIFY_SCRIPT,
        1,
        key(phone),
        hash(phone, code),
        maxAttempts,
      );
      return ok === 1;
    },
  };
};
