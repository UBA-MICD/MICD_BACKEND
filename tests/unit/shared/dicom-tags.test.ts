import { extractDicomInt, parseDicomInt } from "../../../src/shared/dicom-tags";

describe("parseDicomInt", () => {
  it.each([
    ["20", 20],
    [" 20 ", 20],
    ["+20", 20],
    ["-3", -3],
    ["0", 0],
    ["007", 7],
    ["20\\21", 20], // multi-valued: first value
  ])("parses the Orthanc string form %j → %d", (raw, expected) => {
    expect(parseDicomInt(raw)).toBe(expected);
  });

  it("accepts a plain integer and DICOMweb-style arrays", () => {
    expect(parseDicomInt(512)).toBe(512);
    expect(parseDicomInt([512])).toBe(512);
    expect(parseDicomInt(["512"])).toBe(512);
  });

  it.each([
    [undefined],
    [null],
    [""],
    ["   "],
    ["abc"],
    ["1.5"],
    ["12abc"],
    [1.5],
    [Number.NaN],
    [[]],
    [{}],
    ["99999999999999999999"], // beyond safe integer range
  ])("returns null for %j", (raw) => {
    expect(parseDicomInt(raw)).toBeNull();
  });
});

describe("extractDicomInt", () => {
  // Captured from a real Orthanc 24.1 `GET /instances/{id}/tags` response.
  const ORTHANC_TAGS = {
    "0020,0013": { Name: "InstanceNumber", Type: "String", Value: "20" },
    "0028,0010": { Name: "Rows", Type: "String", Value: "256" },
    "0020,1208": {
      Name: "NumberOfStudyRelatedInstances",
      Type: "String",
      Value: "101",
    },
  };

  it("reads integer tags from a real Orthanc tag map", () => {
    expect(extractDicomInt(ORTHANC_TAGS, "0020,0013")).toBe(20);
    expect(extractDicomInt(ORTHANC_TAGS, "0028,0010")).toBe(256);
    expect(extractDicomInt(ORTHANC_TAGS, "0020,1208")).toBe(101);
  });

  it("returns null for a missing tag or a missing map", () => {
    expect(extractDicomInt(ORTHANC_TAGS, "0028,0011")).toBeNull();
    expect(extractDicomInt({}, "0020,0013")).toBeNull();
    expect(extractDicomInt(undefined, "0020,0013")).toBeNull();
  });
});
