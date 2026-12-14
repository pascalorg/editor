import { canonical } from '../geometry/hash'
import type { JsonValue } from '../geometry/types'
import { sha256 } from '../runtime/ids'

/** RFC 8785 uses ECMAScript number serialization and UTF-16 property ordering. */
export function definitionHash(payload: JsonValue): `sha256:${string}` {
  const text = canonical(payload)
  // JCS rejects lone surrogates instead of hashing their JSON escape sequences.
  const check = (value: JsonValue): void => {
    if (
      typeof value === 'string' &&
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
    )
      throw new Error('Definition hash requires valid Unicode')
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) check(key)
      for (const entry of Object.values(value)) check(entry)
    }
  }
  check(payload)
  return `sha256:${Array.from(sha256(text), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
