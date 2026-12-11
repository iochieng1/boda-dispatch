import type { Job } from "@boda-dispatch/shared";
import * as SQLite from "expo-sqlite";

import type {
  NewRiderMutation,
  QueuedRiderMutation,
  RiderMutationPayload,
  RiderMutationState,
  RiderOutboxStore,
} from "./outbox";

const DB_NAME = "boda_dispatch_rider.db";

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

const getDb = async (): Promise<SQLite.SQLiteDatabase> => {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS outbox_mutations (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          rider_id TEXT NOT NULL,
          queued_at TEXT NOT NULL,
          state_json TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS outbox_mutations_rider_idx
          ON outbox_mutations (rider_id, seq);

        CREATE TABLE IF NOT EXISTS cached_jobs (
          id TEXT NOT NULL,
          rider_id TEXT NOT NULL,
          job_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (rider_id, id)
        );
      `);
      return db;
    })();
  }
  return dbPromise;
};

type OutboxRow = {
  seq: number;
  id: string;
  rider_id: string;
  queued_at: string;
  state_json: string;
  payload_json: string;
};

const toMutation = (row: OutboxRow): QueuedRiderMutation => ({
  seq: row.seq,
  id: row.id,
  riderId: row.rider_id,
  queuedAt: row.queued_at,
  state: JSON.parse(row.state_json) as RiderMutationState,
  payload: JSON.parse(row.payload_json) as RiderMutationPayload,
});

/** Persistent SQLite outbox backed by `expo-sqlite`. */
export const sqliteOutboxStore: RiderOutboxStore = {
  async list(riderId) {
    const db = await getDb();
    const rows = await db.getAllAsync<OutboxRow>(
      `SELECT seq, id, rider_id, queued_at, state_json, payload_json
       FROM outbox_mutations
       WHERE rider_id = ?
       ORDER BY seq ASC`,
      riderId,
    );
    return rows.map(toMutation);
  },

  async add(mutation: NewRiderMutation) {
    const db = await getDb();
    const result = await db.runAsync(
      `INSERT INTO outbox_mutations (id, rider_id, queued_at, state_json, payload_json)
       VALUES (?, ?, ?, ?, ?)`,
      mutation.id,
      mutation.riderId,
      mutation.queuedAt,
      JSON.stringify(mutation.state),
      JSON.stringify(mutation.payload),
    );
    return {
      ...mutation,
      seq: Number(result.lastInsertRowId),
    };
  },

  async update(mutation) {
    const db = await getDb();
    await db.runAsync(
      `UPDATE outbox_mutations
       SET state_json = ?, payload_json = ?
       WHERE seq = ?`,
      JSON.stringify(mutation.state),
      JSON.stringify(mutation.payload),
      mutation.seq,
    );
  },

  async remove(seq) {
    const db = await getDb();
    await db.runAsync(`DELETE FROM outbox_mutations WHERE seq = ?`, seq);
  },
};

/** Loads cached jobs for `riderId` so the app works immediately in airplane mode. */
export const loadCachedJobs = async (riderId: string): Promise<Job[]> => {
  const db = await getDb();
  const rows = await db.getAllAsync<{ job_json: string }>(
    `SELECT job_json FROM cached_jobs WHERE rider_id = ? ORDER BY updated_at DESC`,
    riderId,
  );
  const jobs: Job[] = [];
  for (const row of rows) {
    try {
      jobs.push(JSON.parse(row.job_json) as Job);
    } catch {
      // Ignore corrupt cache entries.
    }
  }
  return jobs;
};

/** Replaces the cached open job list for `riderId` inside a transaction. */
export const replaceCachedJobs = async (
  riderId: string,
  jobs: Job[],
): Promise<void> => {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync(`DELETE FROM cached_jobs WHERE rider_id = ?`, riderId);
    for (const job of jobs) {
      await db.runAsync(
        `INSERT OR REPLACE INTO cached_jobs (id, rider_id, job_json, updated_at)
         VALUES (?, ?, ?, ?)`,
        job.id,
        riderId,
        JSON.stringify(job),
        job.updatedAt,
      );
    }
  });
};

/** Upserts or removes a single job in the local SQLite cache. */
export const upsertCachedJob = async (
  riderId: string,
  job: Job,
): Promise<void> => {
  const db = await getDb();
  const stillOpenForRider =
    job.assignedRiderId === riderId &&
    (job.status === "ASSIGNED" || job.status === "PICKED_UP");

  if (!stillOpenForRider) {
    await db.runAsync(
      `DELETE FROM cached_jobs WHERE rider_id = ? AND id = ?`,
      riderId,
      job.id,
    );
    return;
  }

  await db.runAsync(
    `INSERT OR REPLACE INTO cached_jobs (id, rider_id, job_json, updated_at)
     VALUES (?, ?, ?, ?)`,
    job.id,
    riderId,
    JSON.stringify(job),
    job.updatedAt,
  );
};

/** Clears cached jobs for `riderId` on sign-out (preserves nothing stale). */
export const clearCachedJobs = async (riderId: string): Promise<void> => {
  const db = await getDb();
  await db.runAsync(`DELETE FROM cached_jobs WHERE rider_id = ?`, riderId);
};
