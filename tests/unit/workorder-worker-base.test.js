'use strict'

const test = require('brittle')
const WrkWorkOrderRack = require('../../workers/lib/workorder-worker-base')
const WrkInventoryRack = require('../../workers/lib/worker-base')
const {
  WORK_ORDER_STATUSES,
  WORK_ORDER_TYPES,
  WORK_ORDER_DEFAULT_PREFIX,
  WORK_ORDER_FILE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_SINGLE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_UPLOAD_TTL_MS_DEFAULT,
  WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT,
  FILE_RPC_METHODS
} = require('../../workers/lib/constants')

class MockBee {
  constructor () {
    this.data = new Map()
    this._writeChain = Promise.resolve()
  }

  async ready () {}

  async get (key) {
    if (!this.data.has(key)) return null
    return { value: Buffer.from(this.data.get(key)) }
  }

  async put (key, value, opts = {}) {
    const work = async () => {
      if (opts.cas) {
        const prev = this.data.has(key)
          ? { value: Buffer.from(this.data.get(key)) }
          : null
        const allow = await opts.cas(prev, { key, value })
        if (!allow) return
      }
      this.data.set(key, Buffer.isBuffer(value) ? value.toString() : String(value))
    }
    const next = this._writeChain.then(work, work)
    this._writeChain = next.catch(() => {})
    return next
  }
}

function newRack () {
  const r = Object.create(WrkWorkOrderRack.prototype)
  r.mem = { things: {} }
  r.workOrderPrefix = 'IVI'
  r.workOrderCounters = new MockBee()
  return r
}

const WO_FILE = { type: 'work_order' }

function newFileRack ({ slave = false, blobs } = {}) {
  const r = Object.create(WrkWorkOrderRack.prototype)
  r.mem = { things: {} }
  r.ctx = { slave }
  r.workOrderFileMaxBytes = 10 * 1024 * 1024
  r.workOrderFileSingleMaxBytes = 10 * 1024 * 1024
  r.workOrderFileMimeAllowlist = new Set(['text/plain'])
  r.workOrderBlobs = blobs || {
    put: async () => ({ blockOffset: 0, byteOffset: 0, blockLength: 1, byteLength: 4 }),
    get: async () => Buffer.from('data'),
    clear: async () => {}
  }
  r.debugError = () => {}
  return r
}

test('wo-spike: _nextWorkOrderNumber increments per type with CAS', async (t) => {
  const r = newRack()
  const a = await r._nextWorkOrderNumber(2)
  const b = await r._nextWorkOrderNumber(2)
  const c = await r._nextWorkOrderNumber(1)
  t.is(a, 1)
  t.is(b, 2)
  t.is(c, 1)
})

test('wo-spike: 10 concurrent _nextWorkOrderNumber calls are collision-free', async (t) => {
  const r = newRack()
  const nums = await Promise.all(
    Array.from({ length: 10 }, () => r._nextWorkOrderNumber(2))
  )
  t.is(new Set(nums).size, 10)
})

test('wo-start: _start wires counters, blobs, default file limits and RPC handlers', async (t) => {
  const parent = WrkInventoryRack.prototype
  const original = parent._start
  parent._start = function (cb) { cb() }

  const respondCalls = []
  const handleReplyCalls = []
  const intervals = []

  try {
    const r = Object.create(WrkWorkOrderRack.prototype)
    r.conf = { thing: {} }
    r.ctx = { slave: false }
    r.interval_0 = { add: (key) => intervals.push(key) }
    r.db = { sub: () => new MockBee() }
    r.store_s1 = { getCore: () => ({ ready: async () => {} }) }
    r.net_r0 = {
      rpcServer: { respond: (method, handler) => respondCalls.push([method, handler]) },
      handleReply: async (method, req) => { handleReplyCalls.push([method, req]); return { ok: true } }
    }

    const err = await new Promise((resolve) => r._start(resolve))
    t.absent(err, '_start completes without error')

    t.is(r.workOrderPrefix, WORK_ORDER_DEFAULT_PREFIX)
    t.ok(r.workOrderCounters, 'workOrderCounters is set')
    t.ok(r.workOrderBlobs, 'workOrderBlobs is set')
    t.is(r.workOrderFileMaxBytes, WORK_ORDER_FILE_MAX_BYTES_DEFAULT)
    t.is(r.workOrderFileSingleMaxBytes, WORK_ORDER_FILE_SINGLE_MAX_BYTES_DEFAULT)
    t.is(r.workOrderFileUploadTtlMs, WORK_ORDER_FILE_UPLOAD_TTL_MS_DEFAULT)
    t.ok(r.workOrderUploads, 'workOrderUploads is set')
    t.alike(intervals, ['sweepWorkOrderUploads'], 'upload sweep scheduled on the master')
    t.alike([...r.workOrderFileMimeAllowlist], WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT)

    t.is(respondCalls.length, FILE_RPC_METHODS.length)
    t.alike(respondCalls.map(([method]) => method), FILE_RPC_METHODS)

    const [method, handler] = respondCalls[0]
    const result = await handler({ some: 'req' })
    t.alike(result, { ok: true }, 'handler delegates to net_r0.handleReply')
    t.alike(handleReplyCalls[0], [method, { some: 'req' }])
  } finally {
    parent._start = original
  }
})

test('wo-start: _start honors caller-supplied prefix and file limits from conf', async (t) => {
  const parent = WrkInventoryRack.prototype
  const original = parent._start
  parent._start = function (cb) { cb() }
  const intervals = []

  try {
    const r = Object.create(WrkWorkOrderRack.prototype)
    r.conf = {
      thing: {
        workOrderPrefix: 'CUSTOM',
        workOrderFileMaxBytes: 123,
        workOrderFileSingleMaxBytes: 456,
        workOrderFileUploadTtlMs: 789,
        workOrderFileUploadSweepItvMs: 321,
        workOrderFileMimeAllowlist: ['application/x-custom']
      }
    }
    r.ctx = { slave: false }
    r.interval_0 = { add: (key, fn, itv) => intervals.push([key, itv]) }
    r.db = { sub: () => new MockBee() }
    r.store_s1 = { getCore: () => ({ ready: async () => {} }) }
    r.net_r0 = {
      rpcServer: { respond: () => {} },
      handleReply: async () => {}
    }

    await new Promise((resolve) => r._start(resolve))

    t.is(r.workOrderPrefix, 'CUSTOM')
    t.is(r.workOrderFileMaxBytes, 123)
    t.is(r.workOrderFileSingleMaxBytes, 123, 'single-call cap never exceeds the file cap')
    t.is(r.workOrderFileUploadTtlMs, 789)
    t.alike(intervals, [['sweepWorkOrderUploads', 321]])
    t.alike([...r.workOrderFileMimeAllowlist], ['application/x-custom'])
  } finally {
    parent._start = original
  }
})

test('wo-start: a rack setting only workOrderFileMaxBytes keeps it as the single-call cap', async (t) => {
  const parent = WrkInventoryRack.prototype
  const original = parent._start
  parent._start = function (cb) { cb() }

  try {
    const r = Object.create(WrkWorkOrderRack.prototype)
    r.conf = { thing: { workOrderFileMaxBytes: 20 * 1024 * 1024 } }
    r.ctx = { slave: false }
    r.interval_0 = { add: () => {} }
    r.db = { sub: () => new MockBee() }
    r.store_s1 = { getCore: () => ({ ready: async () => {} }) }
    r.net_r0 = { rpcServer: { respond: () => {} }, handleReply: async () => {} }

    await new Promise((resolve) => r._start(resolve))

    t.is(r.workOrderFileMaxBytes, 20 * 1024 * 1024)
    t.is(r.workOrderFileSingleMaxBytes, 20 * 1024 * 1024, 'whole-file store and load keep the configured size')
  } finally {
    parent._start = original
  }
})

test('wo-spike: selectThingInfo returns only the info payload', (t) => {
  const r = newRack()
  const thing = { id: 'wo-1', info: { type: 1 }, extra: 'ignored' }
  t.alike(r.selectThingInfo(thing), { info: thing.info })
})

test('wo-spike: _validateRegisterThing rejects bad type / missing fields and fills defaults', (t) => {
  const r = newRack()
  t.exception(() => r._validateRegisterThing({}), /ERR_THING_VALIDATE_INFO_INVALID/)
  t.exception(() => r._validateRegisterThing({ info: { type: 99 } }), /ERR_WO_TYPE_INVALID/)
  t.exception(() => r._validateRegisterThing({ info: { type: 2, deviceType: 'cooling', deviceModel: 'm', deviceIdentifier: 'd' } }), /ERR_WO_DEVICE_TYPE_INVALID/)
  t.exception(() => r._validateRegisterThing({ info: { type: 3, deviceType: 'miner', deviceModel: 'm', deviceIdentifier: 'd' } }), /ERR_WO_ISSUE_INVALID/)

  const valid = { info: { type: 3, deviceType: 'miner', deviceModel: 'm', deviceIdentifier: 'd', issue: 'i' } }
  r._validateRegisterThing(valid)
  t.is(valid.info.status, WORK_ORDER_STATUSES.OPEN)
  t.is(valid.info.assignedTo, null)
  t.is(valid.info.finalResult, null)
  t.alike(valid.info.partsMoves, [])
})

test('wo-spike: _validateRegisterThing — Type 1 does not require issue', (t) => {
  const r = newRack()
  const valid = { info: { type: 1, deviceType: 'psu', deviceModel: 'PSU-1', deviceIdentifier: 'SN-1' } }
  r._validateRegisterThing(valid)
  t.is(valid.info.status, WORK_ORDER_STATUSES.CLOSED)
  t.ok(valid.info.closedAt, 'register WO auto-closes on creation')
  t.alike(valid.info.partsMoves, [])
})

test('wo-spike: _validateRegisterThing — Type 1 preserves caller-supplied partsMoves', (t) => {
  const r = newRack()
  const entry = { partId: 'p1', fromLocation: null, toLocation: 'site.warehouse' }
  const valid = { info: { type: 1, deviceType: 'psu', deviceModel: 'PSU-1', deviceIdentifier: 'SN-1', partsMoves: [entry] } }
  r._validateRegisterThing(valid)
  t.is(valid.info.partsMoves.length, 1)
  t.is(valid.info.partsMoves[0].partId, 'p1')
})

test('wo-spike: _validateRegisterThing preserves caller-supplied remarks', (t) => {
  const r = newRack()
  const valid = { info: { type: 1, deviceType: 'psu', deviceModel: 'PSU-1', deviceIdentifier: 'SN-1', remarks: 'handle with care' } }
  r._validateRegisterThing(valid)
  t.is(valid.info.remarks, 'handle with care')
})

test('wo-spike: _validateRegisterThing rejects invalid warranty payload', (t) => {
  const r = newRack()
  const base = { type: 1, deviceType: 'psu', deviceModel: 'PSU-1', deviceIdentifier: 'SN-1' }
  t.exception(
    () => r._validateRegisterThing({ info: { ...base, warranty: { vendor: 'unknown', fields: {} } } }),
    /ERR_UNKNOWN_VENDOR/
  )
  t.exception(
    () => r._validateRegisterThing({ info: { ...base, warranty: { vendor: 'microbt', fields: {} } } }),
    /ERR_WARRANTY_MISSING_FIELDS/
  )
  const valid = { info: { ...base, warranty: { vendor: 'microbt', fields: { rmaNumber: 'RMA-1', faultCode: 'E03' } } } }
  r._validateRegisterThing(valid)
  t.is(valid.info.warranty.vendor, 'microbt')
})

test('wo-spike: _validateRegisterThing rejects missing deviceModel / deviceIdentifier', (t) => {
  const r = newRack()
  t.exception(
    () => r._validateRegisterThing({ info: { type: WORK_ORDER_TYPES.MOVE, deviceType: 'miner', deviceIdentifier: 'd' } }),
    /ERR_WO_DEVICE_MODEL_INVALID/
  )
  t.exception(
    () => r._validateRegisterThing({ info: { type: WORK_ORDER_TYPES.MOVE, deviceType: 'miner', deviceModel: 'm' } }),
    /ERR_WO_DEVICE_IDENTIFIER_INVALID/
  )
})

test('wo-spike: _validateRegisterThing requires issue for MICROBT_NON_MINER too', (t) => {
  const r = newRack()
  const base = { type: WORK_ORDER_TYPES.MICROBT_NON_MINER, deviceType: 'psu', deviceModel: 'm', deviceIdentifier: 'd' }
  t.exception(() => r._validateRegisterThing({ info: { ...base } }), /ERR_WO_ISSUE_INVALID/)

  const valid = { info: { ...base, issue: 'broken' } }
  r._validateRegisterThing(valid)
  t.is(valid.info.status, WORK_ORDER_STATUSES.OPEN)
})

test('wo-hbm: _validateRegisterThing accepts an HBM work order for a part and leaves it open', (t) => {
  const r = newRack()
  for (const deviceType of ['psu', 'hashboard', 'controller']) {
    const wo = { info: { type: WORK_ORDER_TYPES.HBM, deviceType, deviceModel: 'A3197', deviceIdentifier: 'SN-1', issue: 'no hash' } }
    r._validateRegisterThing(wo)
    t.is(wo.info.status, WORK_ORDER_STATUSES.OPEN)
    t.absent(wo.info.closedAt)
  }
})

test('wo-hbm: _validateRegisterThing rejects a miner and a missing issue on an HBM work order', (t) => {
  const r = newRack()
  const base = { type: WORK_ORDER_TYPES.HBM, deviceModel: 'A3197', deviceIdentifier: 'SN-1' }
  t.exception(() => r._validateRegisterThing({ info: { ...base, deviceType: 'miner', issue: 'i' } }), /ERR_WO_DEVICE_TYPE_INVALID/)
  t.exception(() => r._validateRegisterThing({ info: { ...base, deviceType: 'psu' } }), /ERR_WO_ISSUE_INVALID/)
})

test('wo-hbm: a closed HBM work order needs a reopen before any other edit', (t) => {
  const r = newRack()
  r.mem.things = {
    hbm: { id: 'hbm', info: { type: WORK_ORDER_TYPES.HBM, status: WORK_ORDER_STATUSES.CLOSED } }
  }
  t.exception(() => r._validateUpdateThing({ id: 'hbm', info: { issue: 'edited' } }), /ERR_WO_INVALID_STATUS_TRANSITION/)
  t.execution(() => r._validateUpdateThing({ id: 'hbm', info: { status: WORK_ORDER_STATUSES.OPEN } }))
})

test('wo-hbm: registerThing numbers HBM work orders on their own counter', async (t) => {
  const parent = Object.getPrototypeOf(WrkWorkOrderRack.prototype)
  const original = parent.registerThing
  const codes = []
  parent.registerThing = async function (req) { codes.push(req.code) }
  try {
    const r = newRack()
    await r.registerThing({ id: 'wo-a', info: { type: WORK_ORDER_TYPES.MICROBT_MINER } })
    await r.registerThing({ id: 'wo-b', info: { type: WORK_ORDER_TYPES.HBM } })
    await r.registerThing({ id: 'wo-c', info: { type: WORK_ORDER_TYPES.HBM } })
    t.alike(codes, ['IVI-3-0001', 'IVI-5-0001', 'IVI-5-0002'])
  } finally {
    parent.registerThing = original
  }
})

test('wo-spike: _validateUpdateThing enforces transitions and terminal-state guard', (t) => {
  const r = newRack()
  r.mem.things = {
    open: { id: 'open', info: { status: WORK_ORDER_STATUSES.OPEN } },
    closed: { id: 'closed', info: { status: WORK_ORDER_STATUSES.CLOSED } },
    cancelled: { id: 'cancelled', info: { status: WORK_ORDER_STATUSES.CANCELLED } }
  }

  // open → closed: ok
  r._validateUpdateThing({ id: 'open', info: { status: WORK_ORDER_STATUSES.CLOSED } })
  // open → in_progress: ok
  r._validateUpdateThing({ id: 'open', info: { status: WORK_ORDER_STATUSES.IN_PROGRESS } })
  // open → 'bogus': bad
  t.exception(() => r._validateUpdateThing({ id: 'open', info: { status: 'bogus' } }), /ERR_WO_INVALID_STATUS_TRANSITION/)

  // closed → open: ok (reopen)
  r._validateUpdateThing({ id: 'closed', info: { status: WORK_ORDER_STATUSES.OPEN } })
  // closed → non-status edit: still frozen
  t.exception(() => r._validateUpdateThing({ id: 'closed', info: { issue: 'x' } }), /ERR_WO_INVALID_STATUS_TRANSITION/)
  // closed → cancelled: only reopen (→ open) leaves the closed state
  t.exception(() => r._validateUpdateThing({ id: 'closed', info: { status: WORK_ORDER_STATUSES.CANCELLED } }), /ERR_WO_INVALID_STATUS_TRANSITION/)

  // cancelled → anything: still terminal (cancellation is not reopenable)
  t.exception(() => r._validateUpdateThing({ id: 'cancelled', info: { status: WORK_ORDER_STATUSES.CLOSED } }), /ERR_WO_INVALID_STATUS_TRANSITION/)
  t.exception(() => r._validateUpdateThing({ id: 'cancelled', info: { status: WORK_ORDER_STATUSES.OPEN } }), /ERR_WO_INVALID_STATUS_TRANSITION/)

  // unknown id
  t.exception(() => r._validateUpdateThing({ id: 'nope', info: {} }), /ERR_THING_NOTFOUND/)
})

test('wo-spike: _validateUpdateThing rejects a disallowed non-terminal transition (in_progress -> open)', (t) => {
  const r = newRack()
  r.mem.things = { wip: { id: 'wip', info: { status: WORK_ORDER_STATUSES.IN_PROGRESS } } }
  t.exception(
    () => r._validateUpdateThing({ id: 'wip', info: { status: WORK_ORDER_STATUSES.OPEN } }),
    /ERR_WO_INVALID_STATUS_TRANSITION/
  )
})

test('wo-spike: _validateUpdateThing keeps auto-closed REGISTER/MOVE WOs editable', (t) => {
  const r = newRack()
  r.mem.things = {
    reg: { id: 'reg', info: { status: WORK_ORDER_STATUSES.CLOSED, type: WORK_ORDER_TYPES.REGISTER } },
    mov: { id: 'mov', info: { status: WORK_ORDER_STATUSES.CLOSED, type: WORK_ORDER_TYPES.MOVE } },
    micro: { id: 'micro', info: { status: WORK_ORDER_STATUSES.CLOSED, type: WORK_ORDER_TYPES.MICROBT_MINER } }
  }
  r._validateUpdateThing({ id: 'reg', info: { assignedTo: 'u1' } })
  r._validateUpdateThing({ id: 'mov', info: { deviceModel: 'X' } })
  t.pass('register/move editable after auto-close')
  t.exception(() => r._validateUpdateThing({ id: 'micro', info: { issue: 'x' } }), /ERR_WO_INVALID_STATUS_TRANSITION/)
})

test('wo-spike: _validateUpdateThing allows reopening a closed WO of any type (closed → open)', (t) => {
  const r = newRack()
  r.mem.things = {
    micro: { id: 'micro', info: { status: WORK_ORDER_STATUSES.CLOSED, type: WORK_ORDER_TYPES.MICROBT_MINER } },
    mov: { id: 'mov', info: { status: WORK_ORDER_STATUSES.CLOSED, type: WORK_ORDER_TYPES.MOVE } }
  }
  // reopen leaves the closed state even for non-editable terminal types
  r._validateUpdateThing({ id: 'micro', info: { status: WORK_ORDER_STATUSES.OPEN } })
  r._validateUpdateThing({ id: 'mov', info: { status: WORK_ORDER_STATUSES.OPEN } })
  t.pass('closed WOs can be reopened regardless of type')
})

test('wo-spike: _validateUpdateThing validates warranty when provided', (t) => {
  const r = newRack()
  r.mem.things = { 'wo-1': { id: 'wo-1', info: { status: WORK_ORDER_STATUSES.OPEN } } }
  t.exception(
    () => r._validateUpdateThing({ id: 'wo-1', info: { warranty: { vendor: 'unknown', fields: {} } } }),
    /ERR_UNKNOWN_VENDOR/
  )
  t.exception(
    () => r._validateUpdateThing({ id: 'wo-1', info: { warranty: { vendor: 'microbt', fields: {} } } }),
    /ERR_WARRANTY_MISSING_FIELDS/
  )
  // valid warranty does not throw
  r._validateUpdateThing({ id: 'wo-1', info: { warranty: { vendor: 'microbt', fields: { rmaNumber: 'X', faultCode: 'Y' } } } })
  // clearing warranty to null is allowed
  r._validateUpdateThing({ id: 'wo-1', info: { warranty: null } })
})

test('wo-spike: registerThing auto-generates a code from prefix, type and counter', async (t) => {
  const parent = Object.getPrototypeOf(WrkWorkOrderRack.prototype)
  const original = parent.registerThing
  let receivedReq = null
  parent.registerThing = async function (req) {
    receivedReq = req
    this.mem.things[req.id] = { id: req.id, code: req.code, info: req.info }
  }

  try {
    const r = newRack()
    const result = await r.registerThing({ id: 'wo-1', info: { type: WORK_ORDER_TYPES.MICROBT_MINER } })
    t.is(receivedReq.code, `IVI-${WORK_ORDER_TYPES.MICROBT_MINER}-0001`)
    t.is(result.id, 'wo-1')
    t.is(result.code, receivedReq.code)
  } finally {
    parent.registerThing = original
  }
})

test('wo-spike: registerThing keeps a caller-supplied code and skips counter generation', async (t) => {
  const parent = Object.getPrototypeOf(WrkWorkOrderRack.prototype)
  const original = parent.registerThing
  parent.registerThing = async function (req) {
    this.mem.things[req.id] = { id: req.id, code: req.code, info: req.info }
  }

  try {
    const r = newRack()
    const result = await r.registerThing({ id: 'wo-2', code: 'MANUAL-1', info: { type: WORK_ORDER_TYPES.MOVE } })
    t.is(result.code, 'MANUAL-1')
    t.is(r._workOrderCounterCache, undefined, 'counter cache untouched when code is supplied')
  } finally {
    parent.registerThing = original
  }
})

test('wo-spike: registerThing returns null when the thing was not stored', async (t) => {
  const parent = Object.getPrototypeOf(WrkWorkOrderRack.prototype)
  const original = parent.registerThing
  parent.registerThing = async function () {}

  try {
    const r = newRack()
    const result = await r.registerThing({ id: 'missing', info: { type: WORK_ORDER_TYPES.MOVE } })
    t.is(result, null)
  } finally {
    parent.registerThing = original
  }
})

test('wo-spike: updateThing delegates to super.updateThing and returns the stored thing', async (t) => {
  const parent = Object.getPrototypeOf(WrkWorkOrderRack.prototype)
  const original = parent.updateThing
  parent.updateThing = async function (req) {
    this.mem.things[req.id] = { id: req.id, info: req.info }
  }

  try {
    const r = newRack()
    const result = await r.updateThing({ id: 'wo-1', info: { status: WORK_ORDER_STATUSES.CLOSED } })
    t.is(result.id, 'wo-1')
    t.is(result.info.status, WORK_ORDER_STATUSES.CLOSED)
  } finally {
    parent.updateThing = original
  }
})

test('wo-file: every file method rejects a non-work_order type', async (t) => {
  const r = newFileRack()
  await t.exception(() => r.storeFile({ type: 'other' }), /ERR_FILE_TYPE_INVALID/)
  await t.exception(() => r.loadFile({ type: 'other' }), /ERR_FILE_TYPE_INVALID/)
  await t.exception(() => r.removeFile({ type: 'other' }), /ERR_FILE_TYPE_INVALID/)
})

test('wo-file: storeFile / removeFile are blocked on a slave node', async (t) => {
  const r = newFileRack({ slave: true })
  await t.exception(() => r.storeFile({ ...WO_FILE, workOrderId: 'wo-1' }), /ERR_SLAVE_BLOCK/)
  await t.exception(() => r.removeFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-1' }), /ERR_SLAVE_BLOCK/)
})

test('wo-file: storeFile requires the work order to exist', async (t) => {
  const r = newFileRack()
  await t.exception(
    () => r.storeFile({ ...WO_FILE, workOrderId: 'missing', mime: 'text/plain', contentBase64: Buffer.from('hi').toString('base64') }),
    /ERR_WO_FILE_WORK_ORDER_NOT_FOUND/
  )
})

test('wo-file: storeFile requires contentBase64', async (t) => {
  const r = newFileRack()
  r.mem.things = { 'wo-1': { id: 'wo-1', info: {} } }
  await t.exception(
    () => r.storeFile({ ...WO_FILE, workOrderId: 'wo-1', mime: 'text/plain' }),
    /ERR_WO_FILE_CONTENT_REQUIRED/
  )
})

test('wo-file: storeFile rejects a disallowed mime type', async (t) => {
  const r = newFileRack()
  r.mem.things = { 'wo-1': { id: 'wo-1', info: {} } }
  await t.exception(
    () => r.storeFile({
      ...WO_FILE,
      workOrderId: 'wo-1',
      mime: 'application/x-evil',
      contentBase64: Buffer.from('hi').toString('base64')
    }),
    /ERR_FILE_MIME_NOT_ALLOWED/
  )
})

test('wo-file: storeFile rejects a single-call file larger than workOrderFileSingleMaxBytes', async (t) => {
  const r = newFileRack()
  r.workOrderFileSingleMaxBytes = 2
  r.mem.things = { 'wo-1': { id: 'wo-1', info: {} } }
  const contentBase64 = Buffer.from('this is definitely too large').toString('base64')
  await t.exception(
    () => r.storeFile({ ...WO_FILE, workOrderId: 'wo-1', mime: 'text/plain', contentBase64 }),
    /ERR_FILE_TOO_LARGE/
  )
})

test('wo-file: storeFile stores a blob once the work order exists', async (t) => {
  const r = newFileRack()
  r.mem.things = { 'wo-1': { id: 'wo-1', info: {} } }
  const meta = await r.storeFile({
    ...WO_FILE,
    workOrderId: 'wo-1',
    name: 'n.txt',
    mime: 'text/plain',
    user: 'u',
    contentBase64: Buffer.from('hi').toString('base64')
  })
  t.is(meta.mime, 'text/plain')
  t.ok(meta.blobRef, 'returns a blob descriptor')
})

test('wo-file: loadFile / removeFile resolve the blob from the WO record by fileId', async (t) => {
  const blobRef = { blockOffset: 1, byteOffset: 2, blockLength: 1, byteLength: 4 }
  const r = newFileRack()
  r.mem.things = { 'wo-1': { id: 'wo-1', info: { files: [{ id: 'f-1', blobRef }] } } }

  const loaded = await r.loadFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-1' })
  t.is(loaded.contentBase64, Buffer.from('data').toString('base64'))

  const out = await r.removeFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-1' })
  t.alike(out, { cleared: true })
})

test('wo-file: loadFile / removeFile reject a fileId not on the named work order', async (t) => {
  const r = newFileRack()
  r.mem.things = { 'wo-1': { id: 'wo-1', info: { files: [{ id: 'f-1', blobRef: {} }] } } }
  await t.exception(() => r.loadFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-x' }), /ERR_WO_FILE_NOT_FOUND/)
  await t.exception(() => r.removeFile({ ...WO_FILE, workOrderId: 'wo-2', fileId: 'f-1' }), /ERR_WO_FILE_WORK_ORDER_NOT_FOUND/)
})

test('wo-file: removeFile reports cleared:false when the blob clear throws', async (t) => {
  let logged = false
  const r = newFileRack({
    blobs: { put: async () => ({}), get: async () => Buffer.alloc(0), clear: async () => { throw new Error('boom') } }
  })
  r.debugError = () => { logged = true }
  r.mem.things = { 'wo-1': { id: 'wo-1', info: { files: [{ id: 'f-1', blobRef: {} }] } } }
  const out = await r.removeFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-1' })
  t.alike(out, { cleared: false }, 'caller can tell the blob clear failed')
  t.ok(logged, 'failure is logged via debugError')
})

test('wo-spike: getThingType / getThingTags identify WOs', (t) => {
  const parent = Object.getPrototypeOf(WrkWorkOrderRack.prototype)
  const originalType = parent.getThingType
  const originalTags = parent.getThingTags
  parent.getThingType = function () { return 'inventory' }
  parent.getThingTags = function () { return ['inventory'] }
  try {
    const r = Object.create(WrkWorkOrderRack.prototype)
    t.is(r.getThingType(), 'inventory-work_order')
    t.ok(r.getThingTags().includes('work_order'))
  } finally {
    parent.getThingType = originalType
    parent.getThingTags = originalTags
  }
})

function newCommentRack ({ slave = false } = {}) {
  const r = Object.create(WrkWorkOrderRack.prototype)
  const wo = { id: 'wo-1', code: 'IVI-3-0001', type: 'inventory-work_order', tags: [], info: { status: 'open' }, comments: [] }
  r.ctx = { slave }
  r.mem = { things: { 'wo-1': wo } }
  r.things = new MockBee()
  r.things.data.set('wo-1', JSON.stringify(wo))
  return r
}

test('wo-comment: saveThingComment with kind persists a tagged entry', async (t) => {
  const r = newCommentRack()
  const res = await r.saveThingComment({ thingId: 'wo-1', comment: 'original PSU had scorch marks', user: 'tech@x', kind: 'note' })
  t.is(res, 1)
  const stored = JSON.parse(r.things.data.get('wo-1'))
  t.is(stored.comments.length, 1)
  const entry = stored.comments[0]
  t.ok(entry.id)
  t.ok(entry.ts)
  t.is(entry.comment, 'original PSU had scorch marks')
  t.is(entry.user, 'tech@x')
  t.is(entry.kind, 'note')
  t.is(r.mem.things['wo-1'].comments.length, 1, 'mem mirror updated')
})

test('wo-comment: saveThingComment without kind keeps the legacy entry shape', async (t) => {
  const r = newCommentRack()
  const res = await r.saveThingComment({ thingId: 'wo-1', comment: 'reseated PSU connector', user: 'tech@x' })
  t.is(res, 1)
  const entry = JSON.parse(r.things.data.get('wo-1')).comments[0]
  t.is(entry.comment, 'reseated PSU connector')
  t.absent('kind' in entry, 'no kind key on untagged entries')
})

test('wo-comment: saveThingComment rejects unknown kinds', async (t) => {
  const r = newCommentRack()
  await t.exception(() => r.saveThingComment({ thingId: 'wo-1', comment: 'x', user: 'u', kind: 'bogus' }), /ERR_WO_COMMENT_KIND_INVALID/)
  const stored = JSON.parse(r.things.data.get('wo-1'))
  t.is(stored.comments.length, 0, 'nothing persisted')
})

test('wo-comment: saveThingComment with kind is blocked on slaves and missing things', async (t) => {
  const slave = newCommentRack({ slave: true })
  await t.exception(() => slave.saveThingComment({ thingId: 'wo-1', comment: 'x', user: 'u', kind: 'note' }), /ERR_SLAVE_BLOCK/)

  const r = newCommentRack()
  await t.exception(() => r.saveThingComment({ thingId: 'wo-2', comment: 'x', user: 'u', kind: 'note' }), /ERR_THING_NOTFOUND/)
})

test('wo-comment: listThings filters comments by commentsKind', (t) => {
  const r = Object.create(WrkWorkOrderRack.prototype)
  r.rackId = 'rack-1'
  r.mem = {
    things: {
      'wo-1': {
        id: 'wo-1',
        code: 'IVI-3-0001',
        type: 'inventory-work_order',
        tags: [],
        info: { status: 'open' },
        comments: [
          { id: 'c-1', ts: 1, comment: 'inspected miner', user: 'a' },
          { id: 'c-2', ts: 2, comment: 'correction: HB-2 was faulty', user: 'a', kind: 'note' },
          { id: 'c-3', ts: 3, comment: 'swapped PSU', user: 'b' }
        ]
      }
    }
  }

  const notes = r.listThings({ commentsKind: 'note' })
  t.is(notes.length, 1)
  t.alike(notes[0].comments.map((c) => c.id), ['c-2'])

  const log = r.listThings({ commentsKind: null })
  t.alike(log[0].comments.map((c) => c.id), ['c-1', 'c-3'])

  const all = r.listThings({})
  t.is(all[0].comments.length, 3, 'no filter without commentsKind')
  t.is(r.mem.things['wo-1'].comments.length, 3, 'stored comments untouched')
})

const LOCKED_INFO = { locked: true, lockedBy: 'mgr@x', lockedAt: 1 }

test('wo-lock: _validateRegisterThing always creates an unlocked WO', (t) => {
  const r = newRack()
  const valid = { info: { type: 1, deviceType: 'miner', deviceModel: 'm', deviceIdentifier: 'd', locked: true, lockedBy: 'x', lockedAt: 5 } }
  r._validateRegisterThing(valid)
  t.is(valid.info.locked, false)
  t.is(valid.info.lockedBy, null)
  t.is(valid.info.lockedAt, null)
})

test('wo-lock: a lock-only update locks a WO of any status and stamps lockedBy / lockedAt', (t) => {
  const r = newRack()
  r.mem.things = {
    open: { id: 'open', info: { type: 5, status: WORK_ORDER_STATUSES.OPEN } },
    closed: { id: 'closed', info: { type: 3, status: WORK_ORDER_STATUSES.CLOSED } },
    cancelled: { id: 'cancelled', info: { type: 4, status: WORK_ORDER_STATUSES.CANCELLED } }
  }

  for (const id of ['open', 'closed', 'cancelled']) {
    const before = Date.now()
    const req = { id, user: 'mgr@x', actionId: 'a-1', info: { locked: true, lockedBy: 'forged', lockedAt: 1 } }
    r._validateUpdateThing(req)
    t.is(req.info.locked, true, `${id}: locked`)
    t.is(req.info.lockedBy, 'mgr@x', `${id}: lockedBy comes from the request user, not the payload`)
    t.ok(req.info.lockedAt >= before, `${id}: lockedAt stamped by the worker`)
  }

  const anon = { id: 'open', info: { locked: true } }
  r._validateUpdateThing(anon)
  t.is(anon.info.lockedBy, null, 'lockedBy is null without a request user')
})

test('wo-lock: a locked WO rejects every update except a lock-only unlock', (t) => {
  const r = newRack()
  r.mem.things = {
    open: { id: 'open', info: { type: 5, status: WORK_ORDER_STATUSES.OPEN, ...LOCKED_INFO } },
    closed: { id: 'closed', info: { type: 3, status: WORK_ORDER_STATUSES.CLOSED, ...LOCKED_INFO } }
  }
  const rejected = [
    { id: 'open', info: { issue: 'x' } },
    { id: 'open', info: { status: WORK_ORDER_STATUSES.CLOSED } },
    { id: 'open', info: { status: WORK_ORDER_STATUSES.CANCELLED } },
    { id: 'open', info: { assignedTo: 'tech@x' } },
    { id: 'open', info: { files: [] } },
    { id: 'open', info: { partsMoves: [] } },
    { id: 'open', info: { locked: true } },
    { id: 'open', info: { locked: false, issue: 'x' } },
    { id: 'open', info: { locked: false }, forceOverwrite: true },
    { id: 'open', info: { locked: false }, comment: 'unlocking', user: 'mgr@x' },
    { id: 'open', info: { locked: false }, tags: ['t'] },
    { id: 'open', info: { locked: 'false' } },
    { id: 'open', opts: { a: 1 } },
    { id: 'closed', info: { status: WORK_ORDER_STATUSES.OPEN } },
    { id: 'closed', info: { warranty: null } }
  ]
  for (const req of rejected) {
    t.exception(() => r._validateUpdateThing(req), /ERR_WO_LOCKED/, JSON.stringify(req))
  }
})

test('wo-lock: unlock clears lockedBy / lockedAt and restores normal behaviour', (t) => {
  const r = newRack()
  r.mem.things = {
    closed: { id: 'closed', info: { type: 3, status: WORK_ORDER_STATUSES.CLOSED, ...LOCKED_INFO } }
  }

  const req = { id: 'closed', user: 'mgr@x', info: { locked: false } }
  r._validateUpdateThing(req)
  t.alike(req.info, { locked: false, lockedBy: null, lockedAt: null })

  // mirror what the template writes back to mem after the update
  Object.assign(r.mem.things.closed.info, req.info)
  r._validateUpdateThing({ id: 'closed', info: { status: WORK_ORDER_STATUSES.OPEN } })
  t.exception(
    () => r._validateUpdateThing({ id: 'closed', info: { issue: 'x' } }),
    /ERR_WO_INVALID_STATUS_TRANSITION/,
    'the closed-WO guard applies again once unlocked'
  )
})

test('wo-lock: locked must be a boolean', (t) => {
  const r = newRack()
  r.mem.things = { open: { id: 'open', info: { status: WORK_ORDER_STATUSES.OPEN } } }
  t.exception(() => r._validateUpdateThing({ id: 'open', info: { locked: 'yes' } }), /ERR_WO_LOCK_INVALID/)
  t.exception(() => r._validateUpdateThing({ id: 'open', info: { locked: 1, lockedBy: 'x' } }), /ERR_WO_LOCK_INVALID/)
})

test('wo-lock: an ordinary update cannot write any lock field', (t) => {
  const r = newRack()
  r.mem.things = { open: { id: 'open', info: { status: WORK_ORDER_STATUSES.OPEN } } }
  for (const locked of [true, false, 'yes']) {
    const req = { id: 'open', info: { issue: 'x', locked, lockedBy: 'forged', lockedAt: 1 } }
    r._validateUpdateThing(req)
    t.alike(req.info, { issue: 'x' }, `locked: ${JSON.stringify(locked)} is dropped, not applied`)
  }
})

test('wo-lock: an unlocked WO keeps its existing update rules', (t) => {
  const r = newRack()
  r.mem.things = {
    open: { id: 'open', info: { status: WORK_ORDER_STATUSES.OPEN, locked: false, lockedBy: null, lockedAt: null } },
    legacy: { id: 'legacy', info: { status: WORK_ORDER_STATUSES.OPEN } }
  }
  r._validateUpdateThing({ id: 'open', info: { issue: 'x' } })
  r._validateUpdateThing({ id: 'legacy', info: { status: WORK_ORDER_STATUSES.CLOSED } })
  r._validateUpdateThing({ id: 'open', info: { locked: false } })
  t.pass('edits and no-op unlocks pass; WOs stored before the lock field are unlocked')
})

function lockCommentRack (opts) {
  const r = newCommentRack(opts)
  const wo = r.mem.things['wo-1']
  wo.info = { ...wo.info, ...LOCKED_INFO }
  wo.comments = [{ id: 'c-1', ts: 1, comment: 'seen', user: 'tech@x', kind: 'note' }]
  r.things.data.set('wo-1', JSON.stringify(wo))
  return r
}

test('wo-lock: comment create, edit and delete are rejected on a locked WO', async (t) => {
  const r = lockCommentRack()
  await t.exception(() => r.saveThingComment({ thingId: 'wo-1', comment: 'x', user: 'tech@x', kind: 'note' }), /ERR_WO_LOCKED/)
  await t.exception(() => r.saveThingComment({ thingId: 'wo-1', comment: 'x', user: 'tech@x' }), /ERR_WO_LOCKED/)
  await t.exception(() => r.editThingComment({ thingId: 'wo-1', id: 'c-1', comment: 'y', user: 'tech@x' }), /ERR_WO_LOCKED/)
  await t.exception(() => r.deleteThingComment({ thingId: 'wo-1', id: 'c-1', user: 'tech@x' }), /ERR_WO_LOCKED/)

  const stored = JSON.parse(r.things.data.get('wo-1'))
  t.alike(stored.comments.map((c) => c.comment), ['seen'], 'comments untouched')
})

test('wo-lock: comment edit and delete work once the WO is unlocked', async (t) => {
  const r = lockCommentRack()
  const wo = r.mem.things['wo-1']
  wo.info = { ...wo.info, locked: false, lockedBy: null, lockedAt: null }
  r.things.data.set('wo-1', JSON.stringify(wo))
  await r.editThingComment({ thingId: 'wo-1', id: 'c-1', comment: 'edited', user: 'tech@x' })
  t.is(JSON.parse(r.things.data.get('wo-1')).comments[0].comment, 'edited')
  await r.deleteThingComment({ thingId: 'wo-1', id: 'c-1', user: 'tech@x' })
  t.is(JSON.parse(r.things.data.get('wo-1')).comments.length, 0)
})

test('wo-lock: comment writes keep slave and not-found errors ahead of the lock', async (t) => {
  const slave = lockCommentRack({ slave: true })
  await t.exception(() => slave.saveThingComment({ thingId: 'wo-1', comment: 'x', user: 'u', kind: 'note' }), /ERR_SLAVE_BLOCK/)
  const r = lockCommentRack()
  await t.exception(() => r.editThingComment({ thingId: 'wo-2', id: 'c-1', comment: 'x', user: 'u' }), /ERR_THING_NOTFOUND/)
})

test('wo-lock: storeFile and removeFile are rejected on a locked WO; loadFile still works', async (t) => {
  const calls = []
  const r = newFileRack({
    blobs: {
      put: async () => { calls.push('put'); return {} },
      get: async () => Buffer.from('data'),
      clear: async () => { calls.push('clear') }
    }
  })
  r.mem.things = { 'wo-1': { id: 'wo-1', info: { ...LOCKED_INFO, files: [{ id: 'f-1', blobRef: {} }] } } }

  await t.exception(
    () => r.storeFile({ ...WO_FILE, workOrderId: 'wo-1', mime: 'text/plain', contentBase64: Buffer.from('hi').toString('base64') }),
    /ERR_WO_LOCKED/
  )
  await t.exception(() => r.removeFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-1' }), /ERR_WO_LOCKED/)
  t.alike(calls, [], 'no blob written or cleared')

  const loaded = await r.loadFile({ ...WO_FILE, workOrderId: 'wo-1', fileId: 'f-1' })
  t.is(loaded.contentBase64, Buffer.from('data').toString('base64'))
})
