/**
 * backfill.service.ts — one-off repair for rows uploaded while the integer
 * DICOM tags were mis-parsed (Orthanc returns IS/US values as strings, the old
 * parser expected numbers), which left instance_number, rows_count and
 * cols_count (and number_of_images) NULL. With instance_number NULL the instances endpoint
 * falls back to upload order, which scrambles the viewer's MPR volume.
 *
 * Re-reads each affected instance's tags from Orthanc and fills only the
 * columns still NULL. Only rows missing instance_number/rows_count/cols_count
 * are scanned; number_of_images is filled opportunistically when Orthanc has
 * it, but never triggers a scan (study-level tag, usually absent per instance).
 * Idempotent; `dryRun` reports without writing. Orthanc 404s (instance deleted)
 * are counted as `missing`; other read errors as `failed`, and
 * `maxConsecutiveFailures` of them in a row abort the run (Orthanc down).
 * Run it with `node dist/cli/backfill-instance-metadata.js [--dry-run]`.
 */
import { orthancClient } from "../../clients/orthanc.client";
import { extractDicomInt } from "../../shared/dicom-tags";
import * as repo from "./upload.repository";

export interface BackfillOptions {
  dryRun: boolean;
  /** Rows fetched per page; one Orthanc request per row. */
  batchSize?: number;
  /** Progress/diagnostic sink; never receives tag values beyond integers. */
  log?: (line: string) => void;
  /** Abort (throw) after this many consecutive non-404 Orthanc failures. Default 20. */
  maxConsecutiveFailures?: number;
}

export interface BackfillReport {
  dryRun: boolean;
  /** Rows with instance_number, rows_count or cols_count NULL. */
  scanned: number;
  /** Rows where Orthanc supplied at least one missing value. In dry-run: rows that WOULD be updated (nothing is written). */
  updated: number;
  /** Rows where Orthanc had nothing to add (tag absent there too). */
  unchanged: number;
  /** Orphan rows: Orthanc answered 404 (instance deleted). Not an error. */
  missing: number;
  /** Rows whose tags could not be read for any other reason (errors, timeouts). */
  failed: number;
}

export async function backfillInstanceMetadata(
  opts: BackfillOptions,
): Promise<BackfillReport> {
  const batchSize = opts.batchSize ?? 200;
  const log = opts.log ?? (() => {});
  const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? 20;
  let consecutiveFailures = 0;
  const report: BackfillReport = {
    dryRun: opts.dryRun,
    scanned: 0,
    updated: 0,
    unchanged: 0,
    missing: 0,
    failed: 0,
  };

  let afterId = 0;
  for (;;) {
    const page = await repo.findRowsMissingIntMetadata(afterId, batchSize);
    if (page.length === 0) break;
    afterId = page[page.length - 1].id;

    for (const row of page) {
      report.scanned++;
      let tags: Record<string, any>;
      try {
        ({ data: tags } = await orthancClient.getInstanceTags(
          row.orthanc_instance_id,
        ));
      } catch (err: any) {
        const status = err?.response?.status;
        log(
          `[backfill] row ${row.id}: cannot read tags (HTTP ${status ?? "?"})`,
        );
        if (status === 404) {
          // Orphan: the instance no longer exists in Orthanc. Not an outage.
          report.missing++;
          consecutiveFailures = 0;
          continue;
        }
        report.failed++;
        if (++consecutiveFailures >= maxConsecutiveFailures) {
          throw new Error(
            `${consecutiveFailures} consecutive Orthanc failures (last: ${err?.message ?? "unknown"}); is Orthanc down? Re-run is safe.`,
          );
        }
        continue;
      }
      consecutiveFailures = 0;

      const found = {
        instanceNumber: extractDicomInt(tags, "0020,0013"),
        rows: extractDicomInt(tags, "0028,0010"),
        cols: extractDicomInt(tags, "0028,0011"),
        numberOfImages: extractDicomInt(tags, "0020,1208"),
      };
      const fillsSomething =
        (row.instance_number === null && found.instanceNumber !== null) ||
        (row.rows_count === null && found.rows !== null) ||
        (row.cols_count === null && found.cols !== null);
      // number_of_images is only filled opportunistically alongside the
      // columns above (COALESCE in the repository never overwrites it).

      if (!fillsSomething) {
        report.unchanged++;
        continue;
      }
      report.updated++;
      if (!opts.dryRun) await repo.fillIntMetadata(row.id, found);
    }
    log(`[backfill] scanned ${report.scanned} rows so far`);
  }
  return report;
}
