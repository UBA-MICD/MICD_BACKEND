/**
 * dicom-tags.ts — pure readers for the tag map Orthanc returns from
 * `GET /instances/{id}/tags` (non-simplified form).
 *
 * In that form every leaf tag looks like `{ Name, Type: "String", Value }`,
 * and `Value` is **always a string**, numeric VRs included: an IS
 * (Integer String) such as InstanceNumber arrives as `"20"`, a US such as
 * Rows as `"256"`. Multi-valued elements are backslash-joined (`"1\\2"`).
 *
 * Kept free of express/axios/pg so it can be unit-tested without those deps.
 */

/**
 * Parse an integer-valued DICOM element. Accepts the Orthanc string form
 * (`"20"`, `" 20 "`, `"+20"`, `"20\\21"` → first value), a plain number, or an
 * array of either (DICOMweb JSON). Returns null when absent, empty or not an
 * integer — never NaN, never a truncated float.
 */
export function parseDicomInt(raw: unknown): number | null {
  let v: unknown = raw;
  if (Array.isArray(v)) v = v[0];
  if (typeof v === "number") return Number.isInteger(v) ? v : null;
  if (typeof v !== "string") return null;
  const first = v.split("\\")[0].trim();
  if (!/^[+-]?\d+$/.test(first)) return null;
  const n = Number(first);
  return Number.isSafeInteger(n) ? n : null;
}

/** Read one tag from an Orthanc tag map as an integer (see {@link parseDicomInt}). */
export function extractDicomInt(
  tags: Record<string, any> | null | undefined,
  tag: string,
): number | null {
  return parseDicomInt(tags?.[tag]?.Value);
}
