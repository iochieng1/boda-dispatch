import { parseArgs } from "node:util";

import { createRiderInputSchema } from "@boda-dispatch/shared";

import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { createRider } from "../riders/service.js";

/**
 * Creates a rider, for seeding a database. Dispatchers normally add riders
 * from the dashboard's Riders page.
 *
 *   npm run rider:create -w @boda-dispatch/server -- \
 *     --name "Otieno Ouma" --phone 0712345678
 *
 * The rider signs in to the app with that phone and a code sent by SMS.
 */
const { values } = parseArgs({
  options: {
    name: { type: "string" },
    phone: { type: "string" },
  },
});

const input = createRiderInputSchema.safeParse({
  name: values.name,
  phone: values.phone,
});
if (!input.success) {
  console.error("Usage: rider:create --name <name> --phone <Kenyan mobile>");
  for (const issue of input.error.issues) {
    console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

const { db, sql } = createDb(loadConfig().DATABASE_URL);
try {
  const result = await createRider(db, input.data);
  if (result.kind !== "ok") {
    console.error("Another rider already has this phone number");
    process.exitCode = 1;
  } else {
    console.log(
      `Created rider ${result.rider.name} (${result.rider.phone}, ${result.rider.id})`,
    );
  }
} finally {
  await sql.end();
}
