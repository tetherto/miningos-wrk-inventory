'use strict'

const blockMap = require('hyperblobs/lib/block-map')
const {
  WORK_ORDER_FILE_ARCHIVE_MIMES,
  WORK_ORDER_FILE_ARCHIVE_SIGNATURES
} = require('./constants')

function sniffArchiveMime (head) {
  const match = WORK_ORDER_FILE_ARCHIVE_SIGNATURES.find(({ bytes }) =>
    head.length >= bytes.length && bytes.every((b, i) => head[i] === b)
  )
  return match ? match.mime : null
}

// Returns the MIME to store for an allowed upload. Archive MIMEs are checked
// against the file's first bytes and normalised to the detected archive type,
// so a renamed executable is rejected whatever the browser declared.
function resolveFileMime (mime, head) {
  if (!(mime in WORK_ORDER_FILE_ARCHIVE_MIMES)) return mime
  const expected = WORK_ORDER_FILE_ARCHIVE_MIMES[mime]
  const detected = sniffArchiveMime(head)
  if (!detected || (expected && detected !== expected)) {
    throw new Error('ERR_FILE_SIGNATURE_MISMATCH')
  }
  return detected
}

// Hyperblobs.put splits a buffer into blocks of exactly blockSize, so the
// length of every block in a blob follows from its byteLength.
function blobBlocks (ref, blockSize) {
  const blocks = []
  let left = ref.byteLength
  for (let i = 0; i < ref.blockLength; i++) {
    const byteLength = Math.min(blockSize, left)
    blocks.push({ index: ref.blockOffset + i, byteLength })
    left -= byteLength
  }
  return blocks
}

// Joins blobs written by separate puts into one blob without copying them:
// a block map lists their blocks in order, and Hyperblobs reads, ranges and
// clears a block-map blob like any other. Chunks are put one by one so no
// upload holds the Hyperblobs write lock between RPCs.
async function joinBlobs (blobs, refs) {
  if (refs.length === 1) return refs[0]
  const blocks = refs.flatMap((ref) => blobBlocks(ref, blobs.blockSize))
  const encoded = blockMap.encode({ blocks })
  // A map must fit in one block, or put would split it mid-entry. A 64 KiB
  // block holds about 6,500 entries, roughly 400 MiB of file.
  if (encoded.length !== 1 || encoded[0].length > blobs.blockSize) {
    throw new Error('ERR_FILE_TOO_LARGE')
  }
  const id = await blobs.put(encoded[0])
  return { ...id, blockMap: true }
}

module.exports = {
  sniffArchiveMime,
  resolveFileMime,
  joinBlobs
}
