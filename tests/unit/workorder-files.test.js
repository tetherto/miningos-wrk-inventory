'use strict'

const test = require('brittle')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Corestore = require('corestore')
const Hyperbee = require('hyperbee')
const Hyperblobs = require('hyperblobs')
const blockMap = require('hyperblobs/lib/block-map')
const WrkWorkOrderRack = require('../../workers/lib/workorder-worker-base')
const { sniffArchiveMime, resolveFileMime, joinBlobs } = require('../../workers/lib/workorder-files')
const {
  WORK_ORDER_STATUSES,
  WORK_ORDER_FILE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_SINGLE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_CHUNK_MAX_BYTES,
  WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT,
  WORK_ORDER_UPLOADS_DB
} = require('../../workers/lib/constants')

const MiB = 1024 * 1024
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const RAR5 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])
const RAR4 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])
const EXE = Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1')
const WO_FILE = { type: 'work_order', workOrderId: 'wo-1' }

const archive = (sig, size) => Buffer.concat([sig, crypto.randomBytes(size - sig.length)])

test('wo-files: sniffArchiveMime detects zip and rar signatures only', (t) => {
  t.is(sniffArchiveMime(archive(ZIP, 16)), 'application/zip')
  t.is(sniffArchiveMime(Buffer.from([0x50, 0x4b, 0x05, 0x06, 0])), 'application/zip', 'empty zip')
  t.is(sniffArchiveMime(archive(RAR4, 16)), 'application/vnd.rar')
  t.is(sniffArchiveMime(archive(RAR5, 16)), 'application/vnd.rar')
  t.is(sniffArchiveMime(EXE), null)
  t.is(sniffArchiveMime(Buffer.from('PK')), null, 'too short')
  t.is(sniffArchiveMime(Buffer.from('%PDF-1.7')), null)
})

test('wo-files: resolveFileMime checks archive content and normalises the MIME', (t) => {
  t.is(resolveFileMime('application/zip', archive(ZIP, 16)), 'application/zip')
  t.is(resolveFileMime('application/x-zip-compressed', archive(ZIP, 16)), 'application/zip')
  t.is(resolveFileMime('application/x-rar-compressed', archive(RAR5, 16)), 'application/vnd.rar')
  t.is(resolveFileMime('application/octet-stream', archive(RAR4, 16)), 'application/vnd.rar')
  t.is(resolveFileMime('application/octet-stream', archive(ZIP, 16)), 'application/zip')

  t.exception(() => resolveFileMime('application/zip', EXE), /ERR_FILE_SIGNATURE_MISMATCH/, 'renamed executable')
  t.exception(() => resolveFileMime('application/octet-stream', EXE), /ERR_FILE_SIGNATURE_MISMATCH/)
  t.exception(() => resolveFileMime('application/octet-stream', Buffer.from('%PDF-1.7')), /ERR_FILE_SIGNATURE_MISMATCH/, 'octet-stream is archives only')
  t.exception(() => resolveFileMime('application/vnd.rar', archive(ZIP, 16)), /ERR_FILE_SIGNATURE_MISMATCH/, 'zip declared as rar')

  t.is(resolveFileMime('text/plain', EXE), 'text/plain', 'non-archive MIMEs are not sniffed')
})

test('wo-files: joinBlobs maps chunk blocks in order and passes a single chunk through', async (t) => {
  const BS = 65536
  const puts = []
  const blobs = {
    blockSize: BS,
    put: async (buf) => { puts.push(buf); return { blockOffset: 20, blockLength: 1, byteOffset: 99, byteLength: buf.length } }
  }
  const a = { blockOffset: 0, blockLength: 3, byteOffset: 0, byteLength: 2 * BS + 10 }
  const b = { blockOffset: 7, blockLength: 1, byteOffset: 9 * BS, byteLength: 2 }

  t.is(await joinBlobs(blobs, [a]), a)
  t.is(puts.length, 0)

  const id = await joinBlobs(blobs, [a, b])
  t.is(id.blockMap, true)
  t.is(id.blockOffset, 20)
  t.alike(blockMap.decode(puts).blocks, [
    { index: 0, byteLength: BS },
    { index: 1, byteLength: BS },
    { index: 2, byteLength: 10 },
    { index: 7, byteLength: 2 }
  ])
})

test('wo-files: joinBlobs refuses a map that does not fit in one block', async (t) => {
  const blobs = { blockSize: 64, put: async () => t.fail('nothing written') }
  const refs = [
    { blockOffset: 0, blockLength: 40, byteOffset: 0, byteLength: 40 * 64 },
    { blockOffset: 30, blockLength: 1, byteOffset: 0, byteLength: 1 }
  ]
  await t.exception(() => joinBlobs(blobs, refs), /ERR_FILE_TOO_LARGE/)
})

class MockBee {
  constructor () { this.data = new Map() }
  async ready () {}
  async get (key) { return this.data.has(key) ? { value: Buffer.from(this.data.get(key)) } : null }
  async put (key, value) { this.data.set(key, value.toString()) }
  async del (key) { this.data.delete(key) }
  async * createReadStream () {
    for (const [key, value] of [...this.data]) yield { key, value: Buffer.from(value) }
  }
}

function newMockRack ({ status = WORK_ORDER_STATUSES.OPEN, locked = false } = {}) {
  const r = Object.create(WrkWorkOrderRack.prototype)
  r.ctx = { slave: false }
  r.mem = { things: { 'wo-1': { id: 'wo-1', info: { status, locked } }, 'wo-2': { id: 'wo-2', info: { status } } } }
  r.workOrderFileMaxBytes = 100
  r.workOrderFileSingleMaxBytes = 10
  r.workOrderFileUploadTtlMs = 1000
  r.workOrderFileMimeAllowlist = new Set(['text/plain', 'application/zip', 'application/octet-stream'])
  r.workOrderUploads = new MockBee()
  r._workOrderUploadsBusy = new Set()
  r.cleared = []
  r.putCount = 0
  let offset = 0
  r.workOrderBlobs = {
    blockSize: 64,
    put: async (buf) => {
      const ref = { blockOffset: offset, blockLength: 1, byteOffset: offset, byteLength: buf.length }
      offset++
      r.putCount++
      return ref
    },
    clear: async (ref) => { r.cleared.push(ref.blockOffset) }
  }
  r.debugError = () => {}
  return r
}

const b64 = (s) => Buffer.from(s).toString('base64')
const chunk = (index, content, extra = {}) => ({ ...WO_FILE, chunkIndex: index, contentBase64: b64(content), ...extra })

test('wo-files: storeFile rejects closed, cancelled and locked WOs in both modes', async (t) => {
  for (const status of [WORK_ORDER_STATUSES.CLOSED, WORK_ORDER_STATUSES.CANCELLED]) {
    const r = newMockRack({ status })
    await t.exception(() => r.storeFile({ ...WO_FILE, mime: 'text/plain', contentBase64: b64('hi') }), /ERR_WO_INVALID_STATUS_TRANSITION/, status)
    await t.exception(() => r.storeFile(chunk(0, 'hi', { mime: 'text/plain' })), /ERR_WO_INVALID_STATUS_TRANSITION/, `${status} chunk`)
  }
  const locked = newMockRack({ locked: true })
  await t.exception(() => locked.storeFile(chunk(0, 'hi', { mime: 'text/plain' })), /ERR_WO_LOCKED/)
  t.is(locked.workOrderUploads.data.size, 0)

  const inProgress = newMockRack({ status: WORK_ORDER_STATUSES.IN_PROGRESS })
  const meta = await inProgress.storeFile({ ...WO_FILE, mime: 'text/plain', contentBase64: b64('hi') })
  t.is(meta.size, 2, 'in_progress WOs still accept files')
})

test('wo-files: single-call mode stores a sniffed archive under its detected MIME', async (t) => {
  const r = newMockRack()
  const meta = await r.storeFile({ ...WO_FILE, name: 'logs.zip', mime: 'application/octet-stream', contentBase64: archive(ZIP, 8).toString('base64') })
  t.is(meta.mime, 'application/zip')
  await t.exception(
    () => r.storeFile({ ...WO_FILE, name: 'logs.zip', mime: 'application/zip', contentBase64: EXE.toString('base64') }),
    /ERR_FILE_SIGNATURE_MISMATCH/
  )
})

test('wo-files: a range read of a file meta without a usable size is refused', async (t) => {
  const r = newMockRack()
  r.mem.things['wo-1'].info.files = [
    { id: 'f-1', blobRef: { blockOffset: 0 } },
    { id: 'f-2', blobRef: { blockOffset: 1 }, size: '12' }
  ]
  for (const fileId of ['f-1', 'f-2']) {
    await t.exception(() => r.loadFile({ ...WO_FILE, fileId, offset: 0, length: 4 }), /ERR_FILE_RANGE_INVALID/, fileId)
  }
})

test('wo-files: chunk mode appends in order and returns file meta on the last chunk', async (t) => {
  const r = newMockRack()
  const first = await r.storeFile(chunk(0, 'abc', { name: 'n.txt', mime: 'text/plain', user: 'tech@x' }))
  t.ok(first.uploadId)
  t.alike({ chunkIndex: first.chunkIndex, size: first.size }, { chunkIndex: 0, size: 3 })
  t.is(r.workOrderUploads.data.size, 1, 'upload persisted between chunks')

  const second = await r.storeFile(chunk(1, 'de', { uploadId: first.uploadId }))
  t.alike({ chunkIndex: second.chunkIndex, size: second.size }, { chunkIndex: 1, size: 5 })

  const meta = await r.storeFile(chunk(2, 'f', { uploadId: first.uploadId, lastChunk: true }))
  t.is(meta.name, 'n.txt')
  t.is(meta.mime, 'text/plain')
  t.is(meta.user, 'tech@x')
  t.is(meta.size, 6)
  t.is(meta.blobRef.blockMap, true)
  t.is(r.workOrderUploads.data.size, 0, 'upload record removed')
  t.alike(r.cleared, [], 'chunks kept: they are the file')
})

test('wo-files: a chunk out of order is refused without dropping the upload', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  await t.exception(() => r.storeFile(chunk(0, 'abc', { uploadId })), /ERR_FILE_CHUNK_INVALID/)
  await t.exception(() => r.storeFile(chunk(2, 'x', { uploadId })), /ERR_FILE_CHUNK_OUT_OF_ORDER/)
  await t.exception(() => r.storeFile(chunk(-1, 'x', { uploadId })), /ERR_FILE_CHUNK_INVALID/)
  await t.exception(() => r.storeFile(chunk(1.5, 'x', { uploadId })), /ERR_FILE_CHUNK_INVALID/)
  const meta = await r.storeFile(chunk(1, 'd', { uploadId, lastChunk: true }))
  t.is(meta.size, 4)
})

test('wo-files: a chunk for an unknown upload or another WO is refused', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  await t.exception(() => r.storeFile(chunk(1, 'x')), /ERR_FILE_UPLOAD_NOT_FOUND/)
  await t.exception(() => r.storeFile(chunk(1, 'x', { uploadId: 'nope' })), /ERR_FILE_UPLOAD_NOT_FOUND/)
  await t.exception(() => r.storeFile(chunk(1, 'x', { uploadId, workOrderId: 'wo-2' })), /ERR_FILE_UPLOAD_NOT_FOUND/)
  t.is(r.workOrderUploads.data.size, 1, 'upload untouched')
})

test('wo-files: a duplicate chunk sent concurrently is refused as busy', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  const results = await Promise.allSettled([
    r.storeFile(chunk(1, 'd', { uploadId })),
    r.storeFile(chunk(1, 'd', { uploadId }))
  ])
  t.is(results.filter((x) => x.status === 'fulfilled').length, 1)
  t.ok(/ERR_FILE_UPLOAD_BUSY/.test(results.find((x) => x.status === 'rejected').reason.message))
  const meta = await r.storeFile(chunk(2, 'e', { uploadId, lastChunk: true }))
  t.is(meta.size, 5, 'chunk 1 stored once')
})

test('wo-files: a resend of the last stored chunk gets the same ack and stores nothing', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  const ack = await r.storeFile(chunk(1, 'de', { uploadId }))
  const puts = r.putCount

  const again = await r.storeFile(chunk(1, 'de', { uploadId }))
  t.alike(again, ack, 'same ack as the first send')
  t.is(r.putCount, puts, 'no chunk stored')
  t.is(JSON.parse(r.workOrderUploads.data.get(uploadId)).nextChunk, 2, 'upload not advanced')

  const meta = await r.storeFile(chunk(2, 'f', { uploadId, lastChunk: true }))
  t.is(meta.size, 6)
})

test('wo-files: after a busy refusal, the resent chunk is acked once the first call lands', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  const [first, second] = await Promise.allSettled([
    r.storeFile(chunk(1, 'de', { uploadId })),
    r.storeFile(chunk(1, 'de', { uploadId }))
  ])
  t.is(first.status, 'fulfilled')
  t.ok(/ERR_FILE_UPLOAD_BUSY/.test(second.reason.message))

  const retry = await r.storeFile(chunk(1, 'de', { uploadId }))
  t.alike(retry, first.value, 'retry after busy is acked, not out of order')
  const meta = await r.storeFile(chunk(2, 'f', { uploadId, lastChunk: true }))
  t.is(meta.size, 6, 'chunk 1 stored once')
})

test('wo-files: only an exact resend of the last stored chunk is acked', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  await r.storeFile(chunk(1, 'de', { uploadId }))
  await r.storeFile(chunk(2, 'fg', { uploadId }))

  await t.exception(() => r.storeFile(chunk(2, 'fgh', { uploadId })), /ERR_FILE_CHUNK_OUT_OF_ORDER/, 'different length')
  await t.exception(() => r.storeFile(chunk(2, 'fg', { uploadId, lastChunk: true })), /ERR_FILE_CHUNK_OUT_OF_ORDER/, 'resend marked as last')
  await t.exception(() => r.storeFile(chunk(1, 'de', { uploadId })), /ERR_FILE_CHUNK_OUT_OF_ORDER/, 'an earlier chunk')
  t.is(JSON.parse(r.workOrderUploads.data.get(uploadId)).nextChunk, 3, 'upload kept')
})

test('wo-files: a resend after the last chunk finds no upload', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  await r.storeFile(chunk(1, 'd', { uploadId, lastChunk: true }))
  await t.exception(() => r.storeFile(chunk(1, 'd', { uploadId, lastChunk: true })), /ERR_FILE_UPLOAD_NOT_FOUND/)
})

test('wo-files: exceeding the file cap discards the upload and its chunks', async (t) => {
  const r = newMockRack()
  r.workOrderFileMaxBytes = 5
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  await t.exception(() => r.storeFile(chunk(1, 'def', { uploadId })), /ERR_FILE_TOO_LARGE/)
  t.is(r.workOrderUploads.data.size, 0)
  t.alike(r.cleared, [0], 'chunk 0 cleared')
  await t.exception(() => r.storeFile(chunk(1, 'd', { uploadId })), /ERR_FILE_UPLOAD_NOT_FOUND/)
})

test('wo-files: chunk mode sniffs chunk 0 and rejects a renamed executable without storing it', async (t) => {
  const r = newMockRack()
  await t.exception(
    () => r.storeFile({ ...WO_FILE, chunkIndex: 0, name: 'setup.zip', mime: 'application/zip', contentBase64: EXE.toString('base64') }),
    /ERR_FILE_SIGNATURE_MISMATCH/
  )
  t.is(r.workOrderUploads.data.size, 0)
  t.alike(r.cleared, [])
})

test('wo-files: chunk mode rejects a disallowed MIME and an oversized chunk', async (t) => {
  const r = newMockRack()
  await t.exception(() => r.storeFile(chunk(0, 'x', { mime: 'application/x-msdownload' })), /ERR_FILE_MIME_NOT_ALLOWED/)
  const big = { ...WO_FILE, chunkIndex: 0, mime: 'text/plain', contentBase64: 'A'.repeat(Math.ceil(WORK_ORDER_FILE_CHUNK_MAX_BYTES / 0.75) + 4) }
  await t.exception(() => r.storeFile(big), /ERR_FILE_CHUNK_TOO_LARGE/)
})

test('wo-files: an expired upload is refused and cleaned up on its next chunk', async (t) => {
  const r = newMockRack()
  const { uploadId } = await r.storeFile(chunk(0, 'abc', { mime: 'text/plain' }))
  const rec = JSON.parse(r.workOrderUploads.data.get(uploadId))
  r.workOrderUploads.data.set(uploadId, JSON.stringify({ ...rec, expiresAt: Date.now() - 1 }))
  await t.exception(() => r.storeFile(chunk(1, 'd', { uploadId })), /ERR_FILE_UPLOAD_NOT_FOUND/)
  t.is(r.workOrderUploads.data.size, 0)
  t.alike(r.cleared, [0])
})

test('wo-files: the sweep discards expired uploads and skips live and busy ones', async (t) => {
  const r = newMockRack()
  const a = await r.storeFile(chunk(0, 'a', { mime: 'text/plain' }))
  const b = await r.storeFile(chunk(0, 'b', { mime: 'text/plain' }))
  const c = await r.storeFile(chunk(0, 'c', { mime: 'text/plain' }))
  for (const id of [a.uploadId, b.uploadId]) {
    const rec = JSON.parse(r.workOrderUploads.data.get(id))
    r.workOrderUploads.data.set(id, JSON.stringify({ ...rec, expiresAt: Date.now() - 1 }))
  }
  r._workOrderUploadsBusy.add(b.uploadId)

  await r._sweepWorkOrderUploads()
  t.alike([...r.workOrderUploads.data.keys()].sort(), [b.uploadId, c.uploadId].sort())
  t.alike(r.cleared, [0], 'only the expired idle upload was cleared')
})

test('wo-files: the sweep never rejects, skipping corrupt records and surviving a failed read', async (t) => {
  const r = newMockRack()
  const errors = []
  r.debugError = (data) => errors.push(data)
  const a = await r.storeFile(chunk(0, 'a', { mime: 'text/plain' }))
  const rec = JSON.parse(r.workOrderUploads.data.get(a.uploadId))
  r.workOrderUploads.data.set(a.uploadId, JSON.stringify({ ...rec, expiresAt: Date.now() - 1 }))
  r.workOrderUploads.data.set('corrupt', '{not json')

  await r._sweepWorkOrderUploads()
  t.alike([...r.workOrderUploads.data.keys()], ['corrupt'], 'the expired upload is still swept')
  t.alike(errors, ['ERR_WO_FILE_UPLOAD_SWEEP_FAILED corrupt'])

  r.workOrderUploads.createReadStream = async function * () { throw new Error('read failed') }
  await r._sweepWorkOrderUploads()
  t.is(errors.at(-1), 'ERR_WO_FILE_UPLOAD_SWEEP_FAILED', 'a failed read is logged, not thrown')
})

// Real Corestore, Hyperblobs and Hyperbee on disk, as the worker runs them.
async function newStoreRack (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-files-'))
  const store = new Corestore(dir)
  const core = store.get({ name: 'wo_blobs' })
  const bee = new Hyperbee(store.get({ name: 'db' }), { keyEncoding: 'utf-8' })
  await Promise.all([core.ready(), bee.ready()])
  t.teardown(async () => {
    await store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const r = Object.create(WrkWorkOrderRack.prototype)
  r.ctx = { slave: false }
  r.mem = { things: { 'wo-1': { id: 'wo-1', info: { status: WORK_ORDER_STATUSES.OPEN, files: [] } } } }
  r.workOrderBlobs = new Hyperblobs(core)
  r.workOrderUploads = bee.sub(WORK_ORDER_UPLOADS_DB)
  r._workOrderUploadsBusy = new Set()
  r.workOrderFileMaxBytes = WORK_ORDER_FILE_MAX_BYTES_DEFAULT
  r.workOrderFileSingleMaxBytes = WORK_ORDER_FILE_SINGLE_MAX_BYTES_DEFAULT
  r.workOrderFileUploadTtlMs = 60000
  r.workOrderFileMimeAllowlist = new Set(WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT)
  r.debugError = () => {}
  return { r, core }
}

// Sends buf the way app-node will: about 4 MB per storeFile call.
async function upload (r, buf, { mime = 'application/zip', name = 'logs.zip', chunkSize = 4 * MiB, lastChunk = true } = {}) {
  let uploadId
  let res
  for (let i = 0, off = 0; off < buf.length; i++, off += chunkSize) {
    const last = off + chunkSize >= buf.length
    res = await r.storeFile({
      ...WO_FILE,
      chunkIndex: i,
      ...(i === 0 ? { name, mime, user: 'tech@x' } : { uploadId }),
      contentBase64: buf.subarray(off, off + chunkSize).toString('base64'),
      lastChunk: last && lastChunk
    })
    if (i === 0) uploadId = res.uploadId
  }
  return { res, uploadId }
}

async function download (r, fileId, rangeSize = 4 * MiB) {
  const parts = []
  let offset = 0
  let size = Infinity
  while (offset < size) {
    const got = await r.loadFile({ ...WO_FILE, fileId, offset, length: rangeSize })
    size = got.size
    parts.push(Buffer.from(got.contentBase64, 'base64'))
    offset += got.length
  }
  return Buffer.concat(parts)
}

async function blocksPresent (core, refs) {
  let present = 0
  for (const ref of refs) {
    for (let i = ref.blockOffset; i < ref.blockOffset + ref.blockLength; i++) {
      if (await core.has(i)) present++
    }
  }
  return present
}

test('wo-files: a 50 MiB zip round-trips byte-identical through chunks and ranges', async (t) => {
  const { r, core } = await newStoreRack(t)
  const buf = archive(ZIP, 50 * MiB)

  const { res: meta } = await upload(r, buf)
  t.is(meta.size, buf.length)
  t.is(meta.mime, 'application/zip')
  t.is(meta.blobRef.blockMap, true)
  r.mem.things['wo-1'].info.files.push(meta)

  t.ok((await download(r, meta.id)).equals(buf), 'byte-identical in 4 MiB ranges')
  t.ok((await download(r, meta.id, 3 * MiB + 17)).equals(buf), 'byte-identical in ranges that straddle chunks')

  const straddle = await r.loadFile({ ...WO_FILE, fileId: meta.id, offset: 4 * MiB - 10, length: 100 })
  t.ok(Buffer.from(straddle.contentBase64, 'base64').equals(buf.subarray(4 * MiB - 10, 4 * MiB + 90)))
  const tail = await r.loadFile({ ...WO_FILE, fileId: meta.id, offset: buf.length - 5, length: 100 })
  t.is(tail.length, 5, 'a range past the end is clamped')
  t.ok(Buffer.from(tail.contentBase64, 'base64').equals(buf.subarray(-5)))

  await t.exception(() => r.loadFile({ ...WO_FILE, fileId: meta.id }), /ERR_FILE_RANGE_REQUIRED/)
  await t.exception(() => r.loadFile({ ...WO_FILE, fileId: meta.id, offset: buf.length }), /ERR_FILE_RANGE_INVALID/)
  await t.exception(() => r.loadFile({ ...WO_FILE, fileId: meta.id, offset: 0, length: WORK_ORDER_FILE_CHUNK_MAX_BYTES + 1 }), /ERR_FILE_RANGE_INVALID/)
  await t.exception(() => r.loadFile({ ...WO_FILE, fileId: meta.id, offset: -1 }), /ERR_FILE_RANGE_INVALID/)

  const { cleared } = await r.removeFile({ ...WO_FILE, fileId: meta.id })
  t.is(cleared, true)
  const chunkRefs = [{ blockOffset: 0, blockLength: core.length }]
  t.is(await blocksPresent(core, chunkRefs), 0, 'removeFile clears every chunk and the map')
})

test('wo-files: a resent chunk mid-upload leaves the file byte-identical', async (t) => {
  const { r } = await newStoreRack(t)
  const buf = archive(ZIP, 10 * MiB + 123)
  const part = (i) => buf.subarray(i * 4 * MiB, (i + 1) * 4 * MiB).toString('base64')

  const { uploadId } = await r.storeFile({ ...WO_FILE, chunkIndex: 0, name: 'logs.zip', mime: 'application/zip', contentBase64: part(0) })
  const ack = await r.storeFile({ ...WO_FILE, uploadId, chunkIndex: 1, contentBase64: part(1) })
  t.alike(await r.storeFile({ ...WO_FILE, uploadId, chunkIndex: 1, contentBase64: part(1) }), ack)
  const meta = await r.storeFile({ ...WO_FILE, uploadId, chunkIndex: 2, contentBase64: part(2), lastChunk: true })

  t.is(meta.size, buf.length)
  r.mem.things['wo-1'].info.files.push(meta)
  t.ok((await download(r, meta.id)).equals(buf))
})

test('wo-files: a 51 MiB upload fails with ERR_FILE_TOO_LARGE and leaves no blob', async (t) => {
  const { r, core } = await newStoreRack(t)
  await t.exception(() => upload(r, archive(ZIP, 51 * MiB)), /ERR_FILE_TOO_LARGE/)
  t.is(await blocksPresent(core, [{ blockOffset: 0, blockLength: core.length }]), 0)
  let records = 0
  for await (const _ of r.workOrderUploads.createReadStream()) records++ // eslint-disable-line no-unused-vars
  t.is(records, 0)
})

test('wo-files: a file one byte over the cap fails, one at the cap passes', async (t) => {
  const { r } = await newStoreRack(t)
  r.workOrderFileMaxBytes = 2 * MiB
  await t.exception(() => upload(r, archive(ZIP, 2 * MiB + 1), { chunkSize: MiB }), /ERR_FILE_TOO_LARGE/)
  const { res } = await upload(r, archive(ZIP, 2 * MiB), { chunkSize: MiB })
  t.is(res.size, 2 * MiB)
})

test('wo-files: an abandoned upload is swept and leaves no blob behind', async (t) => {
  const { r, core } = await newStoreRack(t)
  const { uploadId } = await upload(r, archive(RAR5, 9 * MiB), { mime: 'application/octet-stream', name: 'logs.rar', lastChunk: false })
  t.ok(await blocksPresent(core, [{ blockOffset: 0, blockLength: core.length }]) > 0, 'chunks written')

  await r._sweepWorkOrderUploads()
  t.ok(await r.workOrderUploads.get(uploadId), 'a live upload survives the sweep')

  const rec = JSON.parse((await r.workOrderUploads.get(uploadId)).value.toString())
  await r.workOrderUploads.put(uploadId, Buffer.from(JSON.stringify({ ...rec, expiresAt: Date.now() - 1 })))
  await r._sweepWorkOrderUploads()

  t.is(await blocksPresent(core, [{ blockOffset: 0, blockLength: core.length }]), 0, 'every chunk block cleared')
  t.is(await r.workOrderUploads.get(uploadId), null, 'upload record gone')
})

test('wo-files: a rar sent as application/octet-stream is stored as application/vnd.rar', async (t) => {
  const { r } = await newStoreRack(t)
  const buf = archive(RAR5, 5 * MiB)
  const { res: meta } = await upload(r, buf, { mime: 'application/octet-stream', name: 'logs.rar' })
  t.is(meta.mime, 'application/vnd.rar')
  r.mem.things['wo-1'].info.files.push(meta)
  t.ok((await download(r, meta.id)).equals(buf))
})

test('wo-files: single-call files still store and load whole', async (t) => {
  const { r } = await newStoreRack(t)
  const buf = Buffer.from('reseated PSU connector')
  const meta = await r.storeFile({ ...WO_FILE, name: 'n.txt', mime: 'text/plain', contentBase64: buf.toString('base64') })
  r.mem.things['wo-1'].info.files.push(meta)
  const got = await r.loadFile({ ...WO_FILE, fileId: meta.id })
  t.alike(Object.keys(got), ['contentBase64'], 'response shape unchanged for whole-file reads')
  t.ok(Buffer.from(got.contentBase64, 'base64').equals(buf))
})
