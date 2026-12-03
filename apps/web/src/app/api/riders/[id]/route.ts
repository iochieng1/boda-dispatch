import type { NextRequest } from "next/server";

import { forwardToApi } from "@/lib/api-proxy";

/** Edits a rider's name, phone or status. */
export async function PATCH(
  request: NextRequest,
  ctx: RouteContext<"/api/riders/[id]">,
) {
  const { id } = await ctx.params;
  return forwardToApi(request, `/v1/riders/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: await request.text(),
  });
}
