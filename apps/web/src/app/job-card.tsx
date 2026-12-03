"use client";

import {
  isTerminalStatus,
  type Job,
  type JobEdit,
  type JobEditField,
  type Rider,
} from "@boda-dispatch/shared";
import { type FormEvent, useState } from "react";

import { elapsed, isAcceptOverdue } from "@/lib/assignment";
import { canUseMine, type SaveResult } from "@/lib/job-changes";
import type { QueuedMutation } from "@/lib/outbox";
import {
  formatPhone,
  RIDER_STATUS_LABELS,
  ridersForPicking,
} from "@/lib/riders";

import { useOutbox } from "./outbox-provider";
import { useRiders } from "./riders-provider";

const FIELD_LABELS: Record<JobEditField, string> = {
  pickup: "Pickup",
  dropoff: "Drop-off",
  parcelDescription: "Parcel",
  status: "Status",
};

/** A rider's name, or the start of their id if the board doesn't know them. */
const riderName = (riders: Record<string, Rider>, id: string) =>
  riders[id]?.name ?? `rider ${id.slice(0, 8)}`;

/** A field's value in an edit or a job, for showing side by side. */
const describe = (
  field: JobEditField,
  value: JobEdit | Job,
  riders: Record<string, Rider>,
): string => {
  switch (field) {
    case "pickup":
    case "dropoff":
      return value[field]?.address ?? "";
    case "parcelDescription":
      return value.parcelDescription ?? "";
    case "status":
      return value.assignedRiderId
        ? `${value.status} (${riderName(riders, value.assignedRiderId)})`
        : (value.status ?? "");
  }
};

type Conflict = Extract<SaveResult, { kind: "conflict" }>;

/**
 * A card's in-progress edit. The board holds it, keyed by job, because a
 * status change moves the card to another column, which remounts it, and an
 * open edit must survive that. Saves and conflicts live in the outbox.
 */
export type CardState = {
  editing: { base: Job; draft: string } | null;
  /** The assign picker is open, based on the job as it was then. */
  assigning: { base: Job; riderId: string } | null;
  /** A change is being written to the outbox: one click, one change. */
  saving: boolean;
  error: string | null;
};

export const idleCard: CardState = {
  editing: null,
  assigning: null,
  saving: false,
  error: null,
};

function ConflictPrompt({
  conflict,
  busy,
  onKeepTheirs,
  onUseMine,
}: {
  conflict: Conflict;
  busy: boolean;
  onKeepTheirs: () => void;
  onUseMine: () => void;
}) {
  const { byId } = useRiders();
  return (
    <div
      role="alertdialog"
      aria-label="Conflicting change"
      className="mt-2 rounded border border-amber-300 bg-amber-50 p-2"
    >
      <p className="font-medium">Someone else changed this job meanwhile.</p>
      <dl className="mt-1 space-y-1">
        {conflict.fields.map((field) => (
          <div key={field}>
            <dt className="font-medium">{FIELD_LABELS[field]}</dt>
            <dd>Theirs: {describe(field, conflict.latest, byId)}</dd>
            <dd>Yours: {describe(field, conflict.edit, byId)}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-2 flex gap-2">
        <button
          className="rounded border border-slate-300 bg-white px-2 py-1"
          disabled={busy}
          onClick={onKeepTheirs}
        >
          Keep theirs
        </button>
        {canUseMine(conflict) && (
          <button
            className="rounded bg-slate-900 px-2 py-1 text-white disabled:opacity-60"
            disabled={busy}
            onClick={onUseMine}
          >
            Use mine
          </button>
        )}
      </div>
    </div>
  );
}

/** What went wrong with a queued change, and how to clear it. */
export function MutationProblem({ mutation }: { mutation: QueuedMutation }) {
  const { discard, applyOverLatest, retry } = useOutbox();
  const [busy, setBusy] = useState(false);
  const { state } = mutation;

  const act = (action: (m: QueuedMutation) => Promise<void>) => () => {
    setBusy(true);
    action(mutation).finally(() => setBusy(false));
  };

  if (state.kind === "pending") return null;
  if (state.kind === "conflict" && mutation.kind === "edit") {
    return (
      <ConflictPrompt
        conflict={{ ...state, edit: mutation.edit }}
        busy={busy}
        onKeepTheirs={act(discard)}
        onUseMine={act(applyOverLatest)}
      />
    );
  }
  return (
    <div role="alert" className="mt-2 text-red-600">
      <p>
        {state.kind === "refused" ? state.message : "Could not save"}
        {state.kind === "refused" &&
          Object.values(state.fieldErrors ?? {}).map((m) => ` ${m}`)}
      </p>
      <div className="flex gap-3">
        <button className="underline" disabled={busy} onClick={act(retry)}>
          Try again
        </button>
        <button className="underline" disabled={busy} onClick={act(discard)}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

/** Who has the job, and whether they have taken it on. */
function Assignment({ job, now }: { job: Job; now: number }) {
  const { byId } = useRiders();

  if (job.status === "CREATED") {
    return job.declinedByRiderId ? (
      <p className="mt-1 text-xs text-amber-700">
        Declined by {riderName(byId, job.declinedByRiderId)}
      </p>
    ) : null;
  }
  if (!job.assignedRiderId) return null;

  const rider = byId[job.assignedRiderId];
  const overdue = isAcceptOverdue(job, now);
  return (
    <div className="mt-1 text-xs">
      <p className="text-slate-700">
        Rider:{" "}
        <span className="font-medium">
          {riderName(byId, job.assignedRiderId)}
        </span>
        {rider && (
          <>
            {" · "}
            <a className="underline" href={`tel:+${rider.phone}`}>
              {formatPhone(rider.phone)}
            </a>
          </>
        )}
      </p>
      {job.status === "ASSIGNED" &&
        (job.acceptedAt ? (
          <p className="text-emerald-700">Accepted</p>
        ) : overdue ? (
          <p className="font-medium text-red-700" role="status">
            Not accepted after{" "}
            {job.assignedAt ? elapsed(job.assignedAt, now) : "a while"}: call
            the rider or reassign
          </p>
        ) : (
          <p className="text-slate-500">
            Waiting for the rider to accept
            {job.assignedAt &&
              ` (assigned ${elapsed(job.assignedAt, now)} ago)`}
          </p>
        ))}
    </div>
  );
}

/** Pick a rider for a new job: free, on-call riders first. */
function AssignPicker({
  assigning,
  busy,
  disabled,
  onChange,
  onAssign,
  onClose,
}: {
  assigning: NonNullable<CardState["assigning"]>;
  busy: ReadonlySet<string>;
  disabled: boolean;
  onChange: (riderId: string) => void;
  onAssign: () => void;
  onClose: () => void;
}) {
  const { riders, loaded } = useRiders();
  const options = ridersForPicking(riders, busy);

  if (loaded && options.length === 0) {
    return (
      <p className="mt-2 text-xs text-slate-600">
        No riders yet.{" "}
        <a className="underline" href="/riders">
          Add one
        </a>{" "}
        ·{" "}
        <button className="underline" onClick={onClose}>
          Close
        </button>
      </p>
    );
  }

  return (
    <div className="mt-2 flex gap-2 text-xs">
      <select
        aria-label="Rider"
        className="min-w-0 flex-1 rounded border border-slate-300 px-1 py-1"
        value={assigning.riderId}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        autoFocus
      >
        <option value="">Choose a rider…</option>
        {options.map((rider) => (
          <option key={rider.id} value={rider.id}>
            {rider.name} ·{" "}
            {rider.onJob ? "on a job" : RIDER_STATUS_LABELS[rider.status]}
          </option>
        ))}
      </select>
      <button
        className="rounded bg-slate-900 px-2 py-1 text-white disabled:opacity-60"
        disabled={disabled || !assigning.riderId}
        onClick={onAssign}
      >
        Assign
      </button>
      <button className="underline" onClick={onClose}>
        Close
      </button>
    </div>
  );
}

/**
 * One job on the board, with an inline parcel edit, assign / unassign and a
 * cancel. `job` shows the dispatcher's queued changes already applied. A
 * change is queued in the outbox, based on the job as it was when the
 * dispatcher started it, and sent when online; if the job moved on meanwhile
 * it is rebased, or the dispatcher is asked. A busy rider is refused by the
 * server and shown on the card, not retried.
 */
export function JobCard({
  job,
  mutations,
  state,
  update,
  now,
  busy,
}: {
  job: Job;
  /** This job's queued changes, oldest first. */
  mutations: QueuedMutation[];
  state: CardState;
  update: (change: Partial<CardState>) => void;
  /** The board's clock, for "assigned 3 min ago" and the overdue flag. */
  now: number;
  /** Riders the board shows on a job. */
  busy: ReadonlySet<string>;
}) {
  const { enqueueEdit } = useOutbox();
  const { editing, assigning, saving, error } = state;
  const waiting = mutations.filter((m) => m.state.kind === "pending").length;
  // The oldest unresolved change holds this job's later ones back, and new
  // ones wait until the dispatcher has dealt with it.
  const blocker = mutations.find((m) => m.state.kind !== "pending");
  const locked = blocker !== undefined || saving;

  const queue = async (base: Job, edit: JobEdit) => {
    if (saving) return;
    update({ error: null, saving: true });
    try {
      await enqueueEdit(base, edit);
      update({ ...idleCard });
    } catch (err) {
      update({
        saving: false,
        error: err instanceof Error ? err.message : "Could not save the job",
      });
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const parcelDescription = editing.draft.trim();
    if (!parcelDescription) return update({ error: "Describe the parcel" });
    void queue(editing.base, { parcelDescription });
  };

  const open = !isTerminalStatus(job.status);
  const overdue = isAcceptOverdue(job, now);

  return (
    <li
      className={`rounded border bg-white p-3 text-sm shadow-sm ${
        overdue ? "border-red-400 ring-1 ring-red-300" : "border-slate-200"
      }`}
    >
      {editing ? (
        <form onSubmit={onSubmit} className="flex gap-2">
          <input
            aria-label="Parcel"
            className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1"
            value={editing.draft}
            onChange={(e) =>
              update({ editing: { ...editing, draft: e.target.value } })
            }
            disabled={locked}
            autoFocus
          />
          <button
            type="submit"
            className="rounded bg-slate-900 px-2 py-1 text-white disabled:opacity-60"
            disabled={locked}
          >
            Save
          </button>
          <button
            type="button"
            className="underline"
            onClick={() => update({ ...idleCard })}
          >
            Close
          </button>
        </form>
      ) : (
        <p className="font-medium">{job.parcelDescription}</p>
      )}
      <p className="mt-1 text-slate-600">{job.pickup.address}</p>
      <p className="text-slate-600">→ {job.dropoff.address}</p>
      <Assignment job={job} now={now} />

      {waiting > 0 && (
        <p className="mt-1 text-xs text-amber-700">
          Not synced yet{waiting > 1 ? ` (${waiting} changes)` : ""}
        </p>
      )}

      {assigning && (
        <AssignPicker
          assigning={assigning}
          busy={busy}
          disabled={locked}
          onChange={(riderId) =>
            update({ assigning: { ...assigning, riderId } })
          }
          onAssign={() =>
            void queue(assigning.base, {
              status: "ASSIGNED",
              assignedRiderId: assigning.riderId,
            })
          }
          onClose={() => update({ assigning: null })}
        />
      )}

      {open && !editing && !assigning && (
        <div className="mt-2 flex flex-wrap gap-3 text-xs">
          {job.status === "CREATED" && (
            <button
              className="font-medium underline disabled:opacity-60"
              disabled={locked}
              onClick={() =>
                update({ error: null, assigning: { base: job, riderId: "" } })
              }
            >
              Assign
            </button>
          )}
          {job.status === "ASSIGNED" && (
            <button
              className="underline disabled:opacity-60"
              disabled={locked}
              onClick={() => void queue(job, { status: "CREATED" })}
            >
              Unassign
            </button>
          )}
          <button
            className="underline disabled:opacity-60"
            disabled={locked}
            onClick={() =>
              update({
                error: null,
                editing: { base: job, draft: job.parcelDescription },
              })
            }
          >
            Edit
          </button>
          <button
            className="text-red-700 underline disabled:opacity-60"
            disabled={locked}
            onClick={() => void queue(job, { status: "CANCELLED" })}
          >
            Cancel job
          </button>
        </div>
      )}

      {blocker && <MutationProblem mutation={blocker} />}
      {error && (
        <p role="alert" className="mt-2 text-red-600">
          {error}
        </p>
      )}
    </li>
  );
}
