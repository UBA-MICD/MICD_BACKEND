import axios from 'axios'
import { EventEmitter } from 'events'
import { pool } from '../../../src/db/pool'
import * as zenodoService from '../../../src/modules/zenodo/zenodo.service'
import { importFromZenodo } from '../../../src/modules/zenodo/zenodo-import.service'

jest.mock('axios')
jest.mock('../../../src/db/pool', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }))
jest.mock('../../../src/modules/zenodo/zenodo.service', () => ({
  getStoredToken: jest.fn(),
  ZENODO_ENVIRONMENTS: ['sandbox', 'production'],
}))
jest.mock('../../../src/shared/audit', () => ({
  AUDIT_ACTIONS: {
    ZENODO_IMPORT_STARTED: 'ZENODO_IMPORT_STARTED',
    ZENODO_IMPORT_COMPLETED: 'ZENODO_IMPORT_COMPLETED',
  },
}))
jest.mock('../../../src/modules/zenodo/zenodo-rate-limit.service', () => ({
  throttle: jest.fn().mockResolvedValue(undefined),
  THROTTLE_AT: 50,
  FIFTY_GB: 50 * 1024 * 1024 * 1024,
}))

const mockedAxios = axios as jest.Mocked<typeof axios>
const poolQuery = pool.query as jest.Mock
const mockedGetStoredToken = zenodoService.getStoredToken as jest.Mock

const RECORD_ID = 1234567
const FAKE_STREAM = { pipe: jest.fn() }

// Fake unzipper.Parse() output: an EventEmitter standing in for the parser
// (with the pause/resume the real code calls) that emits 'entry' events for
// each fixture, deferred so the real code's .on('entry'/'finish'/'error')
// handlers are registered first. Non-dcm entries are drained immediately;
// .dcm entries emit 'data' + 'end' on their own EventEmitter, same protocol
// bufferEntry() expects from a real unzipper.Entry.
function makeZipStream(entries: { path: string; content?: string }[]) {
  const parser = Object.assign(new EventEmitter(), {
    pause: jest.fn(),
    resume: jest.fn(),
  })

  setImmediate(() => {
    for (const def of entries) {
      const entry = Object.assign(new EventEmitter(), {
        path: def.path,
        autodrain: jest.fn(),
      })
      parser.emit('entry', entry)
      if (def.content !== undefined) {
        setImmediate(() => {
          entry.emit('data', Buffer.from(def.content as string))
          entry.emit('end')
        })
      }
    }
    setImmediate(() => parser.emit('finish'))
  })

  return { pipe: () => parser }
}

const ORTHANC_OK = { ID: 'inst-abc', ParentStudy: 'study-xyz', Status: 'Success' }
const ORTHANC_ALREADY_STORED = { ID: 'inst-abc', ParentStudy: 'study-xyz', Status: 'AlreadyStored' }

const TAGS = {
  '0008,0018': { Value: 'sop-uid-123' },
  '0020,000d': { Value: 'study-uid-456' },
  '0010,0010': { Value: 'Doe^John' },
  '0010,0020': { Value: 'PAT001' },
  '0008,0020': { Value: '20240601' },
  '0008,1030': { Value: 'Chest CT' },
  '0008,0060': { Value: 'CT' },
  '0020,0013': { Name: 'InstanceNumber', Type: 'String', Value: '3' },
  '0028,0010': { Name: 'Rows', Type: 'String', Value: '512' },
  '0028,0011': { Name: 'Columns', Type: 'String', Value: '256' },
}

const IMPORT_OPTS = {
  recordId: RECORD_ID,
  environment: 'sandbox' as const,
  files: [{ fileKey: 'scan_001.dcm', fileSize: 2097152 }],
  overwriteDuplicates: false,
  userId: 1,
  ip: '127.0.0.1',
}

function setupHappyPath() {
  mockedGetStoredToken.mockResolvedValue(null)

  poolQuery
    .mockResolvedValueOnce({ rows: [{ id: 42 }] })          // INSERT zenodo_imports
    .mockResolvedValueOnce({ rows: [] })                    // audit log STARTED
    .mockResolvedValueOnce({ rows: [] })                    // INSERT import_file
    .mockResolvedValueOnce({ rows: [] })                    // UPDATE status=downloading
    .mockResolvedValueOnce({ rows: [] })                    // INSERT into studies
    .mockResolvedValueOnce({ rows: [] })                    // UPDATE import_file=imported
    .mockResolvedValueOnce({ rows: [] })                    // UPDATE zenodo_imports completed
    .mockResolvedValueOnce({ rows: [] })                    // audit log COMPLETED

  mockedAxios.get
    .mockResolvedValueOnce({ data: { doi: '10.5281/zenodo.1234567' } } as any)  // fetchRecordDoi
    .mockResolvedValueOnce({ data: FAKE_STREAM } as any)                         // stream download
    .mockResolvedValueOnce({ data: TAGS } as any)                                // fetchTags

  mockedAxios.post.mockResolvedValueOnce({ data: ORTHANC_OK } as any)           // Orthanc upload
}

beforeEach(() => jest.clearAllMocks())

/** Map each INSERT column to its bound param, derived from the SQL's column and VALUES lists. */
function paramsByColumn(sql: string, params: unknown[]): Record<string, unknown> {
  const flat = sql.replace(/NOW\(\)/g, 'NOW')
  const m = /INSERT INTO studies\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/.exec(flat)
  if (!m) throw new Error('cannot parse INSERT column/VALUES lists')
  const cols = m[1].split(',').map((c) => c.trim())
  const vals = m[2].split(',').map((v) => v.trim())
  expect(vals).toHaveLength(cols.length)
  const out: Record<string, unknown> = {}
  cols.forEach((col, i) => {
    const ref = /^\$(\d+)$/.exec(vals[i])
    if (ref) out[col] = params[Number(ref[1]) - 1]
  })
  return out
}

describe('importFromZenodo', () => {
  it('imports a .dcm file successfully and returns imported=1', async () => {
    setupHappyPath()
    const result = await importFromZenodo(IMPORT_OPTS)

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.results[0].status).toBe('imported')
    expect(result.results[0].orthancStudyId).toBe('study-xyz')
    expect(result.results[0].sopInstanceUid).toBe('sop-uid-123')
  })

  it('persists InstanceNumber/Rows/Cols parsed from Orthanc string Values', async () => {
    setupHappyPath()
    await importFromZenodo(IMPORT_OPTS)

    const insert = poolQuery.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO studies'),
    )
    expect(insert).toBeDefined()
    const [sql, params] = insert as [string, unknown[]]
    expect(paramsByColumn(sql, params)).toMatchObject({
      instance_number: 3,
      rows_count: 512,
      cols_count: 256,
    })
  })

  it('sets largeSizeWarning=true when total file size > 10 GB', async () => {
    setupHappyPath()
    const result = await importFromZenodo({
      ...IMPORT_OPTS,
      files: [{ fileKey: 'huge.dcm', fileSize: 11 * 1024 * 1024 * 1024 }],
    })

    expect(result.largeSizeWarning).toBe(true)
  })

  it('returns status=duplicate when file already stored and overwrite=false', async () => {
    mockedGetStoredToken.mockResolvedValue(null)

    poolQuery
      .mockResolvedValueOnce({ rows: [{ id: 42 }] })          // INSERT zenodo_imports
      .mockResolvedValueOnce({ rows: [] })                    // audit STARTED
      .mockResolvedValueOnce({ rows: [] })                    // INSERT import_file
      .mockResolvedValueOnce({ rows: [] })                    // UPDATE downloading
      .mockResolvedValueOnce({ rows: [{ orthanc_study_id: 'study-existing' }] }) // check existing
      .mockResolvedValueOnce({ rows: [] })                    // UPDATE import_file=duplicate
      .mockResolvedValueOnce({ rows: [] })                    // UPDATE zenodo_imports
      .mockResolvedValueOnce({ rows: [] })                    // audit COMPLETED

    mockedAxios.get
      .mockResolvedValueOnce({ data: { doi: null } } as any)  // fetchRecordDoi
      .mockResolvedValueOnce({ data: FAKE_STREAM } as any)    // stream download
      .mockResolvedValueOnce({ data: TAGS } as any)           // fetchTags

    mockedAxios.post.mockResolvedValueOnce({ data: ORTHANC_ALREADY_STORED } as any)

    const result = await importFromZenodo({ ...IMPORT_OPTS, overwriteDuplicates: false })

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
    expect(result.results[0].status).toBe('duplicate')
    expect(result.results[0].existingStudyId).toBe('study-existing')
  })

  it('extracts and imports .dcm entries found inside a .zip file, ignoring non-dcm entries', async () => {
    mockedGetStoredToken.mockResolvedValue(null)

    poolQuery
      .mockResolvedValueOnce({ rows: [{ id: 42 }] })          // INSERT zenodo_imports
      .mockResolvedValueOnce({ rows: [] })                    // audit STARTED
      .mockResolvedValueOnce({ rows: [] })                    // INSERT import_file (zip)
      .mockResolvedValueOnce({ rows: [] })                    // UPDATE downloading (zip)
      .mockResolvedValueOnce({ rows: [] })                    // INSERT studies (upsert) for extracted entry
      .mockResolvedValueOnce({ rows: [] })                    // UPDATE import_file=imported
      .mockResolvedValueOnce({ rows: [] })                    // UPDATE zenodo_imports
      .mockResolvedValueOnce({ rows: [] })                    // audit COMPLETED

    mockedAxios.get
      .mockResolvedValueOnce({ data: { doi: null } } as any)  // fetchRecordDoi
      .mockResolvedValueOnce({
        data: makeZipStream([
          { path: 'readme.txt', content: 'not a dicom' },
          { path: 'scan_001.dcm', content: 'dicom-bytes' },
        ]),
      } as any)                                                // zip stream download
      .mockResolvedValueOnce({ data: TAGS } as any)            // fetchTags for the extracted entry

    mockedAxios.post.mockResolvedValueOnce({ data: ORTHANC_OK } as any) // postInstance for extracted entry

    const result = await importFromZenodo({
      ...IMPORT_OPTS,
      files: [{ fileKey: 'dataset.zip', fileSize: 5000 }],
    })

    expect(result.imported).toBe(1)
    expect(result.failed).toBe(0)
    expect(result.results).toHaveLength(1) // readme.txt was silently ignored, not reported as a result
    expect(result.results[0].status).toBe('imported')
    expect(result.results[0].fileKey).toBe('scan_001.dcm')
  })

  it('returns status=failed when Orthanc rejects the file as non-DICOM (400)', async () => {
    mockedGetStoredToken.mockResolvedValue(null)

    poolQuery
      .mockResolvedValueOnce({ rows: [{ id: 42 }] })
      .mockResolvedValueOnce({ rows: [] })  // audit STARTED
      .mockResolvedValueOnce({ rows: [] })  // INSERT import_file
      .mockResolvedValueOnce({ rows: [] })  // UPDATE downloading
      .mockResolvedValueOnce({ rows: [] })  // UPDATE import_file=failed
      .mockResolvedValueOnce({ rows: [] })  // UPDATE zenodo_imports
      .mockResolvedValueOnce({ rows: [] })  // audit COMPLETED

    mockedAxios.get
      .mockResolvedValueOnce({ data: { doi: null } } as any)
      // 3 retry attempts, each needs a fresh stream mock
      .mockResolvedValueOnce({ data: FAKE_STREAM } as any)
      .mockResolvedValueOnce({ data: FAKE_STREAM } as any)
      .mockResolvedValueOnce({ data: FAKE_STREAM } as any)

    mockedAxios.post.mockRejectedValue({ response: { status: 400 } })

    const result = await importFromZenodo(IMPORT_OPTS)

    expect(result.failed).toBe(1)
    expect(result.results[0].status).toBe('failed')
    expect(result.results[0].error).toContain('DICOM válido')
  })

  it('retries on network failure and fails after 3 attempts', async () => {
    mockedGetStoredToken.mockResolvedValue(null)

    poolQuery
      .mockResolvedValueOnce({ rows: [{ id: 42 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    mockedAxios.get
      .mockResolvedValueOnce({ data: { doi: null } } as any)
      .mockRejectedValue(new Error('network timeout'))  // all stream attempts fail

    const result = await importFromZenodo(IMPORT_OPTS)

    expect(result.failed).toBe(1)
    expect(result.results[0].status).toBe('failed')
    // 3 retries = 3 stream GET calls (after the initial fetchRecordDoi)
    const streamCalls = mockedAxios.get.mock.calls.filter((c) => String(c[0]).includes('/content'))
    expect(streamCalls.length).toBe(3)
  }, 15000)

  it('stores source DOI in importResult', async () => {
    setupHappyPath()
    const result = await importFromZenodo(IMPORT_OPTS)
    expect(result.sourceDoi).toBe('10.5281/zenodo.1234567')
  })
})
