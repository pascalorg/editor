import { afterEach, describe, expect, test } from 'bun:test'
import { sha256Hex } from './sha256'

// FIPS 180-2 test vector: SHA-256("abc")
const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

describe('sha256Hex', () => {
  // `subtle` is an accessor on Crypto.prototype: dropping the own stub restores it.
  afterEach(() => {
    Reflect.deleteProperty(globalThis.crypto, 'subtle')
  })

  test('hashes bytes and buffers with WebCrypto', async () => {
    const abc = new TextEncoder().encode('abc')
    expect(await sha256Hex(abc)).toBe(ABC)
    expect(await sha256Hex(abc.buffer)).toBe(ABC)
  })

  // A plain-HTTP origin is not a secure context, so it has no crypto.subtle.
  test('gives the same digest without crypto.subtle', async () => {
    Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(ABC)
  })
})
