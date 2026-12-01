"use client";

import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";

import {
  type GeocodeResult,
  GeocoderUnavailableError,
  MIN_QUERY_LENGTH,
  searchAddress,
} from "@/lib/geocode";

const DEBOUNCE_MS = 300;

type Status = "idle" | "loading" | "results" | "empty" | "unavailable";

/**
 * The address box of a pickup or drop-off: type to search, choose a match to
 * fill the address and its coordinates through `onPick`. The input stays a
 * plain, uncontrolled form field, so typing an address by hand (and the form's
 * reset) work exactly as before, and the form still works when the geocoder is
 * down.
 */
export function AddressSearch({
  name,
  label,
  error,
  placeholder,
  onPick,
  onEdit,
}: {
  name: string;
  label: string;
  error?: string | undefined;
  placeholder?: string;
  onPick: (result: GeocodeResult) => void;
  /** The dispatcher changed the address text (not by choosing a match). */
  onEdit?: () => void;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const inputRef = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inflight = useRef<AbortController>(undefined);

  const [status, setStatus] = useState<Status>("idle");
  const [results, setResults] = useState<GeocodeResult[]>([]);
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState(false);

  /** Stops any pending search and forgets its results. */
  const cancel = () => {
    clearTimeout(timer.current);
    inflight.current?.abort();
    setStatus("idle");
    setResults([]);
    setActive(-1);
  };
  useEffect(() => cancel, []);

  const search = (query: string) => {
    // Old results never stay pickable once the text has changed.
    cancel();
    if (query.trim().length < MIN_QUERY_LENGTH) {
      setOpen(false);
      return;
    }
    timer.current = setTimeout(() => {
      // Focus may have moved on during the debounce.
      if (document.activeElement !== inputRef.current) return;
      const controller = new AbortController();
      inflight.current = controller;
      setStatus("loading");
      setOpen(true);
      searchAddress(query, { signal: controller.signal }).then(
        (found) => {
          if (controller.signal.aborted) return;
          setResults(found);
          setActive(found.length > 0 ? 0 : -1);
          setStatus(found.length > 0 ? "results" : "empty");
        },
        (err: unknown) => {
          if (controller.signal.aborted) return;
          setResults([]);
          setActive(-1);
          setStatus(
            err instanceof GeocoderUnavailableError ? "unavailable" : "empty",
          );
        },
      );
    }, DEBOUNCE_MS);
  };

  const pick = (result: GeocodeResult) => {
    cancel();
    if (inputRef.current) inputRef.current.value = result.label;
    setOpen(false);
    onPick(result);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open || status !== "results") {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        cancel();
        setOpen(false);
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((i) => (results.length ? (i + 1) % results.length : -1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive((i) =>
          results.length ? (i - 1 + results.length) % results.length : -1,
        );
        break;
      case "Enter": {
        // Choosing a match must not submit the form.
        const result = results[active];
        if (result) {
          event.preventDefault();
          pick(result);
        }
        break;
      }
      case "Escape":
        event.preventDefault();
        cancel();
        setOpen(false);
        break;
    }
  };

  const showList = open && status !== "idle";

  return (
    <label className="relative block">
      <span className="text-sm font-medium">{label}</span>
      <input
        ref={inputRef}
        name={name}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showList}
        aria-controls={listId}
        aria-activedescendant={
          showList && active >= 0 ? `${listId}-${active}` : undefined
        }
        aria-invalid={error ? true : undefined}
        autoComplete="off"
        placeholder={placeholder}
        className="mt-1 w-full rounded border border-slate-300 px-3 py-2"
        onChange={(event) => {
          onEdit?.();
          search(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onFocus={() => status !== "idle" && setOpen(true)}
        onBlur={() => {
          clearTimeout(timer.current);
          setOpen(false);
        }}
      />
      {showList && (
        <div className="absolute z-10 mt-1 w-full overflow-hidden rounded border border-slate-200 bg-white shadow-lg">
          {status === "results" ? (
            <ul id={listId} role="listbox" aria-label={`${label} matches`}>
              {results.map((result, i) => (
                <li
                  key={result.label}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={`cursor-pointer px-3 py-2 text-sm ${
                    i === active ? "bg-slate-100" : ""
                  }`}
                  // mousedown, not click: it fires before the input's blur.
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pick(result);
                  }}
                  onMouseEnter={() => setActive(i)}
                >
                  {result.label}
                </li>
              ))}
            </ul>
          ) : (
            <p
              id={listId}
              role="status"
              className="px-3 py-2 text-sm text-slate-600"
            >
              {status === "loading" && "Searching…"}
              {status === "empty" &&
                "No matches in Kenya. Type the address and coordinates instead."}
              {status === "unavailable" &&
                "Address search is unavailable. Type the address and coordinates instead."}
            </p>
          )}
        </div>
      )}
      {error && <span className="text-sm text-red-600">{error}</span>}
    </label>
  );
}
