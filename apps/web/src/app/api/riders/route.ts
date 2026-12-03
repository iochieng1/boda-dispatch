import type { NextRequest } from "next/server";

import { forwardToApi } from "@/lib/api-proxy";

/** Every rider, by name. */
export async function GET(request: NextRequest) {
  return forwardToApi(request, "/v1/riders", { method: "GET" });
}

/** Adds a rider. */
export async function POST(request: NextRequest) {
  return forwardToApi(request, "/v1/riders", {
    method: "POST",
    body: await request.text(),
  });
}
