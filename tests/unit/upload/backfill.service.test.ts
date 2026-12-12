/**
 * Unit tests for backfill.service — repairing integer columns left NULL by the
 * old Orthanc tag parser. Orthanc client and repository are mocked; the SQL
 * itself is covered by tests/integration/upload.integration.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";

jest.mock("../../../src/clients/orthanc.client", () => ({
  orthancClient: { getInstanceTags: jest.fn() },
}));
jest.mock("../../../src/modules/upload/upload.repository");

import * as repo from "../../../src/modules/upload/upload.repository";
import { backfillInstanceMetadata } from "../../../src/modules/upload/backfill.service";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { orthancClient } = jest.requireMock(
  "../../../src/clients/orthanc.client",
) as any;
const mockRepo = repo as jest.Mocked<typeof repo>;

/** Orthanc's real tag shape: every Value is a string. */
function orthancTags(n: number) {
  return {
    "0020,0013": { Name: "InstanceNumber", Type: "String", Value: String(n) },
    "0028,0010": { Name: "Rows", Type: "String", Value: "256" },
    "0028,0011": { Name: "Columns", Type: "String", Value: "256" },
    "0020,1208": {
      Name: "NumberOfStudyRelatedInstances",
      Type: "String",
      Value: "90",
    },
  };
}

function nullRow(id: number): repo.IntMetadataRow {
  return {
    id,
    orthanc_instance_id: `inst-${id}`,
    instance_number: null,
    rows_count: null,
    cols_count: null,
    number_of_images: null,
  };
}

/** Serve `rows` through the keyset pagination the service drives. */
function serveRows(rows: repo.IntMetadataRow[]) {
  mockRepo.findRowsMissingIntMetadata.mockImplementation(
    async (afterId: number, limit: number) =>
      rows.filter((r) => r.id > afterId).slice(0, limit),
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  mockRepo.fillIntMetadata.mockResolvedValue(undefined);
});

describe("backfillInstanceMetadata", () => {
  it("fills the NULL columns from Orthanc's string tags", async () => {
    serveRows([nullRow(1), nullRow(2)]);
    orthancClient.getInstanceTags.mockImplementation(async (id: string) => ({
      data: orthancTags(Number(id.split("-")[1]) * 10),
    }));

    const report = await backfillInstanceMetadata({ dryRun: false });

    expect(report).toEqual({
      dryRun: false,
      scanned: 2,
      updated: 2,
      unchanged: 0,
      missing: 0,
      failed: 0,
    });
    expect(mockRepo.fillIntMetadata).toHaveBeenCalledWith(1, {
      instanceNumber: 10,
      rows: 256,
      cols: 256,
      numberOfImages: 90,
    });
    expect(mockRepo.fillIntMetadata).toHaveBeenCalledWith(2, {
      instanceNumber: 20,
      rows: 256,
      cols: 256,
      numberOfImages: 90,
    });
  });

  it("dry run reports what would change but writes nothing", async () => {
    serveRows([nullRow(1)]);
    orthancClient.getInstanceTags.mockResolvedValue({ data: orthancTags(5) });

    const report = await backfillInstanceMetadata({ dryRun: true });

    expect(report).toMatchObject({ dryRun: true, scanned: 1, updated: 1 });
    expect(mockRepo.fillIntMetadata).not.toHaveBeenCalled();
  });

  it("walks every page via keyset pagination", async () => {
    serveRows([1, 2, 3, 4, 5].map(nullRow));
    orthancClient.getInstanceTags.mockResolvedValue({ data: orthancTags(1) });

    const report = await backfillInstanceMetadata({
      dryRun: false,
      batchSize: 2,
    });

    expect(report.scanned).toBe(5);
    expect(mockRepo.findRowsMissingIntMetadata.mock.calls).toEqual([
      [0, 2],
      [2, 2],
      [4, 2],
      [5, 2],
    ]);
  });

  it("counts a row as unchanged when Orthanc lacks the missing tags too", async () => {
    // cols_count is NULL, and Orthanc does not have it either.
    serveRows([
      {
        ...nullRow(1),
        instance_number: 3,
        rows_count: 256,
      },
    ]);
    const tags: any = orthancTags(3);
    delete tags["0028,0011"];
    orthancClient.getInstanceTags.mockResolvedValue({ data: tags });

    const report = await backfillInstanceMetadata({ dryRun: false });

    expect(report).toMatchObject({ scanned: 1, updated: 0, unchanged: 1 });
    expect(mockRepo.fillIntMetadata).not.toHaveBeenCalled();
  });

  it("counts a 404 as missing (orphan), not failed, and keeps going", async () => {
    serveRows([nullRow(1), nullRow(2)]);
    orthancClient.getInstanceTags
      .mockRejectedValueOnce(
        Object.assign(new Error("nf"), { response: { status: 404 } }),
      )
      .mockResolvedValueOnce({ data: orthancTags(2) });
    const log = jest.fn();

    const report = await backfillInstanceMetadata({ dryRun: false, log });

    expect(report).toMatchObject({
      scanned: 2,
      updated: 1,
      missing: 1,
      failed: 0,
    });
    expect(mockRepo.fillIntMetadata).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("HTTP 404"));
  });

  it("counts non-404 errors as failed", async () => {
    serveRows([nullRow(1)]);
    orthancClient.getInstanceTags.mockRejectedValue(
      Object.assign(new Error("boom"), { response: { status: 500 } }),
    );

    const report = await backfillInstanceMetadata({ dryRun: false });

    expect(report).toMatchObject({ scanned: 1, missing: 0, failed: 1 });
  });

  it("aborts after N consecutive non-404 failures", async () => {
    serveRows([1, 2, 3, 4, 5, 6].map(nullRow));
    orthancClient.getInstanceTags.mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(
      backfillInstanceMetadata({ dryRun: false, maxConsecutiveFailures: 3 }),
    ).rejects.toThrow(/3 consecutive Orthanc failures/);
    expect(orthancClient.getInstanceTags).toHaveBeenCalledTimes(3);
  });

  it("a success (or a 404) resets the consecutive-failure counter", async () => {
    serveRows([1, 2, 3, 4, 5].map(nullRow));
    const err = () => new Error("timeout");
    orthancClient.getInstanceTags
      .mockRejectedValueOnce(err())
      .mockRejectedValueOnce(err())
      .mockResolvedValueOnce({ data: orthancTags(3) })
      .mockRejectedValueOnce(err())
      .mockRejectedValueOnce(err());

    const report = await backfillInstanceMetadata({
      dryRun: false,
      maxConsecutiveFailures: 3,
    });

    expect(report).toMatchObject({ scanned: 5, updated: 1, failed: 4 });
  });

  it("does nothing when no row is missing metadata", async () => {
    serveRows([]);

    const report = await backfillInstanceMetadata({ dryRun: false });

    expect(report.scanned).toBe(0);
    expect(orthancClient.getInstanceTags).not.toHaveBeenCalled();
  });
});
