/**
 * backfill.service.ts — one-off repair for rows uploaded while the integer
 * DICOM tags were mis-parsed (Orthanc returns IS/US values as strings, the old
 * parser expected numbers), which left instance_number, rows_count, cols_count
 * and number_of_images NULL. With instance_number NULL the instances endpoint
 * falls back to upload order, which scrambles the viewer's MPR volume.
 *
 * Re-reads each affected instance's tags from Orthanc and fills only the
 * columns still NULL. Idempotent; `dryRun` reports without writing.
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
}

export interface BackfillReport {
  dryRun: boolean;
  /** Rows with at least one integer column NULL. */
  scanned: number;
  /** Rows where Orthanc supplied at least one missing value (written unless dryRun). */
  updated: number;
  /** Rows where Orthanc had nothing to add (tag absent there too). */
  unchanged: number;
  /** Rows whose tags could not be read from Orthanc (e.g. instance deleted). */
  failed: number;
}

export async function backfillInstanceMetadata(
  opts: BackfillOptions,
): Promise<BackfillReport> {
  const batchSize = opts.batchSize ?? 200;
  const log = opts.log ?? (() => {});
  const report: BackfillReport = {
    dryRun: opts.dryRun,
    scanned: 0,
    updated: 0,
    unchanged: 0,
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
        report.failed++;
        log(
          `[backfill] row ${row.id}: cannot read tags (HTTP ${err?.response?.status ?? "?"})`,
        );
        continue;
      }

      const found = {
        instanceNumber: extractDicomInt(tags, "0020,0013"),
        rows: extractDicomInt(tags, "0028,0010"),
        cols: extractDicomInt(tags, "0028,0011"),
        numberOfImages: extractDicomInt(tags, "0020,1208"),
      };
      const fillsSomething =
        (row.instance_number === null && found.instanceNumber !== null) ||
        (row.rows_count === null && found.rows !== null) ||
        (row.cols_count === null && found.cols !== null) ||
        (row.number_of_images === null && found.numberOfImages !== null);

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
