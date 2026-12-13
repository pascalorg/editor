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
  const address = chain[chain.length - hops]
  return address && address.length <= 64 ? address : null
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
