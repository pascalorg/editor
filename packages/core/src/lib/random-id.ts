// crypto.randomUUID() exists only in a secure context (HTTPS or localhost); a self-hosted editor
// reached over plain HTTP has none. crypto.getRandomValues is the same CSPRNG and every context
// has it: browsers, Node, workers, and sandboxes with no Node globals (a workflow run has no
// `Buffer`, which nanoid's Node build reaches for).
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
// The largest multiple of 36 that fits in a byte: bytes at or above it are drawn again, so every
// character is equally likely.
const UNBIASED_LIMIT = 256 - (256 % ALPHABET.length)

/** A random `[0-9a-z]` id: 16 characters carry ~83 bits. A secret needs a larger `size`. */
export function randomId(size = 16): string {
  let id = ''
  const bytes = new Uint8Array(Math.ceil(size * 1.2) + 8)
  while (id.length < size) {
    crypto.getRandomValues(bytes)
    for (const byte of bytes) {
      if (byte >= UNBIASED_LIMIT) continue
      id += ALPHABET[byte % ALPHABET.length]
      if (id.length === size) break
    }
  }
  return id
}
