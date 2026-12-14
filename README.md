# Boda Dispatch

[![CI](https://github.com/iochieng1/boda-dispatch/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/iochieng1/boda-dispatch/actions/workflows/ci.yml)

**A real-time delivery dispatch board where dispatchers and boda riders share one live view of every job, even when a rider's connection drops.**

> 🚧 Work in progress. Day 1: monorepo scaffold, database schema, health checks, Socket.IO, CI.
>
> <!-- TODO: demo GIF here once the live job board works -->
>
> **Live demo:** _coming soon_

Dispatchers create delivery jobs and assign them to boda/parcel riders across Nairobi. Riders pick up, deliver, and update job status from their phones. Everyone sees changes instantly. The hard parts are concurrent edits (two dispatchers grabbing the same job) and riders on patchy mobile data whose updates arrive late, twice, or out of order.

## Features (roadmap)

- [x] npm workspaces monorepo: Fastify server, Next.js dashboard, shared zod schemas
- [x] Fastify + TypeScript server with validated config and graceful shutdown
- [x] PostgreSQL schema and migrations for riders, dispatchers, jobs (with a `version` column) and an append-only job event log (with `client_mutation_id` dedupe)
- [x] `/health` endpoint that checks Postgres and Redis
- [x] Socket.IO on the Fastify HTTP server with the Redis adapter and typed events (`server:hello`)
- [x] Dashboard page that shows live connection status (connected / reconnecting / disconnected)
- [x] CI: lint, format, typecheck, migration drift check, integration tests on real Postgres/Redis, builds, secret scanning
- [x] Dispatcher auth: argon2id passwords, 15-minute access JWTs, rotating refresh tokens with reuse detection, authenticated sockets that refresh their token without reconnecting, Next.js login page and route guard
- [x] Job CRUD: create, list (status filter, keyset pagination), edit and cancel, with the `CREATED → ASSIGNED → PICKED_UP → DELIVERED` lifecycle enforced (`409` otherwise), a `job_events` audit trail readable through `GET /v1/jobs/:id/events`, `GET /v1/jobs/:id` for a single job, and a dashboard form to create jobs with address search (OpenStreetMap via Photon, biased to Nairobi) that fills the coordinates
- [x] Live job board: `job:created` / `job:updated` events to a dispatch room (relayed across instances by the Redis adapter), a dashboard board with a column per status, and catch-up after a reconnect via `GET /v1/jobs/changes`
- [x] Optimistic concurrency: every edit and cancel sends the `baseVersion` it was made against; a stale one gets `409 VERSION_CONFLICT` with the current job, and the dashboard rebases non-overlapping edits automatically and asks the dispatcher about overlapping ones. Assigning a rider who is `BUSY` or already on an open job gets `409 RIDER_BUSY`
- [x] Offline mutation queue: the dashboard stores every create, edit and cancel in an IndexedDB outbox before sending it, replays the queue in order on reconnect, and shows an offline banner with the number of changes waiting. Each change carries a `clientMutationId`, so a replay is applied once
- [x] Riders and assignment: dispatchers add and edit riders (`/v1/riders`, a dashboard Riders page, `npm run rider:create`), assign from a picker on each new job (on-call riders first, through the outbox) and unassign before pickup. Riders sign in by phone with a one-time SMS code (`/v1/rider/auth/*`, SMS provider behind an interface: Africa's Talking, or the log in development), see their own open jobs, accept or decline them, mark them picked up and delivered, and go on or off call (`/v1/rider/*`). The board shows each job's rider, whether they accepted, who declined, and flags a job not accepted in time
- [x] Rider React Native app with offline support: Expo Router app (`apps/rider`) reusing `packages/shared`, with phone + SMS OTP sign-in (SecureStore tokens + auto-refresh), on-call / off-call toggle (`AVAILABLE` / `OFFLINE`), "My Jobs" list and job detail screens (accept, decline, picked up, delivered), an `expo-sqlite` offline outbox + job cache that queues updates in airplane mode and replays them with `clientMutationId` and rebase on reconnect, Expo Push / FCM notifications (`PUT /v1/rider/me/push-token`, `POST /v1/rider/notifications/:id/ack`) that open the assigned job from a closed app, and one-time Postgres-backed SMS fallback with parcel/pickup/drop-off and an accept link/code (`/v1/accept/:code`, `/v1/rider/jobs/accept-by-code`) when a push isn't acknowledged within `PUSH_ACK_FALLBACK_SECONDS` or the rider has no push token
- [ ] Rider location updates
- [ ] Presence (who's online, last seen)
- [ ] Load test (many sockets across multiple server instances)

## Quick start

Requires Node 24 (`nvm use`) and Docker.

```bash
npm install
cp apps/server/.env.example apps/server/.env
cp apps/web/.env.example apps/web/.env.local
cp apps/rider/.env.example apps/rider/.env
docker compose up -d     # Postgres + Redis
npm run build:shared     # server, web and rider import the compiled shared package
npm run db:migrate
# Create a dispatcher to log in with (prompts for the password)
npm run dispatcher:create -w @boda-dispatch/server -- --email you@example.com --name "Your Name"
# Optional: a rider to assign jobs to (or add riders on the dashboard's Riders page)
npm run rider:create -w @boda-dispatch/server -- --name "Otieno Ouma" --phone 0712345678
npm run dev:server       # http://localhost:4000/health
npm run dev:web          # http://localhost:3000
npm run dev:rider        # Expo dev server for apps/rider
```

## Scripts

Run from the repo root.

| Command                                                               | What it does                                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `npm run dev:server` / `npm run dev:web` / `npm run dev:rider`        | Start the server, dashboard, or Expo rider app                                        |
| `npm test`                                                            | Unit tests plus server integration tests (starts throwaway Postgres/Redis containers) |
| `npm run lint` / `npm run typecheck`                                  | Static checks across every workspace                                                  |
| `npm run format:check`                                                | Prettier check (`npm run format` to fix)                                              |
| `npm run db:generate`                                                 | Generate a SQL migration after editing `apps/server/src/db/schema.ts`                 |
| `npm run db:migrate`                                                  | Apply migrations to `DATABASE_URL`                                                    |
| `npm run build`                                                       | Build shared, server and web; the server's `npm start` applies migrations, then boots |
| `npm run rider:create -w @boda-dispatch/server -- --name … --phone …` | Add a rider from the command line (for seeding)                                       |

## Project structure

```
apps/
  server/               # Fastify + Socket.IO API
    src/
      app.ts            # App factory (used by server and tests)
      server.ts         # Entry point: listen + graceful shutdown
      config.ts         # zod-validated environment variables
      realtime/         # Socket.IO server + Redis adapter
      routes/           # HTTP routes (jobs, riders, rider app API, SMS accept)
      riders/           # Rider accounts
      push/             # Push senders (Expo Push / FCM, console)
      notifications/    # Push registration, ack, and SMS fallback worker
      sms/              # SMS senders (Africa's Talking, console)
      db/               # Drizzle schema, client, migration runner
    drizzle/            # Generated SQL migrations (committed)
    test/               # Vitest + Testcontainers integration tests
  web/                  # Next.js (App Router) dispatcher dashboard
  rider/                # Expo React Native rider app (expo-sqlite offline outbox + push)
packages/
  shared/               # zod schemas + types for socket events, jobs and notifications
```

## Trade-offs

Decisions and the reasons for them. This section grows as features land.

- **Optimistic concurrency (a `version` column) over last-write-wins or CRDTs.** A job has a small set of fields with real business meaning: who it's assigned to and where it is in its lifecycle.
  - _Last-write-wins_ needs no coordination, but a dispatcher's stale screen would silently undo someone else's change: assign a rider over another dispatcher's assignment, or reopen what a rider just picked up. Nobody would even know it happened.
  - _CRDTs_ merge every concurrent edit automatically and work fully offline, which suits text or counters. But "two dispatchers assigned the job to two different riders" has no correct automatic merge: some rule picks a winner, and the other rider rides out for nothing. The status lifecycle is also not mergeable: no CRDT can say whether `DELIVERED` and `CANCELLED` should combine.
  - _Optimistic concurrency_ makes every write name the `version` it was based on (`baseVersion`). The server writes only if that's still the current version (`UPDATE ... WHERE id = $1 AND version = $2`) and otherwise answers `409 VERSION_CONFLICT` with the job as it is now. The client then rebases, a three-way merge per field (`rebaseJobEdit` in `packages/shared`): a field only it changed is reapplied on the new version automatically; a field someone else already set to the same value is dropped; a field both changed differently goes to the dispatcher, who keeps theirs or applies their own over it. Conflicts on one job are rare, so the retry is cheap, and the dangerous case always reaches a human. Other `409`s (`JOB_CLOSED`, `INVALID_TRANSITION`, `RIDER_BUSY`) can't be fixed by a rebase, so the client shows them instead of retrying.
- **`client_mutation_id` + a unique index for offline replay.** Clients queue mutations while offline and replay them on reconnect. Because acks get lost, a mutation can arrive twice. Making the event-log insert the dedupe point means replays are idempotent without a separate idempotency store: the first event a mutation writes carries its id, and a repeat (checked under the job's row lock, or caught by the unique index when two copies of a create race) changes nothing and gets the original status code with the job as it is now, plus `Idempotent-Replayed: true`. The job as it is now, not as it was: clients keep the higher `version` anyway, so an old snapshot would only be replaced. The server checks that a repeat comes from the same dispatcher, for the same job (or, for a create, is a create); one that doesn't gets `400`. It does not compare request bodies, so a client must give every change a new id, as the dashboard does. A change that turned out to be a no-op is recorded too (an update with no changes), so its replay is recognised rather than judged against a job that has moved on.
- **An outbox, not "send now, queue on failure".** Every dashboard change goes into the IndexedDB queue first and is sent from there, so online and offline take the same path and the order of changes is the order they were made. A rebased retry keeps its mutation id, so a lost answer at any step is still deduped. A change that conflicts on replay stays in the queue, marked, until the dispatcher keeps theirs or applies their own, and later changes to the same job wait behind it (they were made on top of it); other jobs' changes carry on. The board shows each job with the dispatcher's waiting changes applied, and new changes are based on that view, so three offline edits to one job rebase onto each other instead of conflicting with themselves. Tabs share the queue, replay it one at a time under a Web Lock and tell each other about changes over a `BroadcastChannel`. Changes are stored per dispatcher and replay only for them. The page itself still needs the network to load: there is no service worker.
- **Photon for address search, called from the browser.** The API needs coordinates, so the new-job form searches as the dispatcher types and a chosen match fills the address, latitude and longitude. Photon is an OpenStreetMap geocoder built for type-ahead and needs no key; Nominatim's usage policy forbids autocomplete, and Google's geocoder costs money and ties the data to its maps. Results are biased to central Nairobi and limited to Kenya. Coordinates stay editable, with a link to check the pin on OpenStreetMap, and if the geocoder is down the form says so and still accepts typed coordinates. Addresses typed into the search go to the geocoder; `NEXT_PUBLIC_GEOCODER_URL` points it at a self-hosted Photon.
- **Unassign before pickup, not reassign in one step; no change of hands after pickup.** An `ASSIGNED` job can go back to `CREATED` (the dispatcher unassigns it, or the rider declines it), and from there it is assigned to someone else like any new job, so "who had it and why it moved" is two plain audit events and the busy-rider check runs once, in one place. Once a job is `PICKED_UP` the parcel is physically with the rider: handing it to another rider is a real-world handover that the dispatcher should arrange and record, so the job is cancelled and a new one created rather than silently switching riders. A rider can decline only before accepting; after that they call the dispatcher (`409 ALREADY_ACCEPTED`), so a promised job isn't dropped from a tap.
- **Accept and decline don't take a `baseVersion`.** They're about the assignment, which the server checks directly under the job's row lock (is it still assigned to this rider?), so a dispatcher fixing the parcel description meanwhile doesn't make a rider's accept bounce. Picked up and delivered do take one, like any status change, and go through the same rebase. Picking up records `acceptedAt` too, if the rider skipped accepting.
- **Rider sign-in by SMS code, not passwords.** Riders change phones and forget passwords; the phone number is already how the business knows them. A 6-digit code lives in Redis for 5 minutes (`RIDER_CODE_TTL_SECONDS`), stored as an HMAC, used once, and gone after 5 wrong tries (`RIDER_CODE_MAX_ATTEMPTS`); requests are limited per phone (`RIDER_CODE_MAX_PER_PHONE`) and per IP (`RIDER_MAX_REQUESTS_PER_IP`, 300 by default: well above dispatchers' cap because a carrier puts many riders' phones behind one public IP), since each costs an SMS. Asking for a code always answers `202`, so the endpoint doesn't reveal who is a rider. Rider tokens are the same short JWT + rotating refresh token scheme as dispatchers', with a `role: "rider"` claim and refresh tokens owned by the rider; a rider's token on a dispatcher route gets `403`, and the two kinds of refresh token are never accepted at each other's endpoint. The SMS provider sits behind an `SmsSender` interface: `SMS_PROVIDER=africastalking` with `AFRICASTALKING_USERNAME` / `AFRICASTALKING_API_KEY` (username `sandbox` for their sandbox), or `console`, which only logs (development).
- **"Overdue" is shown, not acted on.** A job assigned but not accepted within `NEXT_PUBLIC_ACCEPT_OVERDUE_MINUTES` (default 5) turns red on the board so staff can call the rider or reassign. The server doesn't unassign on its own: the rider may be on their way and just not have tapped, and only a person can tell.
- **Socket.IO over raw WebSockets.** The board needs reconnection with backoff, rooms (per job, per rider), acknowledgements and a long-polling fallback for restrictive mobile networks. With raw `ws` we would rebuild all of that. The cost is a custom protocol, so clients must use a Socket.IO client, which is fine because we own every client.
- **Redis adapter for horizontal scale.** With more than one server instance, a broadcast from instance A must reach sockets connected to instance B. `@socket.io/redis-adapter` relays broadcasts through Redis pub/sub. The same Redis will later back presence. Running several instances also needs sticky sessions for the long-polling transport (or websocket-only clients).
- **PostgreSQL over MongoDB.** The core guarantees are relational: foreign keys from jobs to riders and dispatchers, check constraints (an assigned job must have a rider), a unique index for mutation dedupe, and conditional updates for optimistic concurrency, all inside transactions with the event log.
- **Short-lived access JWTs, rotating refresh tokens.** Access tokens last 15 minutes and are never stored server-side. Refresh tokens are random, stored only as SHA-256 hashes, and work once: each refresh issues a successor in the same family, and presenting a used token revokes the whole family (it was copied). On the dashboard the refresh token lives in an httpOnly, SameSite=Lax cookie on the dashboard's own origin, set by Next.js route handlers that proxy to the API, so page JavaScript only ever sees the access token. Tabs serialise refreshes with a Web Lock so they don't trip reuse detection on each other. A token re-presented within 30 seconds of its first use (`REFRESH_REUSE_GRACE_SECONDS`) is treated as a lost response and rotated again, so a reload mid-refresh doesn't end the session. Logins are rate-limited in Redis per IP and per email before any argon2 work (`LOGIN_MAX_ATTEMPTS_PER_IP`, `LOGIN_MAX_ATTEMPTS_PER_EMAIL`, `LOGIN_RATE_WINDOW_SECONDS`; set `TRUST_PROXY=true` behind a proxy).
- **Socket auth at the handshake, refresh in place.** A socket must present a valid access token to connect. Before the token expires, the client sends `auth:refresh` with its next token; the server swaps it in and the socket keeps its id and rooms. A socket whose token runs out unrefreshed gets `auth:expired` and is disconnected, so revoking a session (logout, reuse) cuts off its sockets within one token lifetime.
- **Status transitions enforced in one place, under a row lock as well as the version check.** The lifecycle is a table in `packages/shared` (`JOB_TRANSITIONS`), so the server enforces it and the dashboard can offer only valid moves. Every change runs in one transaction that does `SELECT ... FOR UPDATE`, checks `baseVersion`, the transition and the rider against the locked row, updates it with the `version` compare-and-swap and appends to `job_events`. The lock is held only for that short transaction, never across a user's think time, so this is still optimistic concurrency from the client's point of view. The lock lets the server tell the loser _why_ it lost (closed job, invalid move or stale version) from one consistent read, and keeps the audit trail in step with the job. Assigning also locks the rider's row and refuses a rider who is `BUSY` or already holds an `ASSIGNED` / `PICKED_UP` job, so two jobs racing for one rider can't both get them.
- **Keyset pagination with the last job's id as the cursor.** `GET /v1/jobs` orders by `(created_at, id)` and compares against the cursor job's own row inside Postgres, so ties and microsecond timestamps can't skip or repeat a row (a timestamp round-tripped through JavaScript would lose precision), and new jobs arriving mid-scroll don't shift pages the way `OFFSET` does.
- **Live events carry the whole job; clients keep the higher `version`.** After each committed write the server emits `job:created` or `job:updated` with the job as it now is (nothing is emitted for a no-op edit or a rejected one). Events can arrive twice or out of order, so the board replaces a job only when the incoming `version` is higher; applying an event twice is harmless.
- **Resync by `updated_at`, with an overlap.** Events sent while a dispatcher was disconnected are gone, so on every (re)connect the board calls `GET /v1/jobs/changes?since=` with the newest `updated_at` it has seen, minus 10 seconds. `updated_at` is the time a transaction began, so a slow transaction can commit after a later one the client already saw; the overlap catches those and the version check drops the repeats. The first load reads the newest 500 jobs over `GET /v1/jobs`, so very old delivered or cancelled jobs are not on the board.
- **Shared zod schemas in a workspace package.** The server, the dashboard and (later) the rider app validate the same payloads with the same code, and socket events are typed end to end.
- **Tests run against real Postgres and Redis (Testcontainers), not mocks.** The guarantees above come from database constraints and Redis pub/sub. Mocks would test none of them.
- **Rider offline outbox backed by `expo-sqlite`, not in-memory state.** Every rider action (accept, decline, picked up, delivered, on/off call) is written to SQLite first alongside a local job cache, shown optimistically, and replayed FIFO with its `clientMutationId` once NetInfo / foreground / socket reconnect sees the network return. Even restarting the app in airplane mode preserves pending deliveries. On `409 VERSION_CONFLICT` (e.g. a dispatcher edited the parcel note while the rider was offline), the rider outbox rebases `baseVersion` onto the server's latest job and retries with the same `clientMutationId`.
- **Push notifications with Postgres-backed one-time SMS fallback.** Push delivery sits behind a `PushSender` interface (`PUSH_PROVIDER=expo` for Expo Push / FCM, or `console` in dev). Each assignment creates an `assignment_notifications` row with `sms_due_at = now() + PUSH_ACK_FALLBACK_SECONDS` (or `now()` when the rider has no push token or push fails). When the rider's phone receives or taps the push, it calls `POST /v1/rider/notifications/:id/ack`; a push that arrives while the app is backgrounded is acknowledged by a background task through the unauthenticated `POST /v1/notifications/:id/ack` (the random notification id, sent only in the push, is the proof). Accepting/declining/unassigning cancels the fallback too. Otherwise a polling worker claims overdue rows under `FOR UPDATE SKIP LOCKED`, stamps `sms_sent_at` before sending so multiple instances never send twice (a failed provider call releases the claim and retries after `SMS_FALLBACK_RETRY_SECONDS`), and texts parcel, pickup, drop-off, and an accept link/code. Only the newest code for a job works, for at most 24 hours, and lookups are rate-limited. `GET /v1/accept/:code` renders a confirmation page without mutating state so SMS link previewers never auto-accept a job; `POST /v1/accept/:code` (and `POST /v1/rider/jobs/accept-by-code`) performs the accept.
- **Migrations run on start-up.** On a single-instance free-tier deploy, this guarantees the schema matches the code. With multiple instances it would move to a separate release step.

## Deployment

- **Server:** `render.yaml` is a Render Blueprint that creates the web service (Docker, built from the root `Dockerfile`), PostgreSQL and Key Value (Redis). Connect the repo in Render → **New → Blueprint**, then set `CORS_ORIGINS` to the dashboard's URL (`JWT_SECRET` is generated for you). Create dispatchers from the service's shell with `node dist/scripts/create-dispatcher.js --email … --name …`.
- **Dashboard:** deploy `apps/web` to Vercel (set the project root directory to `apps/web`; its `prebuild` script compiles `packages/shared` first) with `NEXT_PUBLIC_SERVER_URL` pointing at the Render service.
- **Rider App (Android APK via EAS):** `apps/rider/eas.json` defines `preview` (installable Android `.apk`) and `production` (`app-bundle`) profiles. To build an Android APK:
  1. In `apps/rider`, run `npx eas-cli login` and `npx eas-cli init` (set `EXPO_PUBLIC_EAS_PROJECT_ID` and `EXPO_PUBLIC_API_URL` in EAS environment variables / `.env`).
  2. For FCM push notifications on Android, add your Firebase `google-services.json` (or upload FCM v1 service account credentials via `npx eas-cli credentials -p android`) and set `PUSH_PROVIDER=expo` on the server.
  3. Build the APK: `cd apps/rider && npx eas-cli build --platform android --profile preview`.
  - **Android APK:** [Download APK](https://expo.dev/artifacts/eas/aCSC5b0HBY2X1MZIYC5iDWDFU705ikrhqpjqJE1dGSU.apk) ([EAS build](https://expo.dev/accounts/iochieng1/projects/boda-dispatch-rider/builds/77a49586-a69e-488e-9147-3fea0a5d1705))

## License

MIT
