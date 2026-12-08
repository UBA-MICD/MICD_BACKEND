/**
 * Entry point for the instance-metadata backfill (see
 * modules/upload/backfill.service.ts). Inside the backend container:
 *
 *   node dist/cli/backfill-instance-metadata.js --dry-run   # report only
 *   node dist/cli/backfill-instance-metadata.js             # write
 *
 * Prints a JSON report on stdout; exits non-zero if any row failed.
 */
import { pool } from "../db/pool";
import { backfillInstanceMetadata } from "../modules/upload/backfill.service";

async function main(): Promise<number> {
  const dryRun = process.argv.includes("--dry-run");
  try {
    const report = await backfillInstanceMetadata({
      dryRun,
      log: (line) => console.error(line),
    });
    console.log(JSON.stringify(report, null, 2));
    return report.failed > 0 ? 1 : 0;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("[backfill] aborted:", err?.message ?? err);
    process.exit(2);
  },
);
