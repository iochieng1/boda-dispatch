import { type Rider, type RiderList, riderSchema } from "@boda-dispatch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { buildApp } from "../src/app.js";
import {
  buildTestApp,
  createDispatcher,
  loginAs,
  loginRider,
  randomPhone,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildApp>>;

describe("riders (dispatcher side)", () => {
  let app: App;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildTestApp();
    const dispatcher = await createDispatcher(app);
    const tokens = await loginAs(app, dispatcher);
    auth = { authorization: `Bearer ${tokens.access_token}` };
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (payload: Record<string, unknown>, headers = auth) =>
    app.inject({ method: "POST", url: "/v1/riders", payload, headers });

  const patch = (id: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/v1/riders/${id}`,
      payload,
      headers: auth,
    });

  const add = async (payload: Record<string, unknown> = {}) => {
    const res = await post({
      name: "Otieno",
      phone: randomPhone(),
      ...payload,
    });
    expect(res.statusCode).toBe(201);
    return res.json<Rider>();
  };

  it("adds a rider, normalising the phone, off call by default", async () => {
    const local = `07${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const res = await post({ name: "  Achieng Atieno ", phone: local });

    expect(res.statusCode).toBe(201);
    const rider = riderSchema.parse(res.json());
    expect(rider).toMatchObject({
      name: "Achieng Atieno",
      phone: `254${local.slice(1)}`,
      status: "OFFLINE",
    });
  });

  it("refuses a second rider with the same phone (409)", async () => {
    const rider = await add();
    const res = await post({ name: "Copy", phone: `+${rider.phone}` });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "PHONE_TAKEN" });
  });

  it("validates the phone and name", async () => {
    const res = await post({ name: "", phone: "0812" });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.map((i: { path: string }) => i.path)).toEqual([
      "name",
      "phone",
    ]);
  });

  it("lists riders by name", async () => {
    const zed = await add({ name: "zz Last" });
    const aa = await add({ name: "AA First" });

    const res = await app.inject({
      method: "GET",
      url: "/v1/riders",
      headers: auth,
    });

    expect(res.statusCode).toBe(200);
    const ids = res.json<RiderList>().riders.map((r) => r.id);
    expect(ids[0]).toBe(aa.id);
    expect(ids.at(-1)).toBe(zed.id);
  });

  it("reads one rider, or 404", async () => {
    const rider = await add();
    const found = await app.inject({
      method: "GET",
      url: `/v1/riders/${rider.id}`,
      headers: auth,
    });
    expect(found.json()).toEqual(rider);
    const missing = await app.inject({
      method: "GET",
      url: `/v1/riders/${crypto.randomUUID()}`,
      headers: auth,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("edits a rider's name, phone and status", async () => {
    const rider = await add();
    const phone = randomPhone();

    const res = await patch(rider.id, {
      name: "New Name",
      phone,
      status: "AVAILABLE",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: rider.id,
      name: "New Name",
      phone,
      status: "AVAILABLE",
    });
  });

  it("signs the rider out everywhere when their phone changes", async () => {
    const rider = await add();
    const { refresh_token } = await loginRider(app, rider.phone);

    await patch(rider.id, { name: "Same phone" });
    const kept = await app.inject({
      method: "POST",
      url: "/v1/rider/auth/refresh",
      payload: { refresh_token },
    });
    expect(kept.statusCode).toBe(200);

    await patch(rider.id, { phone: randomPhone() });
    const res = await app.inject({
      method: "POST",
      url: "/v1/rider/auth/refresh",
      payload: { refresh_token: kept.json().refresh_token },
    });
    expect(res.statusCode).toBe(401);
  });

  it("refuses an edit to a phone another rider has (409)", async () => {
    const [a, b] = [await add(), await add()];
    const res = await patch(a.id, { phone: b.phone });
    expect(res.statusCode).toBe(409);
  });

  it("refuses an empty edit and unknown fields", async () => {
    const rider = await add();
    expect((await patch(rider.id, {})).statusCode).toBe(400);
    expect((await patch(rider.id, { id: "x" })).statusCode).toBe(400);
  });

  it("404s an edit to a rider that doesn't exist", async () => {
    const res = await patch(crypto.randomUUID(), { name: "Nobody" });
    expect(res.statusCode).toBe(404);
  });

  it("needs a dispatcher", async () => {
    const res = await post(
      { name: "X", phone: randomPhone() },
      {
        authorization: "",
      },
    );
    expect(res.statusCode).toBe(401);
  });
});
