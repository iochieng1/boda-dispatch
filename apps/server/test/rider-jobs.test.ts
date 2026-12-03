import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import {
  type ClientToServerEvents,
  IDEMPOTENT_REPLAYED_HEADER,
  type Job,
  type JobEvent,
  type JobEventsPage,
  type Rider,
  type RiderEvent,
  type RiderJobList,
  type ServerToClientEvents,
} from "@boda-dispatch/shared";
import { eq } from "drizzle-orm";
import { type Socket, io as connect } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { buildApp } from "../src/app.js";
import { riders } from "../src/db/schema.js";
import {
  buildTestApp,
  createDispatcher,
  createRider,
  loginAs,
  loginRider,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildApp>>;
type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const newJob = {
  pickup: { address: "Kenyatta Ave, Nairobi", lat: -1.2864, lng: 36.8172 },
  dropoff: { address: "Westlands, Nairobi", lat: -1.2676, lng: 36.8108 },
  parcelDescription: "Envelope for the lawyer",
};

describe("riders and their jobs", () => {
  let app: App;
  let dispatcherAuth: { authorization: string };

  type SignedIn = { rider: Rider; auth: { authorization: string } };
  const signIn = async (): Promise<SignedIn> => {
    const row = await createRider(app);
    const tokens = await loginRider(app, row.phone);
    return {
      rider: tokens.rider,
      auth: { authorization: `Bearer ${tokens.access_token}` },
    };
  };

  beforeAll(async () => {
    app = await buildTestApp();
    const dispatcher = await createDispatcher(app);
    const tokens = await loginAs(app, dispatcher);
    dispatcherAuth = { authorization: `Bearer ${tokens.access_token}` };
  });

  afterAll(async () => {
    await app.close();
  });

  const create = async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      payload: newJob,
      headers: dispatcherAuth,
    });
    expect(res.statusCode).toBe(201);
    return res.json<Job>();
  };

  const dispatcherPatch = (job: Job, payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/v1/jobs/${job.id}`,
      payload: { baseVersion: job.version, ...payload },
      headers: dispatcherAuth,
    });

  const assignTo = async (riderId: string, job?: Job) => {
    const res = await dispatcherPatch(job ?? (await create()), {
      status: "ASSIGNED",
      assignedRiderId: riderId,
    });
    expect(res.statusCode).toBe(200);
    return res.json<Job>();
  };

  const riderPatch = (
    who: SignedIn,
    job: Job,
    payload: Record<string, unknown>,
  ) =>
    app.inject({
      method: "PATCH",
      url: `/v1/rider/jobs/${job.id}`,
      payload: { baseVersion: job.version, ...payload },
      headers: who.auth,
    });

  const riderPost = (
    who: SignedIn,
    job: Job,
    action: "accept" | "decline",
    payload: Record<string, unknown> = {},
  ) =>
    app.inject({
      method: "POST",
      url: `/v1/rider/jobs/${job.id}/${action}`,
      payload,
      headers: who.auth,
    });

  const trail = async (job: Job) => {
    const res = await app.inject({
      method: "GET",
      url: `/v1/jobs/${job.id}/events`,
      headers: dispatcherAuth,
    });
    return res.json<JobEventsPage>().events;
  };

  describe("GET /v1/rider/jobs", () => {
    it("lists only the rider's own open jobs", async () => {
      const me = await signIn();
      const other = await signIn();
      const mine = await assignTo(me.rider.id);
      await assignTo(other.rider.id);
      await create();

      const res = await app.inject({
        method: "GET",
        url: "/v1/rider/jobs",
        headers: me.auth,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<RiderJobList>().jobs.map((j) => j.id)).toEqual([mine.id]);
    });

    it("reads one of the rider's jobs, and 404s anyone else's", async () => {
      const me = await signIn();
      const other = await signIn();
      const mine = await assignTo(me.rider.id);
      const theirs = await assignTo(other.rider.id);

      const get = (job: Job) =>
        app.inject({
          method: "GET",
          url: `/v1/rider/jobs/${job.id}`,
          headers: me.auth,
        });
      expect((await get(mine)).json()).toMatchObject({ id: mine.id });
      expect((await get(theirs)).statusCode).toBe(404);
    });
  });

  describe("assigning", () => {
    it("stamps assignedAt and leaves acceptedAt empty", async () => {
      const { rider } = await signIn();
      const job = await assignTo(rider.id);
      expect(job.assignedAt).not.toBeNull();
      expect(job.acceptedAt).toBeNull();
    });

    it("lets the dispatcher unassign a job before pickup", async () => {
      const { rider } = await signIn();
      const job = await assignTo(rider.id);

      const res = await dispatcherPatch(job, { status: "CREATED" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: "CREATED",
        assignedRiderId: null,
        assignedAt: null,
        acceptedAt: null,
      });
      expect((await trail(job)).at(-1)).toMatchObject({
        actorType: "DISPATCHER",
        type: "JOB_STATUS_CHANGED",
        payload: {
          from: "ASSIGNED",
          to: "CREATED",
          unassignedRiderId: rider.id,
        },
      });
    });

    it("frees the rider for another job once unassigned", async () => {
      const { rider } = await signIn();
      const first = await assignTo(rider.id);
      const busy = await dispatcherPatch(await create(), {
        status: "ASSIGNED",
        assignedRiderId: rider.id,
      });
      expect(busy.json()).toMatchObject({ code: "RIDER_BUSY" });

      await dispatcherPatch(first, { status: "CREATED" });
      await assignTo(rider.id);
    });
  });

  describe("accept and decline", () => {
    it("accepts: records acceptedAt and a JOB_ACCEPTED by the rider", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);

      const res = await riderPost(me, job, "accept");

      expect(res.statusCode).toBe(200);
      const accepted = res.json<Job>();
      expect(accepted).toMatchObject({
        status: "ASSIGNED",
        version: job.version + 1,
      });
      expect(accepted.acceptedAt).not.toBeNull();
      expect((await trail(job)).at(-1)).toMatchObject({
        actorType: "RIDER",
        actorId: me.rider.id,
        type: "JOB_ACCEPTED",
      });

      // Accepting again changes nothing.
      const again = await riderPost(me, job, "accept");
      expect(again.json()).toMatchObject({ version: accepted.version });
    });

    it("declines: back to CREATED, with who declined, until reassigned", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);

      const res = await riderPost(me, job, "decline", { reason: "Flat tyre" });

      expect(res.statusCode).toBe(200);
      const declined = res.json<Job>();
      expect(declined).toMatchObject({
        status: "CREATED",
        assignedRiderId: null,
        assignedAt: null,
        declinedByRiderId: me.rider.id,
      });
      expect((await trail(job)).at(-1)).toMatchObject({
        actorType: "RIDER",
        actorId: me.rider.id,
        type: "JOB_DECLINED",
        payload: { reason: "Flat tyre" },
      });

      const other = await signIn();
      const reassigned = await assignTo(other.rider.id, declined);
      expect(reassigned.declinedByRiderId).toBeNull();
    });

    it("refuses to decline a job the rider accepted (409)", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);
      await riderPost(me, job, "accept");

      const res = await riderPost(me, job, "decline");
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: "ALREADY_ACCEPTED",
        job: { status: "ASSIGNED", assignedRiderId: me.rider.id },
      });
    });

    it("refuses another rider's job (403)", async () => {
      const me = await signIn();
      const other = await signIn();
      const job = await assignTo(other.rider.id);

      for (const action of ["accept", "decline"] as const) {
        expect((await riderPost(me, job, action)).statusCode).toBe(403);
      }
    });

    it("accepts with an empty JSON body, as fetch sends it", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);

      const res = await app.inject({
        method: "POST",
        url: `/v1/rider/jobs/${job.id}/accept`,
        headers: { ...me.auth, "content-type": "application/json" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<Job>().acceptedAt).not.toBeNull();
    });

    it("replays an accept once", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);
      const clientMutationId = randomUUID();

      const first = await riderPost(me, job, "accept", { clientMutationId });
      const second = await riderPost(me, job, "accept", { clientMutationId });

      expect(second.statusCode).toBe(200);
      expect(second.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe("true");
      expect(second.json<Job>().version).toBe(first.json<Job>().version);
    });
  });

  describe("PATCH /v1/rider/jobs/:id", () => {
    it("moves the rider's job to PICKED_UP and DELIVERED, as the rider", async () => {
      const me = await signIn();
      let job = await assignTo(me.rider.id);

      const picked = await riderPatch(me, job, { status: "PICKED_UP" });
      expect(picked.statusCode).toBe(200);
      job = picked.json<Job>();
      // Picking up shows the rider took the job.
      expect(job.acceptedAt).not.toBeNull();

      const delivered = await riderPatch(me, job, { status: "DELIVERED" });
      expect(delivered.statusCode).toBe(200);
      expect(delivered.json()).toMatchObject({ status: "DELIVERED" });

      const events = (await trail(job)).slice(-2);
      expect(events).toMatchObject([
        {
          actorType: "RIDER",
          actorId: me.rider.id,
          payload: { to: "PICKED_UP" },
        },
        {
          actorType: "RIDER",
          actorId: me.rider.id,
          payload: { to: "DELIVERED" },
        },
      ]);

      // A delivered job is no longer on the rider's list.
      const list = await app.inject({
        method: "GET",
        url: "/v1/rider/jobs",
        headers: me.auth,
      });
      expect(list.json<RiderJobList>().jobs).toEqual([]);
    });

    it("refuses another rider's job (403) and leaves it alone", async () => {
      const me = await signIn();
      const other = await signIn();
      const job = await assignTo(other.rider.id);
      const before = (await trail(job)).length;

      const res = await riderPatch(me, job, { status: "PICKED_UP" });

      expect(res.statusCode).toBe(403);
      expect(await trail(job)).toHaveLength(before);
    });

    it.each(["CANCELLED", "CREATED", "ASSIGNED"] as const)(
      "refuses a dispatcher-only move to %s (403)",
      async (status) => {
        const me = await signIn();
        const job = await assignTo(me.rider.id);
        const res = await riderPatch(me, job, { status });
        expect(res.statusCode).toBe(403);
      },
    );

    it("refuses other fields (400)", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);
      const res = await riderPatch(me, job, {
        status: "PICKED_UP",
        parcelDescription: "Swapped",
      });
      expect(res.statusCode).toBe(400);
    });

    it("answers VERSION_CONFLICT on a stale version, like a dispatcher's edit", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);
      await dispatcherPatch(job, { parcelDescription: "Two envelopes" });

      const res = await riderPatch(me, job, { status: "PICKED_UP" });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: "VERSION_CONFLICT",
        job: { parcelDescription: "Two envelopes" },
      });
    });

    it("replays a delivery once, even after the job closed", async () => {
      const me = await signIn();
      let job = await assignTo(me.rider.id);
      job = (await riderPatch(me, job, { status: "PICKED_UP" })).json<Job>();
      const clientMutationId = randomUUID();

      const first = await riderPatch(me, job, {
        status: "DELIVERED",
        clientMutationId,
      });
      const replay = await riderPatch(me, job, {
        status: "DELIVERED",
        clientMutationId,
      });

      expect(first.statusCode).toBe(200);
      expect(replay.statusCode).toBe(200);
      expect(replay.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe("true");
    });

    it("refuses a mutation id a dispatcher used (400)", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);
      const clientMutationId = randomUUID();
      await dispatcherPatch(job, {
        parcelDescription: "Box",
        clientMutationId,
      });

      const res = await riderPatch(
        me,
        { ...job, version: job.version + 1 },
        {
          status: "PICKED_UP",
          clientMutationId,
        },
      );
      expect(res.statusCode).toBe(400);
    });
  });

  describe("on call / off call", () => {
    const setStatus = (who: SignedIn, status: string) =>
      app.inject({
        method: "PUT",
        url: "/v1/rider/me/status",
        payload: { status },
        headers: who.auth,
      });

    it("goes on call and off call", async () => {
      const me = await signIn();
      expect((await setStatus(me, "AVAILABLE")).json()).toMatchObject({
        status: "AVAILABLE",
      });
      expect((await setStatus(me, "OFFLINE")).json()).toMatchObject({
        status: "OFFLINE",
      });
    });

    it("can't lift a dispatcher's BUSY (409 HELD_BUSY)", async () => {
      const me = await signIn();
      await app.db
        .update(riders)
        .set({ status: "BUSY" })
        .where(eq(riders.id, me.rider.id));

      for (const status of ["AVAILABLE", "OFFLINE"]) {
        const res = await setStatus(me, status);
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({
          code: "HELD_BUSY",
          rider: { status: "BUSY" },
        });
      }
    });

    it("can't mark itself BUSY", async () => {
      const me = await signIn();
      expect((await setStatus(me, "BUSY")).statusCode).toBe(400);
    });
  });

  describe("live events", () => {
    let url: string;
    const clients: ClientSocket[] = [];

    beforeAll(async () => {
      await app.listen({ port: 0, host: "127.0.0.1" });
      url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    });

    afterEach(() => {
      for (const client of clients.splice(0)) client.disconnect();
    });

    const open = async (authorization: string) => {
      const client: ClientSocket = connect(url, {
        transports: ["websocket"],
        reconnection: false,
        auth: { token: authorization.replace(/^Bearer /, "") },
      });
      clients.push(client);
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("connect_error", reject);
      });
      return client;
    };

    const record = <E extends keyof ServerToClientEvents>(
      client: ClientSocket,
      event: E,
    ) => {
      const got: unknown[] = [];
      client.on(event, ((payload: unknown) => got.push(payload)) as never);
      return got;
    };

    const settle = () => new Promise((r) => setTimeout(r, 150));

    it("tells a rider about a job assigned to them, and nobody else's", async () => {
      const me = await signIn();
      const other = await signIn();
      const socket = await open(me.auth.authorization);
      const assigned = record(socket, "job:assigned");
      const updated = record(socket, "job:updated");
      const created = record(socket, "job:created");

      const job = await assignTo(me.rider.id);
      await assignTo(other.rider.id);
      await settle();

      expect(assigned).toEqual([{ job }] satisfies JobEvent[]);
      expect(updated).toEqual([]);
      expect(created).toEqual([]);
    });

    it("tells a rider when their job changes or is taken off them", async () => {
      const me = await signIn();
      const job = await assignTo(me.rider.id);
      const socket = await open(me.auth.authorization);
      const updated = record(socket, "job:updated");

      const edited = (
        await dispatcherPatch(job, { parcelDescription: "Fragile" })
      ).json<Job>();
      const unassigned = (
        await dispatcherPatch(edited, { status: "CREATED" })
      ).json<Job>();
      await settle();

      expect(updated).toEqual([{ job: edited }, { job: unassigned }]);
    });

    it("tells dispatchers when a rider goes on call, once", async () => {
      const me = await signIn();
      const socket = await open(dispatcherAuth.authorization);
      const riders = record(socket, "rider:updated");

      // The app re-sends its status on resume: only the change is news.
      for (let i = 0; i < 2; i++) {
        const res = await app.inject({
          method: "PUT",
          url: "/v1/rider/me/status",
          payload: { status: "AVAILABLE" },
          headers: me.auth,
        });
        expect(res.json()).toMatchObject({ status: "AVAILABLE" });
      }
      await settle();

      expect(riders).toMatchObject([
        { rider: { id: me.rider.id, status: "AVAILABLE" } },
      ] satisfies { rider: Partial<RiderEvent["rider"]> }[]);
    });
  });
});
