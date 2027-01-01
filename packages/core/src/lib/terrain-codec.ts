/**
 * The wire format for a `TerrainField`.
 *
 * The scene graph is persisted as JSON (`projects_models.scene_graph`, a jsonb
 * column), so an `Int16Array` cannot be stored directly — `JSON.stringify` turns
 * a typed array into an object with numeric string keys, which round-trips
 * lossily and costs ~7 bytes per sample. This module is the one place the field
 * crosses that boundary.
 *
 * Base64 of little-endian `Int16` was chosen over the alternatives:
 *
 * - **A plain number array** costs 4-6× the bytes and, worse, re-parses into a
 *   `number[]` that every consumer would then have to copy into an `Int16Array`.
 * - **`Array.from(heights)`** has the same problem and silently drops the
 *   quantization invariant: nothing stops a hand-edited scene from putting
 *   `2.5` in the array, and then `isFlatOver`'s integer equality is meaningless.
 * - **Compression** (RLE, deflate) is deliberately *not* here. Imported DEMs are
 *   noisy and compress worst, so a compressed format would fail only on the
 *   messiest scenes — the ones most likely to be real. Chunking (`diffToPatches`)
 *   is the size mitigation, not compression.
 *
 * Byte order is written explicitly via `DataView` rather than relying on
 * `Int16Array`'s platform order. Every realistic platform is little-endian, but
 * the wire format must not depend on that being true of the machine that saved
 * the scene.
 */

import { MAX_TERRAIN_SIDE, type TerrainData } from '../schema/terrain'
import type { HeightPatch, TerrainField } from './terrain-field'

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_ENCODE_CODES = Uint8Array.from(BASE64_ALPHABET, (ch) => ch.charCodeAt(0))
const BASE64_LOOKUP = new Int8Array(128).fill(-1)
for (let i = 0; i < BASE64_ALPHABET.length; i++) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i
}

function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''
  const outLen = Math.ceil(len / 3) * 4
  const codes = new Uint8Array(outLen)
  let out = 0
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1] ?? 0
    const b2 = bytes[i + 2] ?? 0
    const remaining = len - i
    codes[out++] = BASE64_ENCODE_CODES[b0 >> 2]!
    codes[out++] = BASE64_ENCODE_CODES[((b0 & 0x03) << 4) | (b1 >> 4)]!
    codes[out++] = remaining > 1 ? BASE64_ENCODE_CODES[((b1 & 0x0f) << 2) | (b2 >> 6)]! : 61
    codes[out++] = remaining > 2 ? BASE64_ENCODE_CODES[b2 & 0x3f]! : 61
  }
  const CHUNK = 8192
  if (outLen <= CHUNK) {
    return String.fromCharCode(...codes)
  }
  let result = ''
  for (let i = 0; i < outLen; i += CHUNK) {
    result += String.fromCharCode(...codes.subarray(i, i + CHUNK))
  }
  return result
}

/** Strict single-pass RFC 4648 canonical base64 decoder (zero trailing bits, exact padding). */
function decodeBase64(text: string): Uint8Array | null {
  const len = text.length
  if (len === 0) return new Uint8Array(0)
  if ((len & 3) !== 0) return null

  let pad = 0
  if (text.charCodeAt(len - 1) === 61 /* = */) {
    pad = text.charCodeAt(len - 2) === 61 /* = */ ? 2 : 1
  } else if (text.charCodeAt(len - 2) === 61 /* = */) {
    return null
  }

  const dataLen = len - pad
  const byteLength = (len >> 2) * 3 - pad
  const bytes = new Uint8Array(byteLength)
  const fullQuadsEnd = pad > 0 ? len - 4 : len

  let out = 0
  for (let i = 0; i < fullQuadsEnd; i += 4) {
    const a = text.charCodeAt(i)
    const b = text.charCodeAt(i + 1)
    const c = text.charCodeAt(i + 2)
    const d = text.charCodeAt(i + 3)
    const c0 = a < 128 ? BASE64_LOOKUP[a]! : -1
    const c1 = b < 128 ? BASE64_LOOKUP[b]! : -1
    const c2 = c < 128 ? BASE64_LOOKUP[c]! : -1
    const c3 = d < 128 ? BASE64_LOOKUP[d]! : -1
    if ((c0 | c1 | c2 | c3) < 0) return null
    bytes[out++] = (c0 << 2) | (c1 >> 4)
    bytes[out++] = ((c1 & 0x0f) << 4) | (c2 >> 2)
    bytes[out++] = ((c2 & 0x03) << 6) | c3
  }

  if (pad > 0) {
    const base = fullQuadsEnd
    const a = text.charCodeAt(base)
    const b = text.charCodeAt(base + 1)
    const c0 = a < 128 ? BASE64_LOOKUP[a]! : -1
    const c1 = b < 128 ? BASE64_LOOKUP[b]! : -1
    if ((c0 | c1) < 0) return null
    if (pad === 2) {
      if ((c1 & 0x0f) !== 0) return null
      bytes[out++] = (c0 << 2) | (c1 >> 4)
    } else {
      const c = text.charCodeAt(base + 2)
      const c2 = c < 128 ? BASE64_LOOKUP[c]! : -1
      if (c2 < 0 || (c2 & 0x03) !== 0) return null
      bytes[out++] = (c0 << 2) | (c1 >> 4)
      bytes[out++] = ((c1 & 0x0f) << 4) | (c2 >> 2)
    }
    if (base + 4 - pad !== dataLen) return null
  }

  return bytes
}

function encodeInt16Samples(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i] ?? 0, true)
  }
  return encodeBase64(bytes)
}

function decodeInt16Samples(text: string, sampleCount: number): Int16Array | null {
  const expectedByteLength = sampleCount * 2
  const expectedTextLength = expectedByteLength === 0 ? 0 : Math.ceil(expectedByteLength / 3) * 4
  if (text.length !== expectedTextLength) return null

  const bytes = decodeBase64(text)
  if (!bytes || bytes.byteLength !== expectedByteLength) return null

  const samples = new Int16Array(sampleCount)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true)
  }
  return samples
}

export type EncodedHeightPatch = Omit<HeightPatch, 'heights'> & { heights: string }

export function encodeHeightPatch(patch: HeightPatch): EncodedHeightPatch {
  return { ...patch, heights: encodeInt16Samples(patch.heights) }
}

export function decodeHeightPatch(value: unknown): HeightPatch | null {
  if (!value || typeof value !== 'object') return null
  const patch = value as Partial<EncodedHeightPatch>
  if (
    !Number.isInteger(patch.col0) ||
    !Number.isInteger(patch.row0) ||
    !Number.isInteger(patch.cols) ||
    !Number.isInteger(patch.rows)
  ) {
    return null
  }
  const col0 = patch.col0 as number
  const row0 = patch.row0 as number
  const cols = patch.cols as number
  const rows = patch.rows as number
  if (
    col0 < 0 ||
    row0 < 0 ||
    cols < 1 ||
    rows < 1 ||
    col0 + cols > MAX_TERRAIN_SIDE ||
    row0 + rows > MAX_TERRAIN_SIDE ||
    typeof patch.heights !== 'string'
  ) {
    return null
  }
  const heights = decodeInt16Samples(patch.heights, cols * rows)
  return heights ? { col0, row0, cols, rows, heights } : null
}

export function encodeTerrainField(field: TerrainField): TerrainData {
  if (field.readHeightAt) throw new Error('Virtual terrain cannot be persisted as a legacy field')
  return {
    type: 'heightfield',
    origin: [field.origin[0], field.origin[1]],
    spacing: field.spacing,
    cols: field.cols,
    rows: field.rows,
    step: field.step,
    heights: encodeInt16Samples(field.heights),
  }
}

/**
 * Rebuild a field from persisted data, or `null` if the data is unusable.
 *
 * Returns `null` rather than throwing, and rather than repairing: a scene whose
 * terrain fails to decode must still load (with flat ground) instead of taking
 * the whole project down, and silently substituting a *different* terrain would
 * be worse than showing none. The caller treats `null` as "this site has no
 * terrain".
 *
 * Metadata and payload length are strict. Repairing a truncated payload or
 * inventing missing metadata would silently substitute a different surface.
 */
export function decodeTerrainField(data: unknown): TerrainField | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Partial<TerrainData>
  if (d.type !== 'heightfield') return null
  if (!Number.isInteger(d.cols) || !Number.isInteger(d.rows)) return null
  const cols = d.cols as number
  const rows = d.rows as number
  if (cols < 1 || rows < 1) return null
  if (cols > MAX_TERRAIN_SIDE || rows > MAX_TERRAIN_SIDE) return null
  if (typeof d.heights !== 'string') return null
  if (!Number.isFinite(d.spacing) || (d.spacing as number) <= 0) return null
  if (!Number.isFinite(d.step) || (d.step as number) <= 0) return null
  if (
    !Array.isArray(d.origin) ||
    d.origin.length !== 2 ||
    !Number.isFinite(d.origin[0]) ||
    !Number.isFinite(d.origin[1])
  ) {
    return null
  }

  const heights = decodeInt16Samples(d.heights, cols * rows)
  if (!heights) return null

  return {
    origin: [d.origin[0] as number, d.origin[1] as number],
    spacing: d.spacing as number,
    cols,
    rows,
    step: d.step as number,
    heights,
  }
}

/**
 * True when every sample is at the datum — the test for "this field is not worth
 * persisting".
 *
 * Called before writing to the node so an untouched site keeps `terrain:
 * undefined` instead of carrying ~11 KB of base64 zeroes in every saved scene.
 */
export function isDatumField(field: TerrainField): boolean {
  if (field.readHeightAt) return false
  for (let i = 0; i < field.heights.length; i++) {
    if (field.heights[i] !== 0) return false
  }
  return true
}
