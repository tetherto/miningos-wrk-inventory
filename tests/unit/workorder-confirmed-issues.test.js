'use strict'

const test = require('brittle')
const WrkWorkOrderRack = require('../../workers/lib/workorder-worker-base')
const {
  CONFIRMED_ISSUE_KEYS,
  validateConfirmedIssues,
  isConfirmedIssuesOnlyUpdate,
  sameValue
} = require('../../workers/lib/confirmed-issues')
const {
  WORK_ORDER_STATUSES,
  WORK_ORDER_TYPES,
  WORK_ORDER_CONFIRMED_ISSUES
} = require('../../workers/lib/constants')

const { OPEN, IN_PROGRESS, CLOSED, CANCELLED } = WORK_ORDER_STATUSES
const NOTE = { id: 'c1', ts: 1, comment: 'why', user: 'u', kind: 'note' }

function newRack ({ closeChecks = true } = {}) {
  const r = Object.create(WrkWorkOrderRack.prototype)
  r.mem = { things: {} }
  r.workOrderCloseChecks = closeChecks
  return r
}

function addWo (r, id, info, comments = []) {
  r.mem.things[id] = {
    id,
    comments,
    info: { locked: false, lockedBy: null, lockedAt: null, ...info }
  }
}

// Validates like updateThing does, then merges info like the thing template.
function apply (r, data) {
  r._validateUpdateThing(data)
  const thg = r.mem.things[data.id]
  thg.info = data.forceOverwrite ? data.info : { ...thg.info, ...data.info }
}

function withNow (ts, fn) {
  const original = Date.now
  Date.now = () => ts
  try { return fn() } finally { Date.now = original }
}

const repairWo = (type, extra = {}) => ({
  type,
  status: OPEN,
  issue: 'no hash',
  confirmedIssues: ['hb_repair.i2c_bus'],
  ...extra
})

test('wo-issues: taxonomy has 5 parents and 15 unique sub keys prefixed by their parent', (t) => {
  t.is(WORK_ORDER_CONFIRMED_ISSUES.length, 5)
  t.is(CONFIRMED_ISSUE_KEYS.size, 15)
  for (const parent of WORK_ORDER_CONFIRMED_ISSUES) {
    for (const sub of parent.subs) t.ok(sub.key.startsWith(`${parent.key}.`), sub.key)
  }
  t.ok(CONFIRMED_ISSUE_KEYS.has('cb_replace.erratic_behavior'))
  t.ok(CONFIRMED_ISSUE_KEYS.has('psu_replace.erratic_behavior'))
})

test('wo-issues: validateConfirmedIssues accepts known unique sub keys only', (t) => {
  t.execution(() => validateConfirmedIssues(undefined))
  t.execution(() => validateConfirmedIssues([]))
  t.execution(() => validateConfirmedIssues(['hb_repair.i2c_bus', 'other.clarify_in_remarks']))
  for (const bad of [null, 'hb_repair.i2c_bus', {}, ['hb_repair'], ['nope'], [1], ['hb_repair.i2c_bus', 'hb_repair.i2c_bus']]) {
    t.exception(() => validateConfirmedIssues(bad), /ERR_WO_CONFIRMED_ISSUES_INVALID/, JSON.stringify(bad))
  }
})

test('wo-issues: confirmedIssues shape is checked on register and update of any WO', (t) => {
  const r = newRack({ closeChecks: false })
  const base = { type: WORK_ORDER_TYPES.HBM, deviceType: 'psu', deviceModel: 'PS273A', deviceIdentifier: 'SN-1', issue: 'x' }
  t.exception(() => r._validateRegisterThing({ info: { ...base, confirmedIssues: ['bad'] } }), /ERR_WO_CONFIRMED_ISSUES_INVALID/)
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.MICROBT_MINER))
  t.exception(() => r._validateUpdateThing({ id: 'wo', info: { confirmedIssues: 'hb_repair.i2c_bus' } }), /ERR_WO_CONFIRMED_ISSUES_INVALID/)
  t.execution(() => r._validateUpdateThing({ id: 'wo', info: { confirmedIssues: [] } }), 'an open WO may clear them')
})

test('wo-close: each repair type needs an issue, confirmed issues and, for clarify, a Remarks note', (t) => {
  for (const type of [WORK_ORDER_TYPES.MICROBT_MINER, WORK_ORDER_TYPES.MICROBT_NON_MINER, WORK_ORDER_TYPES.HBM]) {
    const r = newRack()
    addWo(r, 'blank', repairWo(type, { issue: '  ' }))
    addWo(r, 'none', repairWo(type, { confirmedIssues: undefined }))
    addWo(r, 'empty', repairWo(type, { confirmedIssues: [] }))
    addWo(r, 'clarify', repairWo(type, { confirmedIssues: ['other.clarify_in_remarks'] }), [{ ts: 1, comment: 'update log', user: 'u' }])
    addWo(r, 'noted', repairWo(type, { confirmedIssues: ['other.clarify_in_remarks'] }), [NOTE])
    addWo(r, 'ok', repairWo(type, { status: IN_PROGRESS }))

    const close = (id, info = {}) => r._validateUpdateThing({ id, info: { status: CLOSED, ...info } })
    t.exception(() => close('blank'), /ERR_WO_CLOSE_ISSUE_REQUIRED/)
    t.exception(() => close('none'), /ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED/)
    t.exception(() => close('empty'), /ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED/)
    t.exception(() => close('clarify'), /ERR_WO_CLOSE_REMARKS_REQUIRED/, 'a comment without kind note does not count')
    t.execution(() => close('noted'))
    t.execution(() => close('ok'))
  }
})

test('wo-close: the checks read the WO as it will be after the write', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.HBM, { confirmedIssues: [] }))
  t.execution(() => r._validateUpdateThing({ id: 'wo', info: { status: CLOSED, confirmedIssues: ['psu_replace.no_power_to_hb'] } }))
  addWo(r, 'wo2', repairWo(WORK_ORDER_TYPES.HBM))
  t.exception(() => r._validateUpdateThing({ id: 'wo2', info: { status: CLOSED, issue: '' } }), /ERR_WO_CLOSE_ISSUE_REQUIRED/)
})

test('wo-close: Register and Move WOs close without the checks', (t) => {
  const r = newRack()
  const base = { deviceType: 'psu', deviceModel: 'PS273A', deviceIdentifier: 'SN-1' }
  for (const type of [WORK_ORDER_TYPES.REGISTER, WORK_ORDER_TYPES.MOVE]) {
    const wo = { info: { ...base, type } }
    t.execution(() => r._validateRegisterThing(wo))
    t.is(wo.info.status, CLOSED)
    t.ok(wo.info.closedAt)
  }
})

test('wo-close: the checks are off unless workOrderCloseChecks is set', (t) => {
  const r = newRack({ closeChecks: false })
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.MICROBT_MINER, { confirmedIssues: undefined }))
  t.execution(() => r._validateUpdateThing({ id: 'wo', info: { status: CLOSED } }))
})

test('wo-close: cancelling a repair WO skips the checks', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.HBM, { confirmedIssues: [] }))
  t.execution(() => r._validateUpdateThing({ id: 'wo', info: { status: CANCELLED } }))
})

test('wo-close: registering a closed repair WO runs the same checks', (t) => {
  const r = newRack()
  const base = { type: WORK_ORDER_TYPES.HBM, deviceType: 'psu', deviceModel: 'PS273A', deviceIdentifier: 'SN-1', issue: 'x', status: CLOSED }
  t.exception(() => r._validateRegisterThing({ info: { ...base } }), /ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED/)
  t.exception(
    () => r._validateRegisterThing({ info: { ...base, confirmedIssues: ['other.clarify_in_remarks'] } }),
    /ERR_WO_CLOSE_REMARKS_REQUIRED/
  )
  t.execution(() => r._validateRegisterThing({ info: { ...base, confirmedIssues: ['hb_repair.uart_io'] } }))
})

test('wo-closedAt: the worker stamps closedAt on register and ignores a caller value', (t) => {
  const r = newRack()
  const base = { deviceType: 'psu', deviceModel: 'PS273A', deviceIdentifier: 'SN-1' }
  const reg = { info: { ...base, type: WORK_ORDER_TYPES.REGISTER, closedAt: 5 } }
  withNow(1000, () => r._validateRegisterThing(reg))
  t.is(reg.info.closedAt, 1000)
  const open = { info: { ...base, type: WORK_ORDER_TYPES.HBM, issue: 'x', closedAt: 5 } }
  r._validateRegisterThing(open)
  t.is(open.info.closedAt, null)
})

test('wo-closedAt: close stamps, reopen nulls, re-close moves it to the new day', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.MICROBT_MINER))
  withNow(1000, () => apply(r, { id: 'wo', info: { status: CLOSED, closedAt: 1 } }))
  t.is(r.mem.things.wo.info.closedAt, 1000, 'caller value ignored on close')
  withNow(2000, () => apply(r, { id: 'wo', info: { status: OPEN, closedAt: 7 } }))
  t.is(r.mem.things.wo.info.closedAt, null, 'caller value ignored on reopen')
  withNow(3000, () => apply(r, { id: 'wo', info: { status: CLOSED } }))
  t.is(r.mem.things.wo.info.closedAt, 3000)
})

test('wo-closedAt: an ordinary edit cannot write closedAt', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.HBM, { closedAt: null }))
  apply(r, { id: 'wo', info: { issue: 'other', closedAt: 99 } })
  t.is(r.mem.things.wo.info.closedAt, null)
  addWo(r, 'reg', { type: WORK_ORDER_TYPES.REGISTER, status: CLOSED, closedAt: 1000 })
  apply(r, { id: 'reg', info: { assignedTo: 'u1', closedAt: 99 } })
  t.is(r.mem.things.reg.info.closedAt, 1000, 'an editable closed WO keeps its date')
})

test('wo-closedAt: forceOverwrite keeps the stored closedAt', (t) => {
  const r = newRack()
  addWo(r, 'reg', { type: WORK_ORDER_TYPES.REGISTER, status: CLOSED, closedAt: 1000 })
  apply(r, { id: 'reg', forceOverwrite: true, info: { type: WORK_ORDER_TYPES.REGISTER, status: CLOSED, closedAt: 5 } })
  t.is(r.mem.things.reg.info.closedAt, 1000)
})

test('wo-backfill: a closed repair WO takes confirmedIssues without a reopen and keeps closedAt', (t) => {
  for (const type of [WORK_ORDER_TYPES.MICROBT_MINER, WORK_ORDER_TYPES.MICROBT_NON_MINER, WORK_ORDER_TYPES.HBM]) {
    const r = newRack()
    addWo(r, 'wo', repairWo(type, { status: CLOSED, closedAt: 1000, confirmedIssues: undefined }))
    withNow(5000, () => apply(r, { id: 'wo', info: { confirmedIssues: ['cb_replace.network_fail'] } }))
    t.alike(r.mem.things.wo.info.confirmedIssues, ['cb_replace.network_fail'])
    t.is(r.mem.things.wo.info.closedAt, 1000)
    t.is(r.mem.things.wo.info.status, CLOSED)
  }
})

test('wo-backfill: a form save resending stored values still counts as a backfill', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.HBM, { status: CLOSED, closedAt: 1000, warranty: null }))
  t.execution(() => apply(r, {
    id: 'wo',
    info: { status: CLOSED, issue: 'no hash', warranty: null, closedAt: 42, confirmedIssues: ['hb_repair.single_asic'] }
  }))
  t.is(r.mem.things.wo.info.closedAt, 1000)
})

test('wo-backfill: resent objects match their stored values whatever the key order', (t) => {
  const warranty = { vendor: 'wm', until: 100, rma: { id: 'r-1', open: true } }
  const move = { role: 'diagnosis', partCode: 'PS-WM-APW12-01', ts: 5 }
  const current = { info: { status: CLOSED, warranty, partsMoves: [move] } }
  t.ok(isConfirmedIssuesOnlyUpdate({
    info: {
      confirmedIssues: [],
      warranty: { rma: { open: true, id: 'r-1' }, until: 100, vendor: 'wm' },
      partsMoves: [{ ts: 5, partCode: 'PS-WM-APW12-01', role: 'diagnosis' }]
    }
  }, current))
  t.absent(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [], warranty: { ...warranty, until: 101 } } }, current), 'changed value')
  t.absent(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [], warranty: { ...warranty, extra: null } } }, current), 'added key')
  t.absent(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [], partsMoves: [move, move] } }, current), 'added entry')
  t.absent(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [], partsMoves: { 0: move } } }, current), 'object for array')
})

test('wo-backfill: a resent lock field is dropped, never applied', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.HBM, { status: CLOSED, closedAt: 1000, locked: false, lockedBy: null, lockedAt: null }))
  for (const locked of [false, true]) {
    const req = { id: 'wo', info: { confirmedIssues: ['hb_repair.i2c_bus'], locked, lockedBy: 'forged', lockedAt: 1 } }
    r._validateUpdateThing(req)
    t.alike(req.info, { confirmedIssues: ['hb_repair.i2c_bus'] }, `locked: ${locked}`)
  }
})

test('wo-backfill: an empty list, another change, a comment or an invalid key is refused', (t) => {
  const r = newRack()
  addWo(r, 'wo', repairWo(WORK_ORDER_TYPES.HBM, { status: CLOSED, closedAt: 1000 }))
  t.exception(() => r._validateUpdateThing({ id: 'wo', info: { confirmedIssues: [] } }), /ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED/)
  t.exception(
    () => r._validateUpdateThing({ id: 'wo', info: { confirmedIssues: ['hb_repair.i2c_bus'], issue: 'edited' } }),
    /ERR_WO_INVALID_STATUS_TRANSITION/
  )
  t.exception(
    () => r._validateUpdateThing({ id: 'wo', comment: 'x', user: 'u', info: { confirmedIssues: ['hb_repair.i2c_bus'] } }),
    /ERR_WO_INVALID_STATUS_TRANSITION/
  )
  t.exception(() => r._validateUpdateThing({ id: 'wo', info: { confirmedIssues: ['hb_repair'] } }), /ERR_WO_CONFIRMED_ISSUES_INVALID/)
})

test('wo-backfill: a locked or cancelled WO refuses it', (t) => {
  const r = newRack()
  addWo(r, 'locked', repairWo(WORK_ORDER_TYPES.HBM, { status: CLOSED, locked: true }))
  addWo(r, 'cancelled', repairWo(WORK_ORDER_TYPES.HBM, { status: CANCELLED }))
  const data = { info: { confirmedIssues: ['hb_repair.i2c_bus'] } }
  t.exception(() => r._validateUpdateThing({ id: 'locked', ...data }), /ERR_WO_LOCKED/)
  t.exception(() => r._validateUpdateThing({ id: 'cancelled', ...data }), /ERR_WO_INVALID_STATUS_TRANSITION/)
})

test('wo-backfill: sameValue compares primitives strictly', (t) => {
  t.ok(sameValue('x', 'x'))
  t.ok(sameValue(5, 5))
  t.ok(sameValue(null, null))
  t.ok(sameValue(undefined, undefined))
  t.absent(sameValue(5, '5'), 'no type coercion')
  t.absent(sameValue(0, false))
  t.absent(sameValue(null, undefined))
  t.absent(sameValue('', null))
})

test('wo-backfill: sameValue never matches null or a primitive against an object', (t) => {
  t.absent(sameValue(null, {}))
  t.absent(sameValue({}, null))
  t.absent(sameValue(null, []))
  t.absent(sameValue('x', { 0: 'x' }))
  t.absent(sameValue(undefined, {}))
})

test('wo-backfill: sameValue ignores object key order, at any depth', (t) => {
  t.ok(sameValue({}, {}))
  t.ok(sameValue({ a: 1, b: 2 }, { b: 2, a: 1 }))
  t.ok(sameValue(
    { vendor: 'wm', rma: { id: 'r-1', open: true }, moves: [{ role: 'diagnosis', ts: 5 }] },
    { moves: [{ ts: 5, role: 'diagnosis' }], rma: { open: true, id: 'r-1' }, vendor: 'wm' }
  ))
})

test('wo-backfill: sameValue tells objects apart by keys and values', (t) => {
  t.absent(sameValue({ a: 1 }, { a: 2 }), 'changed value')
  t.absent(sameValue({ a: 1 }, { a: 1, b: 2 }), 'added key')
  t.absent(sameValue({ a: 1, b: 2 }, { a: 1 }), 'removed key')
  t.absent(sameValue({ a: 1 }, { b: 1 }), 'same count, different key')
  t.absent(sameValue({ a: undefined }, { b: undefined }), 'a key present only on one side')
  t.absent(sameValue({ a: null }, {}), 'null is not a missing key')
  t.absent(sameValue({ rma: { open: true } }, { rma: { open: false } }), 'nested change')
})

test('wo-backfill: sameValue compares arrays in order', (t) => {
  t.ok(sameValue([], []))
  t.ok(sameValue([1, 'a', null], [1, 'a', null]))
  t.ok(sameValue([[1, 2], { a: 1 }], [[1, 2], { a: 1 }]))
  t.absent(sameValue([1, 2], [2, 1]), 'order matters in a list')
  t.absent(sameValue([1], [1, 1]), 'length matters')
  t.absent(sameValue([{ a: 1 }], [{ a: 2 }]))
})

test('wo-backfill: sameValue never matches an array against an object', (t) => {
  t.absent(sameValue([], {}))
  t.absent(sameValue({}, []))
  t.absent(sameValue(['x'], { 0: 'x' }))
  t.absent(sameValue({ 0: 'x', length: 1 }, ['x']))
})

test('wo-backfill: isConfirmedIssuesOnlyUpdate needs the field and nothing else changed', (t) => {
  const current = { info: { issue: 'x', status: CLOSED } }
  t.ok(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [] } }, current))
  t.ok(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [], issue: 'x' } }, current))
  t.absent(isConfirmedIssuesOnlyUpdate({ info: { issue: 'x' } }, current))
  t.absent(isConfirmedIssuesOnlyUpdate({ info: { confirmedIssues: [], assignedTo: 'u' } }, current))
  for (const extra of [{ tags: ['t'] }, { code: 'IVI-5-0002' }, { opts: {} }, { forceOverwrite: true }]) {
    t.absent(isConfirmedIssuesOnlyUpdate({ ...extra, info: { confirmedIssues: [] } }, current), JSON.stringify(extra))
  }
})
