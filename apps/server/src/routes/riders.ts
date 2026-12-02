import {
  createRiderInputSchema,
  PHONE_TAKEN,
  type RiderList,
  updateRiderInputSchema,
} from "@boda-dispatch/shared";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";

import { publishRider } from "../realtime/publish.js";
import {
  createRider,
  findRider,
  listRiders,
  type SaveRiderResult,
  updateRider,
} from "../riders/service.js";
import { parseInput } from "./validate.js";

const riderParamsSchema = z.object({ id: z.uuid() });

const riderNotFound = (reply: FastifyReply) =>
  reply.code(404).send({
    statusCode: 404,
    error: "Not Found",
    message: "Rider not found",
  });

/** Riders, managed by dispatchers: `/v1/riders`. */
const riderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  const sendSaved = (
    reply: FastifyReply,
    result: SaveRiderResult,
    created = false,
  ) => {
    switch (result.kind) {
      case "ok":
        if (result.changed) publishRider(app, result.rider);
        return reply.code(created ? 201 : 200).send(result.rider);
      case "not_found":
        return riderNotFound(reply);
      case "phone_taken":
        return reply.code(409).send({
          statusCode: 409,
          error: "Conflict",
          code: PHONE_TAKEN,
          message: "Another rider has this phone number",
        });
    }
  };

  app.get("/", async (): Promise<RiderList> => ({
    riders: await listRiders(app.db),
  }));

  app.post("/", async (request, reply) => {
    const body = parseInput(createRiderInputSchema, request.body, reply);
    if (!body) return reply;
    return sendSaved(reply, await createRider(app.db, body), true);
  });

  app.get("/:id", async (request, reply) => {
    const params = parseInput(
      riderParamsSchema,
      request.params,
      reply,
      "rider id",
    );
    if (!params) return reply;
    return (await findRider(app.db, params.id)) ?? riderNotFound(reply);
  });

  app.patch("/:id", async (request, reply) => {
    const params = parseInput(
      riderParamsSchema,
      request.params,
      reply,
      "rider id",
    );
    if (!params) return reply;
    const body = parseInput(updateRiderInputSchema, request.body, reply);
    if (!body) return reply;
    return sendSaved(reply, await updateRider(app.db, params.id, body));
  });
};

export default riderRoutes;
