import {
  type Job,
  jobAssignedPushDataSchema,
  type Rider,
} from "@boda-dispatch/shared";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { buildApp } from "../src/app.js";
import { assignmentNotifications, riderPushTokens } from "../src/db/schema.js";
import {
  notifyJobAssigned,
  processDueSmsFallbacks,
} from "../src/notifications/service.js";
import { expoPushSender } from "../src/push/sender.js";
import {
  buildTestApp,
  createDispatcher,
  createRider,
  FakePush,
  FakeSms,
  loginAs,
  loginRider,
  randomPhone,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const newJob = {
  pickup: { address: "Kenyatta Ave, Nairobi", lat: -1.2864, lng: 36.8172 },
  dropoff: { address: "Westlands, Nairobi", lat: -1.2676, lng: 36.8108 },
  parcelDescription: "Medical lab samples",
};

const waitForSmsTo = async (
  sms: FakeSms,
  phone: string,
  afterIndex: number,
  timeoutMs = 4_000,
) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = sms.sent.slice(afterIndex).find((m) => m.to === phone);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(`Expected SMS to ${phone}, none received`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe("expoPushSender", () => {
  it("sends valid Expo tokens, flags DeviceNotRegistered, and skips bad tokens", async () => {
    let capturedHeaders: Record<string, string> | undefined;
    let capturedBody: unknown;

    const sender = expoPushSender({
      accessToken: "expo-secret-token",
      fetch: (async (_url, init) => {
        capturedHeaders = init?.headers as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            data: [
              { status: "ok", id: "ticket-1" },
              {
                status: "error",
                message: "Not registered",
                details: { error: "DeviceNotRegistered" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const results = await sender.send([
      {
        to: "ExponentPushToken[valid1]",
        title: "New job",
        body: "Parcel",
        data: { jobId: "1" },
      },
      {
        to: "not-an-expo-token",
        title: "New job",
        body: "Parcel",
        data: { jobId: "1" },
      },
      {
        to: "ExpoPushToken[stale2]",
        title: "New job",
        body: "Parcel",
        data: { jobId: "1" },
      },
    ]);

    expect(capturedHeaders?.authorization).toBe("Bearer expo-secret-token");
    expect(Array.isArray(capturedBody)).toBe(true);
    expect((capturedBody as unknown[]).length).toBe(2);
    expect(results).toEqual([
      { status: "ok", ticketId: "ticket-1" },
      { status: "invalid_token", message: "Not a valid Expo push token" },
      { status: "invalid_token", message: "Not registered" },
    ]);
  });
});

describe("job assignment push notifications and SMS fallback", () => {
  let app: App;
  let sms: FakeSms;
  let push: FakePush;
  let dispatcherAuth: { authorization: string };

  type SignedIn = { rider: Rider; auth: { authorization: string } };

  const signInRider = async (): Promise<SignedIn> => {
    const row = await createRider(app);
    const tokens = await loginRider(app, row.phone);
    return {
      rider: tokens.rider,
      auth: { authorization: `Bearer ${tokens.access_token}` },
    };
  };

  const assignNewJob = async (riderId: string): Promise<Job> => {
    const created = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      payload: newJob,
      headers: dispatcherAuth,
    });
    expect(created.statusCode).toBe(201);
    const job = created.json<Job>();

    const assigned = await app.inject({
      method: "PATCH",
      url: `/v1/jobs/${job.id}`,
      payload: {
        baseVersion: job.version,
        status: "ASSIGNED",
        assignedRiderId: riderId,
      },
      headers: dispatcherAuth,
    });
    expect(assigned.statusCode).toBe(200);
    return assigned.json<Job>();
  };

  beforeAll(async () => {
    sms = new FakeSms();
    push = new FakePush();
    app = await buildTestApp(
      {
        PUSH_ACK_FALLBACK_SECONDS: 1,
        SMS_FALLBACK_RETRY_SECONDS: 1,
        SMS_FALLBACK_POLL_INTERVAL_MS: 80,
        PUBLIC_API_URL: "https://dispatch.example.com",
      },
      { sms, push },
    );
    const dispatcher = await createDispatcher(app);
    const tokens = await loginAs(app, dispatcher);
    dispatcherAuth = { authorization: `Bearer ${tokens.access_token}` };
  });

  afterAll(async () => {
    await app.close();
  });

  it("sends a push notification and skips SMS when the rider acknowledges it", async () => {
    const rider = await signInRider();
    const token = `ExponentPushToken[ack-${rider.rider.id}]`;

    const reg = await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token, platform: "android" },
      headers: rider.auth,
    });
    expect(reg.statusCode).toBe(204);

    const pushesBefore = push.sent.length;
    const smsBefore = sms.sent.length;
    const job = await assignNewJob(rider.rider.id);

    await push.waitForCount(pushesBefore + 1);
    const sentPush = push.sent[pushesBefore]!;
    expect(sentPush.to).toBe(token);
    expect(sentPush.channelId).toBe("job-assignments");
    const data = jobAssignedPushDataSchema.parse(sentPush.data);
    expect(data.jobId).toBe(job.id);

    // Rider app acknowledges the push right away.
    const ack = await app.inject({
      method: "POST",
      url: `/v1/rider/notifications/${data.notificationId}/ack`,
      headers: rider.auth,
    });
    expect(ack.statusCode).toBe(200);
    expect(ack.json()).toEqual({ ok: true });

    // Wait past PUSH_ACK_FALLBACK_SECONDS; no SMS should be sent.
    await new Promise((r) => setTimeout(r, 1_250));
    await processDueSmsFallbacks(app);
    const smsToRider = sms.sent
      .slice(smsBefore)
      .filter((m) => m.to === rider.rider.phone);
    expect(smsToRider).toHaveLength(0);
  });

  it("accepts a push receipt without an access token and skips SMS", async () => {
    const rider = await signInRider();
    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token: `ExponentPushToken[bg-${rider.rider.id}]` },
      headers: rider.auth,
    });

    const pushesBefore = push.sent.length;
    const smsBefore = sms.sent.length;
    await assignNewJob(rider.rider.id);
    await push.waitForCount(pushesBefore + 1);
    const data = jobAssignedPushDataSchema.parse(push.sent[pushesBefore]!.data);

    const unknown = await app.inject({
      method: "POST",
      url: `/v1/notifications/${randomUUID()}/ack`,
    });
    expect(unknown.statusCode).toBe(404);

    const ack = await app.inject({
      method: "POST",
      url: `/v1/notifications/${data.notificationId}/ack`,
    });
    expect(ack.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 1_250));
    await processDueSmsFallbacks(app);
    expect(
      sms.sent.slice(smsBefore).filter((m) => m.to === rider.rider.phone),
    ).toHaveLength(0);
  });

  it("sends one SMS fallback after the configured delay when a push is unacknowledged", async () => {
    const rider = await signInRider();
    const token = `ExponentPushToken[noack-${rider.rider.id}]`;

    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token, platform: "android" },
      headers: rider.auth,
    });

    const pushesBefore = push.sent.length;
    const smsBefore = sms.sent.length;
    const assignedAt = Date.now();
    await assignNewJob(rider.rider.id);

    await push.waitForCount(pushesBefore + 1);
    // Immediately after assignment, no SMS yet (waiting for PUSH_ACK_FALLBACK_SECONDS).
    expect(
      sms.sent.slice(smsBefore).filter((m) => m.to === rider.rider.phone),
    ).toHaveLength(0);

    // After the 1s delay, the SMS fallback arrives once with job details + link/code.
    const fallbackSms = await waitForSmsTo(sms, rider.rider.phone, smsBefore);
    expect(Date.now() - assignedAt).toBeGreaterThanOrEqual(800);
    expect(fallbackSms.message).toContain(newJob.parcelDescription);
    expect(fallbackSms.message).toContain(newJob.pickup.address);
    expect(fallbackSms.message).toContain(newJob.dropoff.address);
    expect(fallbackSms.message).toContain(
      "https://dispatch.example.com/v1/accept/",
    );

    // Polling again must NOT send a second SMS.
    await new Promise((r) => setTimeout(r, 300));
    await processDueSmsFallbacks(app);
    const allSms = sms.sent
      .slice(smsBefore)
      .filter((m) => m.to === rider.rider.phone);
    expect(allSms).toHaveLength(1);
  });

  it("texts immediately when the rider has no push token and lets them accept via link or code", async () => {
    const rider = await signInRider();
    const smsBefore = sms.sent.length;
    const job = await assignNewJob(rider.rider.id);

    const fallbackSms = await waitForSmsTo(sms, rider.rider.phone, smsBefore);
    const codeMatch = /\(code ([A-Z0-9]{6,16})\)/.exec(fallbackSms.message);
    expect(codeMatch?.[1]).toBeTruthy();
    const code = codeMatch![1]!;

    // GET renders confirmation without accepting (safe against SMS link previewers).
    const preview = await app.inject({
      method: "GET",
      url: `/v1/accept/${code}`,
      headers: { accept: "text/html" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toContain(newJob.parcelDescription);
    expect(preview.body).toContain("Accept Job");

    const beforeAccept = await app.inject({
      method: "GET",
      url: `/v1/rider/jobs/${job.id}`,
      headers: rider.auth,
    });
    expect(beforeAccept.json<Job>().acceptedAt).toBeNull();

    // POST accepts the job (HTML form submit content-type).
    const accepted = await app.inject({
      method: "POST",
      url: `/v1/accept/${code}`,
      headers: {
        accept: "text/html",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "",
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.body).toContain("Job accepted");

    const afterAccept = await app.inject({
      method: "GET",
      url: `/v1/rider/jobs/${job.id}`,
      headers: rider.auth,
    });
    expect(afterAccept.json<Job>().acceptedAt).not.toBeNull();
  });

  it("retries the SMS fallback when the provider fails to send", async () => {
    const rider = await signInRider();
    const smsBefore = sms.sent.length;
    sms.failNext = true;
    await assignNewJob(rider.rider.id);

    // The first attempt fails; a later poll retries after SMS_FALLBACK_RETRY_SECONDS.
    const retried = await waitForSmsTo(sms, rider.rider.phone, smsBefore);
    expect(retried.message).toContain(newJob.parcelDescription);

    await new Promise((r) => setTimeout(r, 300));
    await processDueSmsFallbacks(app);
    expect(
      sms.sent.slice(smsBefore).filter((m) => m.to === rider.rider.phone),
    ).toHaveLength(1);
  });

  it("retries with a fresh accept code when the generated one already exists", async () => {
    const first = await signInRider();
    const second = await signInRider();
    let smsBefore = sms.sent.length;
    await assignNewJob(first.rider.id);
    const takenCode = /\(code ([A-Z0-9]{6,16})\)/.exec(
      (await waitForSmsTo(sms, first.rider.phone, smsBefore)).message,
    )![1]!;

    const job = await assignNewJob(second.rider.id);
    await waitForSmsTo(sms, second.rider.phone, smsBefore);

    const freshCode = randomUUID()
      .replaceAll("-", "")
      .slice(0, 10)
      .toUpperCase();
    const codes = [takenCode, freshCode];
    smsBefore = sms.sent.length;
    await notifyJobAssigned(app, job, () => codes.shift()!);

    const resent = await waitForSmsTo(sms, second.rider.phone, smsBefore);
    expect(resent.message).toContain(`(code ${freshCode})`);
    const rows = await app.db
      .select()
      .from(assignmentNotifications)
      .where(eq(assignmentNotifications.acceptCode, freshCode));
    expect(rows).toHaveLength(1);
  });

  it("retires an accept code once the job is reassigned", async () => {
    const rider = await signInRider();
    let smsBefore = sms.sent.length;
    const job = await assignNewJob(rider.rider.id);
    const oldCode = /\(code ([A-Z0-9]{6,16})\)/.exec(
      (await waitForSmsTo(sms, rider.rider.phone, smsBefore)).message,
    )![1]!;

    // A new assignment notification for the same job and rider.
    smsBefore = sms.sent.length;
    await notifyJobAssigned(app, job);
    const newCode = /\(code ([A-Z0-9]{6,16})\)/.exec(
      (await waitForSmsTo(sms, rider.rider.phone, smsBefore)).message,
    )![1]!;
    expect(newCode).not.toBe(oldCode);

    const view = await app.inject({
      method: "GET",
      url: `/v1/accept/${oldCode}`,
    });
    expect(view.statusCode).toBe(404);
    const accept = await app.inject({
      method: "POST",
      url: `/v1/accept/${oldCode}`,
    });
    expect(accept.statusCode).toBe(404);

    const current = await app.inject({
      method: "GET",
      url: `/v1/accept/${newCode}`,
    });
    expect(current.statusCode).toBe(200);
  });

  it("lets a signed-in rider accept a job using the SMS code endpoint", async () => {
    const rider = await signInRider();
    const otherRider = await signInRider();
    const smsBefore = sms.sent.length;
    const job = await assignNewJob(rider.rider.id);

    const fallbackSms = await waitForSmsTo(sms, rider.rider.phone, smsBefore);
    const code = /\(code ([A-Z0-9]{6,16})\)/.exec(fallbackSms.message)![1]!;

    // Another rider cannot use this rider's code.
    const wrongRider = await app.inject({
      method: "POST",
      url: "/v1/rider/jobs/accept-by-code",
      payload: { code },
      headers: otherRider.auth,
    });
    expect(wrongRider.statusCode).toBe(404);

    // Lowercase works too.
    const ok = await app.inject({
      method: "POST",
      url: "/v1/rider/jobs/accept-by-code",
      payload: { code: code.toLowerCase() },
      headers: rider.auth,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<Job>().id).toBe(job.id);
    expect(ok.json<Job>().acceptedAt).not.toBeNull();
  });

  it("prunes invalid push tokens and falls back to SMS immediately", async () => {
    const rider = await signInRider();
    const staleToken = `ExponentPushToken[dead-${rider.rider.id}]`;

    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token: staleToken, platform: "android" },
      headers: rider.auth,
    });

    push.nextResults = [
      { status: "invalid_token", message: "DeviceNotRegistered" },
    ];
    const smsBefore = sms.sent.length;
    await assignNewJob(rider.rider.id);

    await waitForSmsTo(sms, rider.rider.phone, smsBefore);

    const remaining = await app.db
      .select()
      .from(riderPushTokens)
      .where(eq(riderPushTokens.riderId, rider.rider.id));
    expect(remaining).toHaveLength(0);
  });

  it("cancels pending SMS fallback when the rider accepts before the delay elapses", async () => {
    const rider = await signInRider();
    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token: `ExponentPushToken[fast-${rider.rider.id}]` },
      headers: rider.auth,
    });

    const pushesBefore = push.sent.length;
    const smsBefore = sms.sent.length;
    const job = await assignNewJob(rider.rider.id);
    await push.waitForCount(pushesBefore + 1);

    // Accept the job directly without explicitly calling /ack.
    const accepted = await app.inject({
      method: "POST",
      url: `/v1/rider/jobs/${job.id}/accept`,
      headers: rider.auth,
    });
    expect(accepted.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 1_250));
    await processDueSmsFallbacks(app);
    expect(
      sms.sent.slice(smsBefore).filter((m) => m.to === rider.rider.phone),
    ).toHaveLength(0);
  });

  it("removes the device push token when logout carries it, without an access token", async () => {
    const row = await createRider(app);
    const tokens = await loginRider(app, row.phone);
    const token = `ExponentPushToken[logout-${tokens.rider.id}]`;
    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token },
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });

    // Someone else's refresh token can't remove this rider's push token.
    const other = await loginRider(app, (await createRider(app)).phone);
    const wrong = await app.inject({
      method: "POST",
      url: "/v1/rider/auth/logout",
      payload: { refresh_token: other.refresh_token, push_token: token },
    });
    expect(wrong.statusCode).toBe(204);
    expect(
      await app.db
        .select()
        .from(riderPushTokens)
        .where(eq(riderPushTokens.token, token)),
    ).toHaveLength(1);

    const res = await app.inject({
      method: "POST",
      url: "/v1/rider/auth/logout",
      payload: { refresh_token: tokens.refresh_token, push_token: token },
    });
    expect(res.statusCode).toBe(204);
    expect(
      await app.db
        .select()
        .from(riderPushTokens)
        .where(eq(riderPushTokens.token, token)),
    ).toHaveLength(0);
  });

  it("unregisters push tokens on logout and clears them when phone changes", async () => {
    const rider = await signInRider();
    const token = `ExponentPushToken[unreg-${rider.rider.id}]`;

    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token },
      headers: rider.auth,
    });

    const del = await app.inject({
      method: "DELETE",
      url: "/v1/rider/me/push-token",
      payload: { token },
      headers: rider.auth,
    });
    expect(del.statusCode).toBe(204);

    // Re-register and then change phone as dispatcher -> tokens cleared.
    await app.inject({
      method: "PUT",
      url: "/v1/rider/me/push-token",
      payload: { token },
      headers: rider.auth,
    });
    const edited = await app.inject({
      method: "PATCH",
      url: `/v1/riders/${rider.rider.id}`,
      payload: { phone: randomPhone() },
      headers: dispatcherAuth,
    });
    expect(edited.statusCode).toBe(200);

    const remaining = await app.db
      .select()
      .from(riderPushTokens)
      .where(eq(riderPushTokens.riderId, rider.rider.id));
    expect(remaining).toHaveLength(0);
  });
});
