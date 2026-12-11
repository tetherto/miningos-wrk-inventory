'use strict'

const async = require('async')
const Hyperblobs = require('hyperblobs')
const { v4: uuidv4 } = require('uuid')
const WrkInventoryRack = require('./worker-base')
const { validateWarranty } = require('./warranty-schemas')
const { resolveFileMime, joinBlobs } = require('./workorder-files')
const {
  validateConfirmedIssues,
  assertRepairCloseAllowed,
  isConfirmedIssuesOnlyUpdate
} = require('./confirmed-issues')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TYPES,
  WORK_ORDER_REPAIR_TYPES,
  WORK_ORDER_HBM_DEVICE_TYPES,
  WORK_ORDER_STATUSES,
  WORK_ORDER_TERMINAL_STATUSES,
  WORK_ORDER_VALID_TRANSITIONS,
  WORK_ORDER_DEFAULT_PREFIX,
  WORK_ORDER_COMMENT_KINDS,
  WORK_ORDER_FILE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_SINGLE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_CHUNK_MAX_BYTES,
  WORK_ORDER_FILE_UPLOAD_TTL_MS_DEFAULT,
  WORK_ORDER_FILE_UPLOAD_SWEEP_ITV_MS_DEFAULT,
  WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT,
  FILE_RPC_METHODS,
  FILE_TYPES,
  WORK_ORDER_COUNTERS_DB,
  WORK_ORDER_BLOBS_CORE,
  WORK_ORDER_UPLOADS_DB,
  WORK_ORDER_COUNTER_KEY_PREFIX,
  WORK_ORDER_COUNTER_CAS_MAX_ATTEMPTS,
  WORK_ORDER_VALID_DEVICE_TYPES,
  WORK_ORDER_LOCK_FIELDS,
  ERRORS
} = require('./constants')

const WO_TYPES = new Set(Object.values(WORK_ORDER_TYPES))
const WO_STATUSES = new Set(Object.values(WORK_ORDER_STATUSES))
const WO_VALID_DEVICE_TYPES_SET = new Set(WORK_ORDER_VALID_DEVICE_TYPES)
const WO_LOCK_FIELDS = new Set(WORK_ORDER_LOCK_FIELDS)
const WO_REPAIR_TYPES = new Set(WORK_ORDER_REPAIR_TYPES)
const WO_HBM_DEVICE_TYPES = new Set(WORK_ORDER_HBM_DEVICE_TYPES)
const counterKey = (type) => `${WORK_ORDER_COUNTER_KEY_PREFIX}${type}`

class WrkWorkOrderRack extends WrkInventoryRack {
  _start (cb) {
    async.series([
      (next) => { super._start(next) },
      async () => {
        this.workOrderPrefix =
          this.conf?.thing?.workOrderPrefix || WORK_ORDER_DEFAULT_PREFIX
        this.workOrderCounters = this.db.sub(WORK_ORDER_COUNTERS_DB)
        this.workOrderUploads = this.db.sub(WORK_ORDER_UPLOADS_DB)
        this._workOrderCounterCache = new Map()
        this._workOrderUploadsBusy = new Set()

        const blobCore = this.store_s1.getCore({ name: WORK_ORDER_BLOBS_CORE })

        await Promise.all([
          this.workOrderCounters.ready(),
          this.workOrderUploads.ready(),
          blobCore.ready()
        ])
        this.workOrderBlobs = new Hyperblobs(blobCore)

        this.workOrderFileMaxBytes =
          this.conf?.thing?.workOrderFileMaxBytes || WORK_ORDER_FILE_MAX_BYTES_DEFAULT
        // workOrderFileMaxBytes was the single-call cap before chunk mode, so a
        // rack that sets only it keeps storing and loading whole files that big.
        this.workOrderFileSingleMaxBytes = Math.min(
          this.workOrderFileMaxBytes,
          this.conf?.thing?.workOrderFileSingleMaxBytes ||
            this.conf?.thing?.workOrderFileMaxBytes ||
            WORK_ORDER_FILE_SINGLE_MAX_BYTES_DEFAULT
        )
        this.workOrderFileUploadTtlMs =
          this.conf?.thing?.workOrderFileUploadTtlMs || WORK_ORDER_FILE_UPLOAD_TTL_MS_DEFAULT
        this.workOrderFileMimeAllowlist = new Set(
          this.conf?.thing?.workOrderFileMimeAllowlist || WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT
        )
        // Off until the UI can send confirmedIssues; with it on, repair WOs
        // cannot close without them.
        this.workOrderCloseChecks = this.conf?.thing?.workOrderCloseChecks === true

        const rpcServer = this.net_r0.rpcServer
        for (const method of FILE_RPC_METHODS) {
          rpcServer.respond(method, async (req) => {
            return await this.net_r0.handleReply(method, req)
          })
        }

        if (!this.ctx.slave) {
          this.interval_0.add(
            'sweepWorkOrderUploads',
            this._sweepWorkOrderUploads.bind(this),
            this.conf?.thing?.workOrderFileUploadSweepItvMs || WORK_ORDER_FILE_UPLOAD_SWEEP_ITV_MS_DEFAULT
          )
        }
      }
    ], cb)
  }

  getThingType () {
    return super.getThingType() + `-${WORK_ORDER_THING_TYPE}`
  }

  getThingTags () {
    return [...super.getThingTags(), WORK_ORDER_THING_TYPE]
  }

  selectThingInfo (thg) {
    return { info: thg.info }
  }

  async _nextWorkOrderNumber (type) {
    if (!this._workOrderCounterCache) this._workOrderCounterCache = new Map()
    const key = counterKey(type)
    let current = this._workOrderCounterCache.get(type)
    if (current === undefined) {
      const node = await this.workOrderCounters.get(key)
      current = node ? parseInt(node.value.toString(), 10) : 0
    }
    for (let attempt = 0; attempt < WORK_ORDER_COUNTER_CAS_MAX_ATTEMPTS; attempt++) {
      const next = current + 1
      let won = true
      await this.workOrderCounters.put(
        key,
        Buffer.from(String(next)),
        {
          cas: (prev) => {
            const prevVal = prev?.value ? parseInt(prev.value.toString(), 10) : 0
            if (prevVal !== current) {
              current = prevVal
              won = false
              return false
            }
            return true
          }
        }
      )
      if (won) {
        this._workOrderCounterCache.set(type, next)
        return next
      }
    }
    throw new Error('ERR_WO_COUNTER_CAS_EXHAUSTED')
  }

  _validateRegisterThing (data) {
    if (!data.info) throw new Error('ERR_THING_VALIDATE_INFO_INVALID')
    if (!WO_TYPES.has(data.info.type)) throw new Error('ERR_WO_TYPE_INVALID')
    if (!data.info.deviceType || !WO_VALID_DEVICE_TYPES_SET.has(data.info.deviceType)) {
      throw new Error('ERR_WO_DEVICE_TYPE_INVALID')
    }
    if (data.info.type === WORK_ORDER_TYPES.HBM && !WO_HBM_DEVICE_TYPES.has(data.info.deviceType)) {
      throw new Error('ERR_WO_DEVICE_TYPE_INVALID')
    }
    if (!data.info.deviceModel || typeof data.info.deviceModel !== 'string') {
      throw new Error('ERR_WO_DEVICE_MODEL_INVALID')
    }
    if (!data.info.deviceIdentifier || typeof data.info.deviceIdentifier !== 'string') {
      throw new Error('ERR_WO_DEVICE_IDENTIFIER_INVALID')
    }
    if (WO_REPAIR_TYPES.has(data.info.type)) {
      if (!data.info.issue || typeof data.info.issue !== 'string') {
        throw new Error('ERR_WO_ISSUE_INVALID')
      }
    }
    validateConfirmedIssues(data.info.confirmedIssues)
    const autoClose = data.info.type === WORK_ORDER_TYPES.REGISTER || data.info.type === WORK_ORDER_TYPES.MOVE
    data.info.status = data.info.status || (autoClose ? WORK_ORDER_STATUSES.CLOSED : WORK_ORDER_STATUSES.OPEN)
    const closed = data.info.status === WORK_ORDER_STATUSES.CLOSED
    if (closed && this.workOrderCloseChecks && WO_REPAIR_TYPES.has(data.info.type)) {
      assertRepairCloseAllowed(data.info, [])
    }
    // The worker owns closedAt; a caller-sent value is ignored.
    data.info.closedAt = closed ? Date.now() : null
    data.info.assignedTo = data.info.assignedTo ?? null
    data.info.finalResult = data.info.finalResult ?? null
    data.info.warranty = data.info.warranty ?? null
    // A WO is only locked through a lock-only update, never at creation.
    data.info.locked = false
    data.info.lockedBy = null
    data.info.lockedAt = null
    if (!Array.isArray(data.info.partsMoves)) data.info.partsMoves = []
    validateWarranty(data.info.warranty)
  }

  _assertWorkOrderUnlocked (wo) {
    if (wo?.info?.locked === true) throw new Error(ERRORS.WO_LOCKED)
  }

  // A lock-only update sets info.locked and nothing else. It is the only
  // write a locked WO accepts (as an unlock), and it may lock or unlock a
  // WO of any type in any status. lockedBy / lockedAt are tolerated here
  // because the worker overwrites them.
  _isLockOnlyUpdate (data) {
    if (data.opts || data.tags || data.code || data.comment || data.forceOverwrite) return false
    const keys = Object.keys(data.info || {})
    return keys.includes('locked') && keys.every((k) => WO_LOCK_FIELDS.has(k))
  }

  // The worker owns lockedBy / lockedAt; caller-sent values are dropped.
  _stampLockFields (data) {
    delete data.info.lockedBy
    delete data.info.lockedAt
    if (typeof data.info.locked !== 'boolean') throw new Error(ERRORS.WO_LOCK_INVALID)
    data.info.lockedBy = data.info.locked ? (data.user || null) : null
    data.info.lockedAt = data.info.locked ? Date.now() : null
  }

  // Any other update leaves the lock as it is, so a resent lock field (a form
  // save that sends the whole info back) is dropped rather than applied.
  _dropLockFields (data) {
    if (!data.info) return
    for (const field of WO_LOCK_FIELDS) delete data.info[field]
  }

  _validateUpdateThing (data) {
    const current = this.mem.things[data.id]
    if (!current) throw new Error('ERR_THING_NOTFOUND')

    const lockOnly = this._isLockOnlyUpdate(data)
    if (!(lockOnly && data.info.locked === false)) this._assertWorkOrderUnlocked(current)
    if (lockOnly) {
      this._stampLockFields(data)
      return
    }

    // The worker owns closedAt; a caller-sent value is ignored.
    if (data.info) delete data.info.closedAt
    validateConfirmedIssues(data.info?.confirmedIssues)

    const currentStatus = current.info?.status
    const nextStatus = data.info?.status
    const repair = WO_REPAIR_TYPES.has(current.info?.type)

    // Backfill: a closed repair WO takes confirmedIssues without a reopen, so
    // it keeps its closure date. It may not lose them all.
    if (repair && currentStatus === WORK_ORDER_STATUSES.CLOSED && isConfirmedIssuesOnlyUpdate(data, current)) {
      if (data.info.confirmedIssues.length === 0) throw new Error(ERRORS.WO_CLOSE_CONFIRMED_ISSUES_REQUIRED)
      this._dropLockFields(data)
      return
    }

    const editableTerminal = current.info?.type === WORK_ORDER_TYPES.REGISTER || current.info?.type === WORK_ORDER_TYPES.MOVE
    const reopening = nextStatus != null && Boolean(WORK_ORDER_VALID_TRANSITIONS[currentStatus]?.has(nextStatus))
    if (WORK_ORDER_TERMINAL_STATUSES.has(currentStatus) && !editableTerminal && !reopening) {
      throw new Error('ERR_WO_INVALID_STATUS_TRANSITION')
    }

    if (nextStatus && nextStatus !== currentStatus) {
      if (!WO_STATUSES.has(nextStatus)) {
        throw new Error('ERR_WO_INVALID_STATUS_TRANSITION')
      }
      const allowed = WORK_ORDER_VALID_TRANSITIONS[currentStatus]
      if (!allowed || !allowed.has(nextStatus)) {
        throw new Error('ERR_WO_INVALID_STATUS_TRANSITION')
      }
    }

    if (data.info?.warranty !== undefined) {
      validateWarranty(data.info.warranty)
    }

    const closing = nextStatus === WORK_ORDER_STATUSES.CLOSED && currentStatus !== WORK_ORDER_STATUSES.CLOSED
    const leavingClosed = currentStatus === WORK_ORDER_STATUSES.CLOSED && nextStatus != null &&
      nextStatus !== WORK_ORDER_STATUSES.CLOSED
    if (closing && repair && this.workOrderCloseChecks) {
      const nextInfo = data.forceOverwrite ? data.info : { ...current.info, ...data.info }
      assertRepairCloseAllowed(nextInfo, current.comments)
    }
    if (data.info) {
      if (closing) data.info.closedAt = Date.now()
      else if (leavingClosed) data.info.closedAt = null
      // forceOverwrite replaces info whole, so carry the stored date over.
      else if (data.forceOverwrite) data.info.closedAt = current.info?.closedAt ?? null
    }

    this._dropLockFields(data)
  }

  async registerThing (req) {
    if (!req.code && req.info?.type) {
      const n = await this._nextWorkOrderNumber(req.info.type)
      req.code = `${this.workOrderPrefix}-${req.info.type}-${String(n).padStart(4, '0')}`
    }
    await super.registerThing(req)
    return this.mem.things[req.id] || null
  }

  async updateThing (req) {
    await super.updateThing(req)
    return this.mem.things[req.id] || null
  }

  // Covers comment create, edit and delete, which all pass through here.
  _checkWriteAccessToThing (req) {
    super._checkWriteAccessToThing(req)
    this._assertWorkOrderUnlocked(this.mem.things[req.thingId])
  }

  async saveThingComment (req) {
    if (req.kind === undefined) return super.saveThingComment(req)
    if (!WORK_ORDER_COMMENT_KINDS.has(req.kind)) throw new Error('ERR_WO_COMMENT_KIND_INVALID')

    this._checkWriteAccessToThing(req)

    const thg = await this._loadThing(req)

    if (!Array.isArray(thg.comments)) thg.comments = []

    thg.comments.push({
      id: this._generateThingId(),
      ts: Date.now(),
      comment: req.comment,
      user: req.user,
      kind: req.kind,
      ...(req.pos ? { pos: req.pos } : {})
    })

    await this._saveThing(thg)

    return 1
  }

  listThings (req) {
    const things = super.listThings(req)
    if (req.commentsKind === undefined) return things

    return things.map((thg) => ({
      ...thg,
      comments: (thg.comments || []).filter((c) => (c.kind ?? null) === req.commentsKind)
    }))
  }

  _assertFileType (req) {
    if (req.type !== FILE_TYPES.WORK_ORDER) throw new Error('ERR_FILE_TYPE_INVALID')
  }

  _requireWorkOrder (workOrderId) {
    const wo = workOrderId ? this.mem.things[workOrderId] : null
    if (!wo) throw new Error('ERR_WO_FILE_WORK_ORDER_NOT_FOUND')
    return wo
  }

  // Resolves a file from the owning WO's info.files. blobRefs are never
  // accepted as input — the caller names the WO + fileId and the rack
  // owns the blob descriptor, so a leaked blobRef can't read a file
  // outside its work order.
  _requireWorkOrderFile (req) {
    if (!req.fileId) throw new Error('ERR_WO_FILE_ID_REQUIRED')
    const wo = this._requireWorkOrder(req.workOrderId)
    const file = (wo.info?.files || []).find((f) => f.id === req.fileId)
    if (!file) throw new Error('ERR_WO_FILE_NOT_FOUND')
    return file
  }

  _assertFileMimeAllowed (mime) {
    if (!mime || !this.workOrderFileMimeAllowlist.has(mime)) {
      throw new Error('ERR_FILE_MIME_NOT_ALLOWED')
    }
  }

  _fileMeta (req, mime, size, blobRef) {
    return {
      id: uuidv4(),
      name: req.name || 'unnamed',
      mime,
      size,
      blobRef,
      ts: Date.now(),
      user: req.user || null
    }
  }

  // Single-call mode stores a file of up to workOrderFileSingleMaxBytes.
  // Chunk mode (chunkIndex set) stores up to workOrderFileMaxBytes: chunk 0
  // starts an upload and returns its uploadId, later chunks name it and must
  // arrive in order, and the chunk with lastChunk returns the file meta.
  async storeFile (req) {
    this._assertFileType(req)
    if (this.ctx.slave) throw new Error('ERR_SLAVE_BLOCK')
    const wo = this._requireWorkOrder(req.workOrderId)
    this._assertWorkOrderUnlocked(wo)
    if (WORK_ORDER_TERMINAL_STATUSES.has(wo.info?.status)) {
      throw new Error('ERR_WO_INVALID_STATUS_TRANSITION')
    }
    if (!req.contentBase64 || typeof req.contentBase64 !== 'string') {
      throw new Error('ERR_WO_FILE_CONTENT_REQUIRED')
    }
    if (req.chunkIndex !== undefined) return this._storeFileChunk(req)

    this._assertFileMimeAllowed(req.mime)
    if (req.contentBase64.length * 0.75 > this.workOrderFileSingleMaxBytes) {
      throw new Error('ERR_FILE_TOO_LARGE')
    }
    const buf = Buffer.from(req.contentBase64, 'base64')
    if (buf.length > this.workOrderFileSingleMaxBytes) {
      throw new Error('ERR_FILE_TOO_LARGE')
    }
    const mime = resolveFileMime(req.mime, buf)
    const blobRef = await this.workOrderBlobs.put(buf)
    return this._fileMeta(req, mime, buf.length, blobRef)
  }

  async _storeFileChunk (req) {
    const index = req.chunkIndex
    if (!Number.isInteger(index) || index < 0) throw new Error('ERR_FILE_CHUNK_INVALID')
    if (req.contentBase64.length * 0.75 > WORK_ORDER_FILE_CHUNK_MAX_BYTES) {
      throw new Error('ERR_FILE_CHUNK_TOO_LARGE')
    }

    let upload
    if (index === 0) {
      if (req.uploadId !== undefined) throw new Error('ERR_FILE_CHUNK_INVALID')
      this._assertFileMimeAllowed(req.mime)
      upload = {
        id: uuidv4(),
        workOrderId: req.workOrderId,
        name: req.name,
        user: req.user,
        mime: req.mime,
        nextChunk: 0,
        size: 0,
        chunks: []
      }
    } else if (!req.uploadId || typeof req.uploadId !== 'string') {
      throw new Error('ERR_FILE_UPLOAD_NOT_FOUND')
    }

    // Taken before the record is read, so a duplicate chunk sent while the
    // first is still being written cannot also pass the order check.
    const uploadId = upload ? upload.id : req.uploadId
    if (this._workOrderUploadsBusy.has(uploadId)) throw new Error('ERR_FILE_UPLOAD_BUSY')
    this._workOrderUploadsBusy.add(uploadId)

    try {
      if (!upload) {
        upload = await this._loadWorkOrderUpload(uploadId)
        if (!upload || upload.workOrderId !== req.workOrderId) {
          throw new Error('ERR_FILE_UPLOAD_NOT_FOUND')
        }
        if (upload.expiresAt <= Date.now()) {
          await this._discardWorkOrderUpload(upload)
          throw new Error('ERR_FILE_UPLOAD_NOT_FOUND')
        }
        // A resend of the last stored chunk, after a lost reply, gets the
        // same ack again without storing anything.
        if (this._isWorkOrderUploadResend(upload, req)) {
          return { uploadId: upload.id, chunkIndex: index, size: upload.size }
        }
        // Not fatal to the upload: a retried chunk can be resent in order.
        if (index !== upload.nextChunk) throw new Error('ERR_FILE_CHUNK_OUT_OF_ORDER')
      }

      try {
        return await this._appendWorkOrderUploadChunk(upload, req)
      } catch (e) {
        await this._discardWorkOrderUpload(upload)
        throw e
      }
    } finally {
      this._workOrderUploadsBusy.delete(uploadId)
    }
  }

  // Only the last stored chunk can be resent, and only with the same length;
  // anything else is out of order. The last chunk is never resent here: its
  // upload record is gone once the file is stored.
  _isWorkOrderUploadResend (upload, req) {
    const index = upload.nextChunk - 1
    if (req.chunkIndex !== index || req.lastChunk) return false
    return Buffer.byteLength(req.contentBase64, 'base64') === upload.chunks[index].byteLength
  }

  async _appendWorkOrderUploadChunk (upload, req) {
    const buf = Buffer.from(req.contentBase64, 'base64')
    if (!buf.length) throw new Error('ERR_WO_FILE_CONTENT_REQUIRED')
    if (buf.length > WORK_ORDER_FILE_CHUNK_MAX_BYTES) throw new Error('ERR_FILE_CHUNK_TOO_LARGE')
    if (upload.size + buf.length > this.workOrderFileMaxBytes) throw new Error('ERR_FILE_TOO_LARGE')
    if (upload.nextChunk === 0) upload.mime = resolveFileMime(upload.mime, buf)

    // The upload record is the sweep's only list of chunk blobs. A crash
    // between this put and the save below, or between joinBlobs and the del,
    // leaves blobs that nothing references and nothing clears.
    upload.chunks.push(await this.workOrderBlobs.put(buf))
    upload.size += buf.length
    upload.nextChunk++

    if (!req.lastChunk) {
      upload.expiresAt = Date.now() + this.workOrderFileUploadTtlMs
      await this._saveWorkOrderUpload(upload)
      return { uploadId: upload.id, chunkIndex: upload.nextChunk - 1, size: upload.size }
    }

    const blobRef = await joinBlobs(this.workOrderBlobs, upload.chunks)
    await this.workOrderUploads.del(upload.id)
    return this._fileMeta(upload, upload.mime, upload.size, blobRef)
  }

  async _loadWorkOrderUpload (uploadId) {
    const node = await this.workOrderUploads.get(uploadId)
    return node ? JSON.parse(node.value.toString()) : null
  }

  async _saveWorkOrderUpload (upload) {
    await this.workOrderUploads.put(upload.id, Buffer.from(JSON.stringify(upload)))
  }

  // Clears every chunk blob of an unfinished upload and forgets it. The
  // caller holds the upload's busy flag.
  async _discardWorkOrderUpload (upload) {
    for (const ref of upload.chunks) {
      try {
        await this.workOrderBlobs.clear(ref)
      } catch (e) {
        this.debugError('ERR_WO_FILE_CLEAR_FAILED', e)
      }
    }
    await this.workOrderUploads.del(upload.id)
  }

  // interval_0 drops the returned promise, so nothing here may reject: an
  // unhandled rejection would stop the worker.
  async _sweepWorkOrderUploads () {
    const now = Date.now()
    const expired = []
    try {
      for await (const { key, value } of this.workOrderUploads.createReadStream()) {
        let upload
        try {
          upload = JSON.parse(value.toString())
        } catch (e) {
          this.debugError(`ERR_WO_FILE_UPLOAD_SWEEP_FAILED ${key}`, e)
          continue
        }
        if (upload.expiresAt <= now) expired.push(upload)
      }
    } catch (e) {
      this.debugError('ERR_WO_FILE_UPLOAD_SWEEP_FAILED', e)
      return
    }
    for (const upload of expired) {
      if (this._workOrderUploadsBusy.has(upload.id)) continue
      this._workOrderUploadsBusy.add(upload.id)
      try {
        await this._discardWorkOrderUpload(upload)
      } catch (e) {
        this.debugError('ERR_WO_FILE_UPLOAD_SWEEP_FAILED', e)
      } finally {
        this._workOrderUploadsBusy.delete(upload.id)
      }
    }
  }

  // Without offset or length the whole file is returned, for files up to
  // workOrderFileSingleMaxBytes. Bigger files are read in ranges of up to
  // WORK_ORDER_FILE_CHUNK_MAX_BYTES.
  async loadFile (req) {
    this._assertFileType(req)
    const file = this._requireWorkOrderFile(req)

    if (req.offset === undefined && req.length === undefined) {
      if (file.size > this.workOrderFileSingleMaxBytes) throw new Error('ERR_FILE_RANGE_REQUIRED')
      const buf = await this.workOrderBlobs.get(file.blobRef)
      if (!buf) throw new Error('ERR_WO_FILE_NOT_FOUND')
      return { contentBase64: buf.toString('base64') }
    }

    // info.files is written by the caller, so a meta may lack a usable size.
    const offset = req.offset ?? 0
    const length = req.length ?? WORK_ORDER_FILE_CHUNK_MAX_BYTES
    if (
      !Number.isInteger(file.size) ||
      !Number.isInteger(offset) || offset < 0 || offset >= file.size ||
      !Number.isInteger(length) || length <= 0 || length > WORK_ORDER_FILE_CHUNK_MAX_BYTES
    ) {
      throw new Error('ERR_FILE_RANGE_INVALID')
    }
    const buf = await this.workOrderBlobs.get(file.blobRef, {
      start: offset,
      length: Math.min(length, file.size - offset)
    })
    if (!buf) throw new Error('ERR_WO_FILE_NOT_FOUND')
    return { contentBase64: buf.toString('base64'), offset, length: buf.length, size: file.size }
  }

  async removeFile (req) {
    this._assertFileType(req)
    if (this.ctx.slave) throw new Error('ERR_SLAVE_BLOCK')
    this._assertWorkOrderUnlocked(this._requireWorkOrder(req.workOrderId))
    const file = this._requireWorkOrderFile(req)
    let cleared = true
    try {
      await this.workOrderBlobs.clear(file.blobRef)
    } catch (e) {
      cleared = false
      this.debugError('ERR_WO_FILE_CLEAR_FAILED', e)
    }
    return { cleared }
  }
}

module.exports = WrkWorkOrderRack
