import { customAlphabet } from 'nanoid'

// crypto.randomUUID() exists only in a secure context (HTTPS or localhost); a self-hosted editor
// reached over plain HTTP has none. nanoid draws from crypto.getRandomValues, which every context
// has: the same CSPRNG, so the ids are no weaker.
const lowercaseAlphanumeric = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz')

/** A random `[0-9a-z]` id: 16 characters carry ~83 bits. A secret needs a larger `size`. */
export function randomId(size = 16): string {
  return lowercaseAlphanumeric(size)
}
