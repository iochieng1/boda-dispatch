import { randomUUID } from "node:crypto";

import type { RiderTokenPair, TokenPair } from "@boda-dispatch/shared";
import { inject } from "vitest";

import { buildApp, type BuildAppOptions } from "../src/app.js";
import { hashPassword } from "../src/auth/password.js";
import { type Config, loadConfig } from "../src/config.js";
import { dispatchers, riders } from "../src/db/schema.js";
import type {
  PushMessage,
  PushSender,
  PushSendResult,
} from "../src/push/sender.js";
import type { SmsSender } from "../src/sms/sender.js";

export const testConfig = (overrides: Partial<Config> = {}): Config => ({
  ...loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: inject("databaseUrl"),
    REDIS_URL: inject("redisUrl"),
    JWT_SECRET: "test-jwt-secret-that-is-at-least-32-chars",
    // Strict by default so reuse detection is tested directly; the grace
    // window has its own tests.
    REFRESH_REUSE_GRACE_SECONDS: "0",
    // Many logins come from 127.0.0.1; the limiter has its own tests.
    LOGIN_MAX_ATTEMPTS_PER_IP: "10000",
    RIDER_MAX_REQUESTS_PER_IP: "10000",
  }),
  ...overrides,
});

/** Records text messages instead of sending them. */
export class FakeSms implements SmsSender {
  sent: { to: string; message: string }[] = [];
  failNext = false;
  /** Makes each send take this long, like a slow provider. */
  delayMs = 0;

  async send(to: string, message: string) {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failNext) {
      this.failNext = false;
      throw new Error("SMS provider down");
    }
    this.sent.push({ to, message });
  }

  /** The newest message to `to`. */
  lastTo(to: string) {
    return this.sent.findLast((m) => m.to === to);
  }

  /**
   * The code in the next message to `to` after `after` messages were sent.
   * Codes are texted after the API has answered, so this waits for it.
   */
  async codeTo(to: string, after: number, timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const message = this.sent.slice(after).findLast((m) => m.to === to);
      const code = /\b(\d{6})\b/.exec(message?.message ?? "")?.[1];
      if (code) return code;
      if (Date.now() > deadline) throw new Error(`No code was texted to ${to}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

/** Records push notifications instead of sending them. */
export class FakePush implements PushSender {
  sent: PushMessage[] = [];
  nextResults: PushSendResult[] | null = null;

  async send(messages: PushMessage[]): Promise<PushSendResult[]> {
    this.sent.push(...messages);
    if (this.nextResults) {
      const results = this.nextResults;
      this.nextResults = null;
      return results;
    }
    return messages.map(() => ({ status: "ok" }));
  }

  /** Waits until at least `count` pushes have been sent (post-reply async). */
  async waitForCount(count: number, timeoutMs = 3_000): Promise<PushMessage[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.sent.length >= count) return this.sent;
      if (Date.now() > deadline) {
        throw new Error(`Expected ${count} push(es), got ${this.sent.length}`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }
}

// Test files share one Redis, so each app gets its own rate-limit keys and
// its own Socket.IO channel: a cross-instance request (fetchSockets) must not
// wait on apps from other files that are starting or closing. Tests of two
// instances working together pass the same `socketChannel` to both.
export const buildTestApp = (
  overrides: Partial<Config> = {},
  options: Omit<BuildAppOptions, "rateLimitPrefix"> = {},
) =>
  buildApp(testConfig(overrides), {
    rateLimitPrefix: `ratelimit:test:${randomUUID()}`,
    socketChannel: `socket.io-test-${randomUUID()}`,
    sms: new FakeSms(),
    push: new FakePush(),
    ...options,
  });

type App = Awaited<ReturnType<typeof buildApp>>;

export const DISPATCHER_PASSWORD = "correct-horse-battery";

/** Inserts a dispatcher with a unique email; returns its id and credentials. */
export const createDispatcher = async (app: App, name = "Jane Wanjiru") => {
  const email = `dispatcher-${randomUUID()}@boda.example`;
  const [row] = await app.db
    .insert(dispatchers)
    .values({
      email,
      name,
      passwordHash: await hashPassword(DISPATCHER_PASSWORD),
    })
    .returning({ id: dispatchers.id });
  return { id: row!.id, email, name, password: DISPATCHER_PASSWORD };
};

/** Logs in through the API and returns the token pair. */
export const loginAs = async (
  app: App,
  credentials: { email: string; password: string },
) => {
  const res = await app.inject({
    method: "POST",
    url: "/v1/auth/login",
    payload: { email: credentials.email, password: credentials.password },
  });
  if (res.statusCode !== 200) {
    throw new Error(`Login failed: ${res.statusCode} ${res.body}`);
  }
  return res.json<TokenPair>();
};

/** A random, valid, normalised Kenyan mobile number. */
export const randomPhone = () =>
  `2547${String(Math.floor(Math.random() * 100_000_000)).padStart(8, "0")}`;

/** Inserts a rider with a unique phone. */
export const createRider = async (
  app: App,
  values: Partial<typeof riders.$inferInsert> = {},
) => {
  const [row] = await app.db
    .insert(riders)
    .values({ name: "Otieno", phone: randomPhone(), ...values })
    .returning();
  return row!;
};

/**
 * Signs a rider in the way the app does: asks for a code, reads it from the
 * fake SMS, and logs in with it.
 */
export const loginRider = async (app: App, phone: string) => {
  const sms = app.sms as FakeSms;
  const before = sms.sent.length;
  const asked = await app.inject({
    method: "POST",
    url: "/v1/rider/auth/code",
    payload: { phone },
  });
  if (asked.statusCode !== 202) {
    throw new Error(`Code request failed: ${asked.statusCode} ${asked.body}`);
  }
  const code = await sms.codeTo(phone, before);
  const res = await app.inject({
    method: "POST",
    url: "/v1/rider/auth/login",
    payload: { phone, code },
  });
  if (res.statusCode !== 200) {
    throw new Error(`Rider login failed: ${res.statusCode} ${res.body}`);
  }
  return res.json<RiderTokenPair>();
};
