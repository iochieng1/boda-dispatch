import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { acceptJob } from "../jobs/service.js";
import {
  cancelPendingAssignmentNotifications,
  lookupAssignmentByCode,
} from "../notifications/service.js";
import { publishJob } from "../realtime/publish.js";
import { sendChangeResult } from "./jobs.js";
import { parseInput } from "./validate.js";

const codeParamsSchema = z.object({
  code: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{6,16}$/, "Invalid accept code")),
});

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const htmlPage = (title: string, body: string) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Boda Dispatch</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px; background: #f8fafc; color: #0f172a; }
    .card { max-width: 440px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 20px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
    h1 { font-size: 20px; margin: 0 0 12px; }
    p { margin: 8px 0; line-height: 1.45; }
    .label { font-size: 12px; font-weight: 600; text-transform: uppercase; color: #64748b; }
    button { width: 100%; margin-top: 16px; padding: 14px; font-size: 16px; font-weight: 600; color: #fff; background: #16a34a; border: 0; border-radius: 8px; cursor: pointer; }
    .status { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; background: #dcfce7; color: #166534; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`;

const wantsHtml = (accept?: string) =>
  typeof accept === "string" && accept.includes("text/html");

/**
 * Public SMS fallback accept link: `/v1/accept/:code`.
 *
 * GET renders a confirmation page without mutating state (SMS apps prefetch
 * links for previews). POST accepts the job for the rider named on that code.
 */
const acceptRoutes: FastifyPluginAsync = async (app) => {
  // HTML form submissions send application/x-www-form-urlencoded (empty body).
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body.toString())));
    },
  );

  app.get("/:code", async (request, reply) => {
    const params = parseInput(
      codeParamsSchema,
      request.params,
      reply,
      "accept code",
    );
    if (!params) return reply;

    // Throttle lookups too: the page shows parcel and address details, so
    // codes must not be guessable by brute force. Views have their own
    // per-code budget so link previews don't use up the accept attempts.
    const limit = await app.smsAcceptLimiter(request.ip, `view:${params.code}`);
    if (!limit.allowed) {
      return reply
        .code(429)
        .header("retry-after", String(limit.retryAfterSeconds))
        .send({
          statusCode: 429,
          error: "Too Many Requests",
          message: "Too many attempts. Try again later.",
        });
    }

    const match = await lookupAssignmentByCode(app.db, params.code);
    if (!match) {
      if (wantsHtml(request.headers.accept)) {
        return reply
          .code(404)
          .type("text/html; charset=utf-8")
          .send(
            htmlPage(
              "Link expired",
              "<h1>Job link expired</h1><p>This assignment is no longer available.</p>",
            ),
          );
      }
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Accept code not found or expired",
      });
    }

    const { job } = match;
    if (!wantsHtml(request.headers.accept)) {
      return {
        jobId: job.id,
        parcelDescription: job.parcelDescription,
        pickup: job.pickup.address,
        dropoff: job.dropoff.address,
        status: job.status,
        accepted: job.acceptedAt !== null,
      };
    }

    const actionHtml =
      job.acceptedAt !== null
        ? `<p class="status">Already accepted</p>`
        : job.status !== "ASSIGNED"
          ? `<p>Job is currently <strong>${escapeHtml(job.status)}</strong>.</p>`
          : `<form method="post" action="/v1/accept/${encodeURIComponent(params.code)}"><button type="submit">Accept Job</button></form>`;

    return reply.type("text/html; charset=utf-8").send(
      htmlPage(
        "Accept Job",
        `<h1>Delivery Job</h1>
        <p class="label">Parcel</p><p>${escapeHtml(job.parcelDescription)}</p>
        <p class="label">Pickup</p><p>${escapeHtml(job.pickup.address)}</p>
        <p class="label">Drop-off</p><p>${escapeHtml(job.dropoff.address)}</p>
        ${actionHtml}`,
      ),
    );
  });

  app.post("/:code", async (request, reply) => {
    const params = parseInput(
      codeParamsSchema,
      request.params,
      reply,
      "accept code",
    );
    if (!params) return reply;

    const limit = await app.smsAcceptLimiter(request.ip, params.code);
    if (!limit.allowed) {
      return reply
        .code(429)
        .header("retry-after", String(limit.retryAfterSeconds))
        .send({
          statusCode: 429,
          error: "Too Many Requests",
          message: "Too many attempts. Try again later.",
        });
    }

    const match = await lookupAssignmentByCode(app.db, params.code);
    if (!match) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Accept code not found or expired",
      });
    }

    const result = await acceptJob(app.db, match.riderId, match.jobId, {});
    if (result.kind === "ok") {
      if (result.changed) {
        publishJob(app, "job:updated", result.job, result.previousRiderId);
      }
      app.runBackground(
        cancelPendingAssignmentNotifications(app.db, result.job.id),
        "Failed to cancel assignment notifications after SMS link accept",
      );

      if (wantsHtml(request.headers.accept)) {
        return reply.type("text/html; charset=utf-8").send(
          htmlPage(
            "Job Accepted",
            `<h1>Job accepted</h1>
              <p class="status">Confirmed</p>
              <p><strong>${escapeHtml(result.job.parcelDescription)}</strong></p>
              <p>Pickup: ${escapeHtml(result.job.pickup.address)}</p>
              <p>Drop-off: ${escapeHtml(result.job.dropoff.address)}</p>`,
          ),
        );
      }
      return result.job;
    }

    return sendChangeResult(app, reply, result);
  });
};

export default acceptRoutes;
