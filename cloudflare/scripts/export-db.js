// Turns the Python version's database into a file for D1. It REPLACES everything in D1.
//   node scripts/export-db.js ../data/jobs.db import.sql
//   npx wrangler d1 execute job-search-agent --remote --file import.sql
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const COLUMNS = ["id", "url", "source_name", "keyword", "status", "title", "company", "location", "country",
  "tier", "sponsorship", "description", "score", "reason", "reject_reason", "attempts", "last_error",
  "first_seen", "processed_at", "notified_at"];

const [, , input, output] = process.argv;
if (!input || !output) throw new Error("Usage: node scripts/export-db.js <jobs.db> <output.sql>");
const literal = (value) =>
  value === null ? "NULL" : typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`;

const db = new DatabaseSync(input, { readOnly: true });
const rows = db.prepare(`SELECT ${COLUMNS.join(", ")} FROM jobs ORDER BY id`).all();
const inserts = rows.map((row) =>
  `INSERT INTO jobs (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((name) => literal(row[name])).join(", ")});`);
writeFileSync(output, ["DELETE FROM jobs;", "DELETE FROM runs;", ...inserts, ""].join("\n"));
console.log(`${rows.length} jobs written to ${output}`);
