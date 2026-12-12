# Backfill of instance metadata

## Why

Orthanc returns `IS`/`US` DICOM tag values (InstanceNumber, Rows, Columns) as
strings. The old upload parser expected numbers and stored `instance_number`,
`rows_count` and `cols_count` as `NULL`. With `instance_number` NULL the
instances endpoint falls back to upload order, so studies are listed out of
order and the viewer builds a scrambled MPR volume. The parser is fixed; rows
uploaded before the fix still need repair.

## When

Once after deploying the parser fix, on every environment that has studies
uploaded before it. It is safe to run again at any time.

## How

From the backend checkout on the host running the stack:

```bash
make backfill-instance-metadata-dry   # 1. report only, nothing is written
make backfill-instance-metadata       # 2. write
```

(Equivalent to `docker exec micd-backend node dist/cli/backfill-instance-metadata.js [--dry-run]`.)

Always run the dry run first and compare its report with what you expect
(e.g. `SELECT count(*) FROM studies WHERE instance_number IS NULL OR rows_count IS NULL OR cols_count IS NULL`).

The JSON report on stdout has:

| field       | meaning                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------- |
| `scanned`   | rows with `instance_number`, `rows_count` or `cols_count` NULL                           |
| `updated`   | rows Orthanc could fill (in dry-run: rows that **would** be updated)                     |
| `unchanged` | rows where Orthanc does not have the tags either                                         |
| `missing`   | orphan rows: Orthanc answered 404 (instance deleted there). Not an error                 |
| `failed`    | rows whose tags could not be read for another reason                                     |

Only NULL columns are filled (never overwritten). `number_of_images` is filled
opportunistically when Orthanc has it, but does not select rows (it is a
study-level tag, usually absent per instance).

## Exit codes

- `0` — finished, no `failed` rows (`missing` orphans do not count).
- `1` — finished, but `failed > 0`: check Orthanc and re-run.
- `2` — aborted: DB error, or 20 consecutive non-404 Orthanc failures
  (Orthanc probably down). Nothing is lost; fix the cause and re-run.

## Safety

Idempotent and resumable: each run only touches rows still missing values.
