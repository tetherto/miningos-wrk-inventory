'use strict'

const {
  WORK_ORDER_CONFIRMED_ISSUES,
  WORK_ORDER_CONFIRMED_ISSUE_NEEDS_REMARKS,
  WORK_ORDER_REMARKS_COMMENT_KIND,
  WORK_ORDER_LOCK_FIELDS,
  ERRORS
} = require('./constants')

const CONFIRMED_ISSUE_KEYS = new Set(
  WORK_ORDER_CONFIRMED_ISSUES.flatMap(parent => parent.subs.map(sub => sub.key))
)

// Deep equality that ignores object key order, since a form may rebuild a
// resent object (warranty, a partsMoves entry) with its keys reordered.
function sameValue (a, b) {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]))
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length &&
    keys.every(k => Object.hasOwn(b, k) && sameValue(a[k], b[k]))
}

// Shape check run on every write that carries the field. Parent keys are
// headers, not selectable, so they are rejected like unknown keys.
function validateConfirmedIssues (value) {
  if (value === undefined) return
  if (!Array.isArray(value)) throw new Error(ERRORS.WO_CONFIRMED_ISSUES_INVALID)
  const seen = new Set()
  for (const key of value) {
    if (!CONFIRMED_ISSUE_KEYS.has(key) || seen.has(key)) {
      throw new Error(ERRORS.WO_CONFIRMED_ISSUES_INVALID)
    }
    seen.add(key)
  }
}

// Preconditions for closing a repair WO, run on the WO as it will be after
// the write. comments are the WO's stored comments.
function assertRepairCloseAllowed (info, comments) {
  if (typeof info.issue !== 'string' || !info.issue.trim()) {
    throw new Error(ERRORS.WO_CLOSE_ISSUE_REQUIRED)
  }
  if (!Array.isArray(info.confirmedIssues) || info.confirmedIssues.length === 0) {
    throw new Error(ERRORS.WO_CLOSE_CONFIRMED_ISSUES_REQUIRED)
  }
  if (
    info.confirmedIssues.includes(WORK_ORDER_CONFIRMED_ISSUE_NEEDS_REMARKS) &&
    !(comments || []).some(c => c?.kind === WORK_ORDER_REMARKS_COMMENT_KIND)
  ) {
    throw new Error(ERRORS.WO_CLOSE_REMARKS_REQUIRED)
  }
}

// True when an update sets confirmedIssues and leaves everything else as it
// is. Other info fields may be resent, as a form save does, but only with
// their stored values. Lock fields are skipped: the worker drops them.
function isConfirmedIssuesOnlyUpdate (data, current) {
  if (data.opts || data.tags || data.code || data.comment || data.forceOverwrite) return false
  const info = data.info || {}
  if (info.confirmedIssues === undefined) return false
  return Object.keys(info).every(k =>
    k === 'confirmedIssues' || WORK_ORDER_LOCK_FIELDS.includes(k) || sameValue(info[k], current.info?.[k])
  )
}

module.exports = {
  CONFIRMED_ISSUE_KEYS,
  validateConfirmedIssues,
  assertRepairCloseAllowed,
  isConfirmedIssuesOnlyUpdate,
  sameValue
}
