import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

/**
 * Hex SHA-256 of `bytes`. A plain-HTTP origin has no `crypto.subtle` (it needs a secure context),
 * so the digest falls back to @noble/hashes there; both give the same hex.
 */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return bytesToHex(sha256(view))
  return bytesToHex(new Uint8Array(await subtle.digest('SHA-256', view as BufferSource)))
}
