"use client";

import {
  createRiderInputSchema,
  type Rider,
  RIDER_STATUSES,
  type RiderStatus,
  updateRiderInputSchema,
} from "@boda-dispatch/shared";
import { type FormEvent, useState } from "react";

import {
  createRider,
  formatPhone,
  RIDER_STATUS_LABELS,
  updateRider,
} from "@/lib/riders";

import { useRiders } from "../riders-provider";

const inputClass = "mt-1 w-full rounded border border-slate-300 px-3 py-2";

const STATUS_STYLES: Record<RiderStatus, string> = {
  AVAILABLE: "bg-emerald-100 text-emerald-800",
  BUSY: "bg-amber-100 text-amber-800",
  OFFLINE: "bg-slate-100 text-slate-600",
};

type Draft = { name: string; phone: string; status: RiderStatus };

const fieldErrorsOf = (err: unknown): Record<string, string> =>
  err && typeof err === "object" && "fieldErrors" in err
    ? (err.fieldErrors as Record<string, string>)
    : {};

/**
 * Validates a rider form with the API's own schema, so the dispatcher sees
 * the same messages before sending; returns the parsed input or the errors.
 */
const parse = (draft: Draft) => {
  const result = createRiderInputSchema.safeParse(draft);
  if (result.success) return { input: result.data, errors: {} };
  return {
    input: null,
    errors: Object.fromEntries(
      result.error.issues.map((i) => [i.path.join("."), i.message]),
    ),
  };
};

function RiderForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial: Draft;
  submitLabel: string;
  onSubmit: (draft: Draft) => Promise<void>;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { errors } = parse(draft);
    setErrors(errors);
    setMessage(null);
    if (Object.keys(errors).length > 0) return;
    setSaving(true);
    try {
      await onSubmit(draft);
    } catch (err) {
      setErrors(fieldErrorsOf(err));
      setMessage(err instanceof Error ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  };

  const set = (change: Partial<Draft>) =>
    setDraft((d) => ({ ...d, ...change }));

  return (
    <form
      onSubmit={submit}
      className="grid gap-3 sm:grid-cols-[2fr_2fr_1fr_auto]"
    >
      <label className="block">
        <span className="text-sm font-medium">Name</span>
        <input
          className={inputClass}
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          aria-invalid={errors.name ? true : undefined}
          disabled={saving}
        />
        {errors.name && (
          <span className="text-sm text-red-600">{errors.name}</span>
        )}
      </label>
      <label className="block">
        <span className="text-sm font-medium">Phone</span>
        <input
          className={inputClass}
          value={draft.phone}
          inputMode="tel"
          placeholder="0712 345 678"
          onChange={(e) => set({ phone: e.target.value })}
          aria-invalid={errors.phone ? true : undefined}
          disabled={saving}
        />
        {errors.phone && (
          <span className="text-sm text-red-600">{errors.phone}</span>
        )}
      </label>
      <label className="block">
        <span className="text-sm font-medium">Status</span>
        <select
          className={inputClass}
          value={draft.status}
          onChange={(e) => set({ status: e.target.value as RiderStatus })}
          disabled={saving}
        >
          {RIDER_STATUSES.map((status) => (
            <option key={status} value={status}>
              {RIDER_STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </label>
      <div className="flex items-end gap-2">
        <button
          type="submit"
          className="rounded bg-slate-900 px-3 py-2 text-white disabled:opacity-60"
          disabled={saving}
        >
          {saving ? "Saving…" : submitLabel}
        </button>
        {onCancel && (
          <button
            type="button"
            className="px-2 py-2 underline"
            onClick={onCancel}
          >
            Cancel
          </button>
        )}
      </div>
      {message && (
        <p role="alert" className="text-sm text-red-600 sm:col-span-4">
          {message}
        </p>
      )}
    </form>
  );
}

const draftOf = (rider: Rider): Draft => ({
  name: rider.name,
  phone: formatPhone(rider.phone),
  status: rider.status,
});

const emptyDraft: Draft = { name: "", phone: "", status: "OFFLINE" };

/** The Riders page: add riders, see who's on call, and edit them. */
export function RiderManager() {
  const { riders, loaded, error, reload, upsert } = useRiders();
  const [editing, setEditing] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);

  const add = async (draft: Draft) => {
    upsert(await createRider(createRiderInputSchema.parse(draft)));
    setFormKey((k) => k + 1);
  };

  // The values an edit form opened with. Later `rider:updated` events
  // don't change the form, so comparing with them (not the rider's latest
  // values) sends only what the dispatcher changed, and an edit doesn't undo
  // a status the rider set from the app meanwhile.
  const [opened, setOpened] = useState<Draft | null>(null);

  const startEditing = (rider: Rider) => {
    setOpened(draftOf(rider));
    setEditing(rider.id);
  };

  const save = (rider: Rider) => async (draft: Draft) => {
    const before = opened ?? draftOf(rider);
    const changed = Object.fromEntries(
      (["name", "phone", "status"] as const)
        .filter((key) =>
          key === "phone"
            ? parse(draft).input?.phone !== parse(before).input?.phone
            : draft[key] !== before[key],
        )
        .map((key) => [key, draft[key]]),
    );
    if (Object.keys(changed).length > 0) {
      upsert(
        await updateRider(rider.id, updateRiderInputSchema.parse(changed)),
      );
    }
    setEditing(null);
  };

  return (
    <>
      <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="font-semibold">Add a rider</h2>
        <p className="mt-1 text-sm text-slate-600">
          Riders sign in to the app with this phone number and a code sent by
          SMS.
        </p>
        <div className="mt-3">
          <RiderForm
            key={formKey}
            initial={emptyDraft}
            submitLabel="Add rider"
            onSubmit={add}
          />
        </div>
      </section>

      <section className="mt-6" aria-label="Riders">
        <h2 className="mb-2 text-sm font-semibold uppercase text-slate-600">
          Riders{" "}
          {loaded && <span className="font-normal">({riders.length})</span>}
        </h2>
        {error && (
          <p role="alert" className="mb-2 text-sm text-red-600">
            {error}{" "}
            <button className="underline" onClick={() => void reload()}>
              Retry
            </button>
          </p>
        )}
        {!loaded && !error && <p className="text-slate-500">Loading riders…</p>}
        {loaded && riders.length === 0 && (
          <p className="text-slate-500">No riders yet. Add one above.</p>
        )}
        <ul className="space-y-2">
          {riders.map((rider) => (
            <li
              key={rider.id}
              className="rounded border border-slate-200 bg-white p-3 text-sm"
            >
              {editing === rider.id ? (
                <RiderForm
                  initial={opened ?? draftOf(rider)}
                  submitLabel="Save"
                  onSubmit={save(rider)}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-medium">{rider.name}</p>
                    <p className="text-slate-600">{formatPhone(rider.phone)}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span
                      className={`rounded px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[rider.status]}`}
                    >
                      {RIDER_STATUS_LABELS[rider.status]}
                    </span>
                    <button
                      className="underline"
                      onClick={() => startEditing(rider)}
                    >
                      Edit
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
