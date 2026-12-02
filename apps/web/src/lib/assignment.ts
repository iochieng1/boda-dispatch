import type { Job } from "@boda-dispatch/shared";

const configured = Number(process.env.NEXT_PUBLIC_ACCEPT_OVERDUE_MINUTES);

/**
 * How long a rider has to accept an assigned job before the board flags it,
 * so staff can call them or give it to someone else.
 */
export const ACCEPT_OVERDUE_MINUTES =
  Number.isFinite(configured) && configured > 0 ? configured : 5;

/** Whether an assigned job is still waiting for its rider past the limit. */
export const isAcceptOverdue = (
  job: Job,
  now: number,
  minutes = ACCEPT_OVERDUE_MINUTES,
) =>
  job.status === "ASSIGNED" &&
  job.acceptedAt === null &&
  job.assignedAt !== null &&
  now - Date.parse(job.assignedAt) >= minutes * 60_000;

/** "3 min" / "1 h 5 min": how long ago, for "assigned 3 min ago". */
export const elapsed = (since: string, now: number) => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
};
