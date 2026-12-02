"use client";

import { type Rider, riderEventSchema } from "@boda-dispatch/shared";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { fetchRiders } from "@/lib/riders";

import { useConnection } from "./socket-provider";

type Riders = {
  /** By name. Empty until loaded. */
  riders: Rider[];
  byId: Record<string, Rider>;
  loaded: boolean;
  error: string | null;
  reload(): Promise<void>;
  /** Puts a rider the dashboard just saved in place, without waiting. */
  upsert(rider: Rider): void;
};

const RidersContext = createContext<Riders | null>(null);

export const useRiders = () => {
  const riders = useContext(RidersContext);
  if (!riders) throw new Error("useRiders needs a RidersProvider");
  return riders;
};

const byName = (a: Rider, b: Rider) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/**
 * The business's riders, kept current: loaded over HTTP on every (re)connect
 * and updated from `rider:updated` events (a rider added or edited, or going
 * on or off call from the app).
 */
export function RidersProvider({ children }: { children: ReactNode }) {
  const { socket } = useConnection();
  const [byId, setById] = useState<Record<string, Rider>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const upsert = useCallback((rider: Rider) => {
    changedDuringReload.current?.set(rider.id, rider);
    setById((all) => ({ ...all, [rider.id]: rider }));
  }, []);

  // Riders changed by events while a reload is in flight: the fetched list
  // may predate them, so they are put back on top of it.
  const changedDuringReload = useRef<Map<string, Rider> | null>(null);

  const reload = useCallback(async () => {
    const changed = new Map<string, Rider>();
    changedDuringReload.current = changed;
    try {
      const riders = await fetchRiders();
      setById({
        ...Object.fromEntries(riders.map((r) => [r.id, r])),
        ...Object.fromEntries(changed),
      });
      setLoaded(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load riders");
    } finally {
      if (changedDuringReload.current === changed) {
        changedDuringReload.current = null;
      }
    }
  }, []);

  useEffect(() => {
    if (!socket) return;
    const onRider = (payload: unknown) => {
      const parsed = riderEventSchema.safeParse(payload);
      if (parsed.success) upsert(parsed.data.rider);
    };
    const onConnect = () => void reload();
    socket.on("rider:updated", onRider);
    socket.on("connect", onConnect);
    if (socket.connected) void reload();
    return () => {
      socket.off("rider:updated", onRider);
      socket.off("connect", onConnect);
    };
  }, [socket, reload, upsert]);

  const value = useMemo(
    () => ({
      riders: Object.values(byId).sort(byName),
      byId,
      loaded,
      error,
      reload,
      upsert,
    }),
    [byId, loaded, error, reload, upsert],
  );

  return <RidersContext value={value}>{children}</RidersContext>;
}
