import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { retrySeconds, trustedClientAddress } from './rate-limit'

/**
 * Single-admin authentication for a self-hosted editor.
 *
 * One workspace behind one password: `PASCAL_ADMIN_PASSWORD` unlocks the whole
 * instance, the session principal is always `admin`. Sessions are HMAC tokens
 * keyed by a digest of the password, so there is no second secret to configure
 * and changing the password signs everyone out.
 */
export const SESSION_COOKIE = 'pascal_session'
export const ADMIN_PRINCIPAL = 'admin'
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
export const LOGIN_DEVICE_COOKIE = 'pascal_login_device'
const LOGIN_DEVICE_TTL_SECONDS = 365 * 24 * 60 * 60
const LOGIN_FREE_FAILURES = 5
const LOGIN_BASE_DELAY_MS = 1_000
const LOGIN_MAX_DELAY_MS = 5 * 60_000
const LOGIN_FAILURE_MEMORY_MS = 15 * 60_000
const LOGIN_MAX_TRACKED_KEYS = 10_000

/**
 * - `password`: `PASCAL_ADMIN_PASSWORD` is set; every page and API needs a session or a bearer.
 * - `open`: no password, and either `PASCAL_AUTH=proxy` says an upstream proxy authenticates,
 *   or `PASCAL_AUTH=loopback` says the server listens on a loopback address only (dev server,
 *   the CLI's managed editor) and the request names a loopback host.
 * - `unconfigured`: reachable from the network with nothing set; the app refuses to serve.
 *
 * The Host header is chosen by the client, so it never proves a request is local: whether
 * only local clients can connect is known to whoever bound the socket, hence
 * `PASCAL_AUTH=loopback`. The Host check still applies on top of it so a page that
 * DNS-rebinds its own name to 127.0.0.1 cannot drive a loopback editor from a browser.
 */
export type AuthMode = 'password' | 'open' | 'unconfigured'

export function resolveAuthMode(request: Request, env: NodeJS.ProcessEnv = process.env): AuthMode {
  if (env.PASCAL_ADMIN_PASSWORD) return 'password'
  if (env.PASCAL_AUTH === 'proxy') return 'open'
  if (env.PASCAL_AUTH === 'loopback' && isLoopbackRequest(request)) return 'open'
  return 'unconfigured'
}

export function verifyPassword(supplied: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = env.PASCAL_ADMIN_PASSWORD
  if (!configured) return false
  return safeEqual(supplied, configured)
}

export function issueSession(env: NodeJS.ProcessEnv = process.env, now = Date.now()): string {
  const issuedAt = Math.floor(now / 1000)
  return `1.${issuedAt}.${sign(`${ADMIN_PRINCIPAL}:${issuedAt}`, env)}`
}

export function verifySession(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): boolean {
  return verifySigned(value, ADMIN_PRINCIPAL, SESSION_TTL_SECONDS, env, now)
}

function verifySigned(
  value: string | undefined,
  purpose: string,
  ttlSeconds: number,
  env: NodeJS.ProcessEnv,
  now: number,
): boolean {
  if (!value || !env.PASCAL_ADMIN_PASSWORD) return false
  // One encoding per token: the login throttle keys on the device cookie's text.
  const match = /^1\.(0|[1-9]\d{0,15})\.([A-Za-z0-9_-]+)$/.exec(value)
  if (!match?.[1] || !match[2]) return false
  const issuedAt = Number(match[1])
  const signature = match[2]
  const ageSeconds = Math.floor(now / 1000) - issuedAt
  if (ageSeconds < 0 || ageSeconds > ttlSeconds) return false
  return safeEqual(signature, sign(`${purpose}:${issuedAt}`, env))
}

/** The signed-in principal, or null when the request carries no valid session. */
export function sessionPrincipal(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): typeof ADMIN_PRINCIPAL | null {
  return verifySession(readCookie(request, SESSION_COOKIE), env, now) ? ADMIN_PRINCIPAL : null
}

export function sessionCookie(request: Request, value: string, maxAge: number): string {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ]
  if (isSecureRequest(request)) parts.push('Secure')
  return parts.join('; ')
}

/**
 * A browser that has signed in before carries this cookie. Only the password
 * holder can mint it, so login attempts from that browser get their own failure
 * budget, which strangers' wrong guesses cannot exhaust.
 */
export function loginDeviceCookie(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): string {
  const issuedAt = Math.floor(now / 1000)
  const parts = [
    `${LOGIN_DEVICE_COOKIE}=1.${issuedAt}.${sign(`device:${issuedAt}`, env)}`,
    'Path=/api/auth/login',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${LOGIN_DEVICE_TTL_SECONDS}`,
  ]
  if (isSecureRequest(request)) parts.push('Secure')
  return parts.join('; ')
}

/**
 * Which failure budget a login attempt draws on: the browser's device cookie,
 * else the client address recorded by trusted proxies (`PASCAL_TRUSTED_PROXY_HOPS`),
 * else one budget for the whole instance. A client-sent `X-Forwarded-For` is
 * never trusted on its own, or a guesser could start a fresh budget per request.
 */
export function loginThrottleKey(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): string {
  const device = readCookie(request, LOGIN_DEVICE_COOKIE)
  if (device && verifySigned(device, 'device', LOGIN_DEVICE_TTL_SECONDS, env, now)) {
    return `device:${device}`
  }
  const address = trustedClientAddress(request, env)
  return address ? `address:${address}` : 'global'
}

type LoginFailures = { count: number; lastFailureAt: number; blockedUntil: number }

const loginFailures = new Map<string, LoginFailures>()

/** Seconds `key` must wait before its next password check; 0 when it may try now. */
export function loginRetryAfter(key: string, now = Date.now()): number {
  const entry = loginFailures.get(key)
  if (!entry || entry.blockedUntil <= now) return 0
  return retrySeconds(entry.blockedUntil, now)
}

/**
 * Counts a wrong password for `key`. The first few are free; each one after that
 * doubles the wait before the next check, up to a cap. Failures are forgotten
 * once `key` has been quiet for a while.
 */
export function recordLoginFailure(key: string, now = Date.now()): void {
  const previous = loginFailures.get(key)
  const count =
    previous && now - previous.lastFailureAt <= LOGIN_FAILURE_MEMORY_MS ? previous.count + 1 : 1
  const excess = count - LOGIN_FREE_FAILURES
  const blockedUntil =
    excess > 0 ? now + Math.min(LOGIN_MAX_DELAY_MS, LOGIN_BASE_DELAY_MS * 2 ** (excess - 1)) : 0
  loginFailures.delete(key)
  if (loginFailures.size >= LOGIN_MAX_TRACKED_KEYS) {
    const oldest = loginFailures.keys().next().value
    if (oldest !== undefined) loginFailures.delete(oldest)
  }
  loginFailures.set(key, { count, lastFailureAt: now, blockedUntil })
}

export function clearLoginFailures(key: string): void {
  loginFailures.delete(key)
}

function isLoopbackRequest(request: Request): boolean {
  const host = request.headers.get('host') ?? new URL(request.url).host
  return isLoopbackHostname(stripPort(host))
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '::1'
}

function isSecureRequest(request: Request): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')
  if (forwarded) return forwarded.split(',')[0]?.trim() === 'https'
  return new URL(request.url).protocol === 'https:'
}

function sign(message: string, env: NodeJS.ProcessEnv): string {
  const key = createHash('sha256')
    .update(env.PASCAL_ADMIN_PASSWORD ?? '')
    .digest()
  return createHmac('sha256', key).update(message).digest('base64url')
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie')
  if (!header) return undefined
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return undefined
}

function safeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a)
  const bBuffer = Buffer.from(b)
  if (aBuffer.length !== bBuffer.length) return false
  return timingSafeEqual(aBuffer, bBuffer)
}

function stripPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? host : host.slice(1, end)
  }
  return host.split(':')[0] ?? host
}
