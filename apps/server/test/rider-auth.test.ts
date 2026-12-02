import { type Rider, riderTokenPairSchema } from "@boda-dispatch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { buildApp } from "../src/app.js";
import {
  buildTestApp,
  createDispatcher,
  createRider,
  FakeSms,
  loginAs,
  loginRider,
  randomPhone,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildApp>>;

describe("rider sign-in", () => {
  let app: App;
  let sms: FakeSms;

  beforeAll(async () => {
    sms = new FakeSms();
    app = await buildTestApp({}, { sms });
  });

  afterAll(async () => {
    await app.close();
  });

  /** Messages sent before the latest code request, by normalised phone. */
  const sentBefore = new Map<string, number>();

  const askCode = (phone: string, ip = "127.0.0.1") => {
    sentBefore.set(`254${phone.slice(-9)}`, sms.sent.length);
    return app.inject({
      method: "POST",
      url: "/v1/rider/auth/code",
      payload: { phone },
      remoteAddress: ip,
    });
  };

  const login = (phone: string, code: string) =>
    app.inject({
      method: "POST",
      url: "/v1/rider/auth/login",
      payload: { phone, code },
    });

  /** The code texted for the latest request (sent after the reply). */
  const codeFor = (phone: string) =>
    sms.codeTo(phone, sentBefore.get(phone) ?? 0);

  /** A code that isn't the one just sent. */
  const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

  it("texts a code to a rider's phone, given in any common format", async () => {
    const rider = await createRider(app);
    const local = `0${rider.phone.slice(3)}`;

    const res = await askCode(local);

    expect(res.statusCode).toBe(202);
    expect(await codeFor(rider.phone)).toMatch(/^\d{6}$/);
  });

  it("answers before the SMS is sent, so timing doesn't reveal riders", async () => {
    const rider = await createRider(app);
    sms.delayMs = 1_000;
    try {
      const started = Date.now();
      const res = await askCode(rider.phone);
      expect(res.statusCode).toBe(202);
      expect(Date.now() - started).toBeLessThan(500);
      expect(await codeFor(rider.phone)).toMatch(/^\d{6}$/);
    } finally {
      sms.delayMs = 0;
    }
  });

  it("answers 202 for a number that isn't a rider's, and texts nothing", async () => {
    const phone = randomPhone();
    const res = await askCode(phone);
    expect(res.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 200));
    expect(sms.lastTo(phone)).toBeUndefined();
  });

  it("answers 202 even when the SMS provider fails", async () => {
    const rider = await createRider(app);
    sms.failNext = true;
    expect((await askCode(rider.phone)).statusCode).toBe(202);
  });

  it("rejects a number that isn't a Kenyan mobile", async () => {
    expect((await askCode("12345")).statusCode).toBe(400);
  });

  it("signs the rider in with the code, once", async () => {
    const rider = await createRider(app, { name: "Achieng" });
    await askCode(rider.phone);
    const code = await codeFor(rider.phone);

    const res = await login(rider.phone, code);

    expect(res.statusCode).toBe(200);
    const tokens = riderTokenPairSchema.parse(res.json());
    expect(tokens.rider).toMatchObject({
      id: rider.id,
      name: "Achieng",
      phone: rider.phone,
    });
    expect((await login(rider.phone, code)).statusCode).toBe(401);
  });

  it("refuses a wrong code, and ends the code after too many misses", async () => {
    const rider = await createRider(app);
    await askCode(rider.phone);
    const code = await codeFor(rider.phone);

    for (let i = 0; i < 5; i++) {
      const res = await login(rider.phone, wrong(code));
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ message: "Wrong or expired code" });
    }
    // RIDER_CODE_MAX_ATTEMPTS (5) misses used it up: the right code fails too.
    expect((await login(rider.phone, code)).statusCode).toBe(401);
  });

  it("only accepts the newest code", async () => {
    const rider = await createRider(app);
    await askCode(rider.phone);
    const first = await codeFor(rider.phone);
    await askCode(rider.phone);
    const second = await codeFor(rider.phone);

    if (first !== second) {
      expect((await login(rider.phone, first)).statusCode).toBe(401);
    }
    expect((await login(rider.phone, second)).statusCode).toBe(200);
  });

  it("expires codes", async () => {
    const shortApp = await buildTestApp(
      { RIDER_CODE_TTL_SECONDS: 30 },
      { sms },
    );
    try {
      const rider = await createRider(shortApp);
      await shortApp.inject({
        method: "POST",
        url: "/v1/rider/auth/code",
        payload: { phone: rider.phone },
      });
      const code = await codeFor(rider.phone);
      // Expire it now rather than waiting.
      const [key] = await shortApp.redis.keys(`*rider-otp:${rider.phone}`);
      await shortApp.redis.pexpire(key!, 1);
      await new Promise((r) => setTimeout(r, 20));

      const res = await shortApp.inject({
        method: "POST",
        url: "/v1/rider/auth/login",
        payload: { phone: rider.phone, code },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await shortApp.close();
    }
  });

  it("limits code requests per phone", async () => {
    const limited = await buildTestApp({ RIDER_CODE_MAX_PER_PHONE: 2 });
    try {
      const rider = await createRider(limited);
      const ask = () =>
        limited.inject({
          method: "POST",
          url: "/v1/rider/auth/code",
          payload: { phone: rider.phone },
        });
      expect((await ask()).statusCode).toBe(202);
      expect((await ask()).statusCode).toBe(202);
      const res = await ask();
      expect(res.statusCode).toBe(429);
      expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });

  describe("tokens", () => {
    let rider: Awaited<ReturnType<typeof createRider>>;
    let tokens: Awaited<ReturnType<typeof loginRider>>;

    beforeAll(async () => {
      rider = await createRider(app);
      tokens = await loginRider(app, rider.phone);
    });

    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

    it("reads the rider's profile", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/v1/rider/me",
        headers: bearer(tokens.access_token),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<Rider>()).toMatchObject({ id: rider.id });
    });

    it("gets 403 from dispatcher routes", async () => {
      for (const url of ["/v1/jobs", "/v1/riders", "/v1/auth/me"]) {
        const res = await app.inject({
          method: "GET",
          url,
          headers: bearer(tokens.access_token),
        });
        expect(res.statusCode, url).toBe(403);
      }
    });

    it("lets a dispatcher's token into no rider route", async () => {
      const dispatcher = await createDispatcher(app);
      const { access_token } = await loginAs(app, dispatcher);
      const res = await app.inject({
        method: "GET",
        url: "/v1/rider/jobs",
        headers: bearer(access_token),
      });
      expect(res.statusCode).toBe(403);
    });

    it("rotates the refresh token, and keeps the kinds apart", async () => {
      const { refresh_token } = await loginRider(app, rider.phone);
      const dispatcher = await createDispatcher(app);
      const dispatcherTokens = await loginAs(app, dispatcher);

      // A rider's refresh token means nothing to the dispatcher endpoint, and
      // the other way round; neither is used up by trying.
      const crossed = await Promise.all([
        app.inject({
          method: "POST",
          url: "/v1/auth/refresh",
          payload: { refresh_token },
        }),
        app.inject({
          method: "POST",
          url: "/v1/rider/auth/refresh",
          payload: { refresh_token: dispatcherTokens.refresh_token },
        }),
      ]);
      expect(crossed.map((r) => r.statusCode)).toEqual([401, 401]);

      const res = await app.inject({
        method: "POST",
        url: "/v1/rider/auth/refresh",
        payload: { refresh_token },
      });
      expect(res.statusCode).toBe(200);
      const next = riderTokenPairSchema.parse(res.json());
      expect(next.rider.id).toBe(rider.id);
      expect(next.refresh_token).not.toBe(refresh_token);

      // Reuse revokes the family, as for dispatchers.
      const reused = await app.inject({
        method: "POST",
        url: "/v1/rider/auth/refresh",
        payload: { refresh_token },
      });
      expect(reused.statusCode).toBe(401);
      const after = await app.inject({
        method: "POST",
        url: "/v1/rider/auth/refresh",
        payload: { refresh_token: next.refresh_token },
      });
      expect(after.statusCode).toBe(401);
    });

    it("logs out", async () => {
      const { refresh_token } = await loginRider(app, rider.phone);
      const out = await app.inject({
        method: "POST",
        url: "/v1/rider/auth/logout",
        payload: { refresh_token },
      });
      expect(out.statusCode).toBe(204);
      const res = await app.inject({
        method: "POST",
        url: "/v1/rider/auth/refresh",
        payload: { refresh_token },
      });
      expect(res.statusCode).toBe(401);
    });
  });
});
