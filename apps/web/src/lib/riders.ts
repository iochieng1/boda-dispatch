"use client";

import type {
  CreateRiderInput,
  Job,
  Rider,
  RiderList,
  RiderStatus,
  UpdateRiderInput,
} from "@boda-dispatch/shared";

import { JobRequestError } from "./outbox";
import { getSession, redirectToLogin } from "./session";

type ErrorBody = {
  message?: string;
  issues?: { path: string; message: string }[];
};

/**
 * Calls the riders API through the dashboard's proxy. Riders are managed
 * online only: unlike jobs, there is no outbox for them.
 */
const request = async <T>(
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
): Promise<T> => {
  const session = await getSession().catch(() => {
    throw new JobRequestError("The server can't be reached");
  });
  if (!session) {
    redirectToLogin();
    throw new JobRequestError("Your session has ended");
  }
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new JobRequestError("The server can't be reached");
  }
  if (res.status === 401) {
    redirectToLogin();
    throw new JobRequestError("Your session has ended");
  }
  if (!res.ok) {
    const error = (await res.json().catch(() => ({}))) as ErrorBody;
    throw new JobRequestError(
      error.message ?? "Something went wrong",
      Object.fromEntries(
        (error.issues ?? []).map(({ path, message }) => [path, message]),
      ),
    );
  }
  return (await res.json()) as T;
};

export const fetchRiders = async () =>
  (await request<RiderList>("/api/riders", "GET")).riders;

export const createRider = (input: CreateRiderInput) =>
  request<Rider>("/api/riders", "POST", input);

export const updateRider = (id: string, input: UpdateRiderInput) =>
  request<Rider>(`/api/riders/${encodeURIComponent(id)}`, "PATCH", input);

export const RIDER_STATUS_LABELS: Record<RiderStatus, string> = {
  AVAILABLE: "On call",
  BUSY: "Busy",
  OFFLINE: "Off call",
};

/** 254712345678 → 0712 345 678, the way people in Kenya write it. */
export const formatPhone = (phone: string) =>
  /^254\d{9}$/.test(phone)
    ? `0${phone.slice(3, 6)} ${phone.slice(6, 9)} ${phone.slice(9)}`
    : phone;

/**
 * Riders the board shows on a job. Only a hint for the picker: the board
 * holds the newest jobs, so a rider on an older open job isn't seen here,
 * and the server is what refuses a busy rider (409 RIDER_BUSY).
 */
export const busyRiderIds = (jobs: readonly Job[]) =>
  new Set(
    jobs
      .filter((j) => j.status === "ASSIGNED" || j.status === "PICKED_UP")
      .map((j) => j.assignedRiderId)
      .filter((id): id is string => id !== null),
  );

export type PickableRider = Rider & { onJob: boolean };

const RANK: Record<RiderStatus, number> = { AVAILABLE: 0, OFFLINE: 1, BUSY: 2 };

/**
 * Riders for the assign picker: on-call riders who are free first, then
 * off-call ones, then anyone already on a job (the server refuses those, but
 * the dispatcher should still see them). By name within each group.
 */
export const ridersForPicking = (
  riders: readonly Rider[],
  busy: ReadonlySet<string>,
): PickableRider[] => {
  const rank = (r: PickableRider) => (r.onJob ? RANK.BUSY : RANK[r.status]);
  return riders
    .map((rider) => ({ ...rider, onJob: busy.has(rider.id) }))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
};
