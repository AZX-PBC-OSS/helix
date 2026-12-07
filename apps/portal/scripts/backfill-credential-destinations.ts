import { destinationCutover } from "../src/connections/destinationCutover.js";
import { createPrismaClient } from "../src/db/client.js";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length > 1 || args.some((arg) => arg !== "--apply")) {
  throw new Error("Use no arguments for preflight, or --apply for the one-time cutover");
}

const db = createPrismaClient();
try {
  const decisions = await destinationCutover(db, args.includes("--apply"));
  console.log(JSON.stringify({ decisions, count: decisions.length }, null, 2));
} finally {
  await db.$disconnect();
}
