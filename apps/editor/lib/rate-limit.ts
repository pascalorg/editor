import { isIPv4, isIPv6 } from 'node:net'

/**
 * Request throttling helpers shared by the login route and the scene API.
 *
 * Route handlers never see the socket address, and Next.js keeps a client-sent
 * `X-Forwarded-For` as is (it writes the socket address only when the header is
 * absent). So the header identifies a client only when the operator says how many
 * proxies in front of Pascal append to it: `PASCAL_TRUSTED_PROXY_HOPS`.
 */

const MAX_TRUSTED_PROXY_HOPS = 16

/** `PASCAL_TRUSTED_PROXY_HOPS` as a whole number of hops; 0 when unset or invalid. */
export function trustedProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PASCAL_TRUSTED_PROXY_HOPS?.trim()
  if (!raw || !/^\d+$/.test(raw)) return 0
  const hops = Number.parseInt(raw, 10)
  return hops <= MAX_TRUSTED_PROXY_HOPS ? hops : 0
}

/**
 * The client address the trusted proxies recorded, or null when no proxy is
 * trusted or the chain is shorter than the configured hops. Each trusted proxy
 * appends the address it received the request from, so the client is the entry
 * `hops` places from the right; anything further left was written by the client.
 */
export function trustedClientAddress(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const hops = trustedProxyHops(env)
  if (hops === 0) return null
  const chain = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((entry) => entry.trim())
  if (chain.length < hops) return null
  return clientKey(stripPort(chain[chain.length - hops] ?? ''))
}

/** Some proxies append `a.b.c.d:port` or `[v6]:port`; the port changes per connection. */
function stripPort(entry: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(entry)
  if (bracketed?.[1]) return bracketed[1]
  const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(entry)
  return ipv4WithPort?.[1] ?? entry
}

/**
 * IPv4 addresses as is; IPv6 addresses by their /64 prefix, since one host
 * usually holds a whole /64 and could otherwise rotate into a fresh budget per
 * request. Anything that is not an IP address is not trusted.
 */
function clientKey(entry: string): string | null {
  // A zone (`fe80::1%eth0`) names the receiving interface, not a different client.
  const address = entry.split('%')[0] ?? ''
  if (isIPv4(address)) return address
  if (!isIPv6(address)) return null
  const hextets = expandIPv6(address)
  if (!hextets) return null
  const mapped = hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff
  if (mapped) {
    const [high = 0, low = 0] = hextets.slice(6)
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
  }
  return `${hextets
    .slice(0, 4)
    .map((part) => part.toString(16))
    .join(':')}::/64`
}

function expandIPv6(address: string): number[] | null {
  let text = address.toLowerCase()
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1]
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.split('.').map(Number)
    text = `${text.slice(0, -dotted.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const parse = (part: string) => (part ? part.split(':').map((h) => Number.parseInt(h, 16)) : [])
  const left = parse(head)
  const right = tail === undefined ? [] : parse(tail)
  const missing = 8 - left.length - right.length
  if (missing < 0 || (tail === undefined && missing !== 0)) return null
  const hextets = [...left, ...Array(missing).fill(0), ...right]
  return hextets.every((part) => Number.isInteger(part) && part >= 0 && part <= 0xffff)
    ? hextets
    : null
}

type Window = { resetAt: number; count: number }

/**
 * Fixed windows per key, holding at most `maxKeys` keys: expired
 * windows are dropped first, then the oldest, so a flood of distinct keys cannot
 * grow memory without bound.
 */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, Window>()

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Counts one request for `key`; returns seconds until retry when over `limit`, else 0. */
  hit(key: string, limit: number, now = Date.now()): number {
    const current = this.windows.get(key)
    if (!current || current.resetAt <= now) {
      this.windows.delete(key)
      this.makeRoom(now)
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs })
      return 0
    }
    current.count++
    return current.count <= limit ? 0 : retrySeconds(current.resetAt, now)
  }

  private makeRoom(now: number): void {
    if (this.windows.size < this.maxKeys) return
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key)
    }
    for (const key of this.windows.keys()) {
      if (this.windows.size < this.maxKeys) break
      this.windows.delete(key)
    }
  }
}

export function retrySeconds(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000))
}
