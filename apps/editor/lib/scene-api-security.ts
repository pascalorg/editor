import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { FixedWindowLimiter, trustedClientAddress } from './rate-limit'
import { isLoopbackHostname, resolveAuthMode, sessionPrincipal } from './self-host-auth'

const DEFAULT_RATE_LIMIT_PER_MINUTE = 120
const PUBLIC_READS_PER_CLIENT_PER_MINUTE = 240
const PUBLIC_READS_PER_INSTANCE_PER_MINUTE = 6_000
const WINDOW_MS = 60_000
const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
const ALLOWED_HEADERS = 'authorization, content-type, if-match, last-event-id, x-pascal-scene-token'

const sceneApiWindows = new FixedWindowLimiter(WINDOW_MS)
const publicReadWindows = new FixedWindowLimiter(WINDOW_MS)

export function sceneApiPreflight(request: Request): NextResponse {
  const guard = guardSceneApiRequest(request, { skipRateLimit: true, skipAuth: true })
  if (guard) return guard
  return withSceneApiHeaders(request, new NextResponse(null, { status: 204 }))
}

export function guardSceneApiRequest(
  request: Request,
  opts: { skipRateLimit?: boolean; skipAuth?: boolean } = {},
): NextResponse | null {
  const originError = validateOrigin(request)
  if (originError) return originError

  if (!opts.skipAuth) {
    const authError = validateAuth(request)
    if (authError) return authError
  }

  if (!opts.skipRateLimit) {
    const rateError = validateRateLimit(request)
    if (rateError) return rateError
  }

  return null
}

export function sceneApiJson(request: Request, body: unknown, init?: ResponseInit): NextResponse {
  return withSceneApiHeaders(request, NextResponse.json(body, init))
}

export function withSceneApiHeaders<T extends Response>(request: Request, response: T): T {
  const origin = request.headers.get('origin')
  if (origin && isOriginAllowed(request, origin)) {
    response.headers.set('Access-Control-Allow-Origin', origin)
    response.headers.append('Vary', 'Origin')
  }
  response.headers.set('Access-Control-Allow-Methods', ALLOWED_METHODS)
  response.headers.set('Access-Control-Allow-Headers', ALLOWED_HEADERS)
  response.headers.set('Cache-Control', response.headers.get('Cache-Control') ?? 'no-store')
  response.headers.set('X-Content-Type-Options', 'nosniff')
  return response
}

function validateOrigin(request: Request): NextResponse | null {
  const origin = request.headers.get('origin')
  if (!origin || isOriginAllowed(request, origin)) return null
  return sceneApiJson(request, { error: 'origin_not_allowed' }, { status: 403 })
}

/**
 * Who may call the scene API: the signed-in admin (session cookie), an agent
 * holding `PASCAL_SCENE_API_TOKEN`, or anyone when no token is configured and
 * `resolveAuthMode` is open. A network host with nothing configured answers 503
 * so a misconfigured deployment is loud rather than open.
 */
function validateAuth(request: Request): NextResponse | null {
  if (sessionPrincipal(request)) return null

  const token = process.env.PASCAL_SCENE_API_TOKEN
  if (token) {
    const supplied = bearerToken(request) ?? request.headers.get('x-pascal-scene-token')
    if (supplied && safeEqual(supplied, token)) return null
    return sceneApiJson(request, { error: 'unauthorized' }, { status: 401 })
  }

  const mode = resolveAuthMode(request)
  if (mode === 'open') return null
  if (mode === 'password') {
    return sceneApiJson(request, { error: 'unauthorized' }, { status: 401 })
  }
  return sceneApiJson(request, { error: 'scene_api_token_required' }, { status: 503 })
}

/**
 * Scene API budget, `PASCAL_SCENE_API_RATE_LIMIT` per minute, keyed by credential
 * (session, scene token, or none) and, behind trusted proxies, by client address.
 * A client-sent `X-Forwarded-For` alone never picks the bucket, or every request
 * could claim a fresh one.
 */
export function validateRateLimit(request: Request): NextResponse | null {
  const limit = rateLimitPerMinute()
  if (limit <= 0) return null
  const key = `${credentialKey(request)}:${trustedClientAddress(request) ?? '*'}`
  return rateLimitedResponse(request, sceneApiWindows.hit(key, limit))
}

/**
 * Public share and embed reads draw on their own budget, never the scene API's or
 * the login's: per client behind trusted proxies, otherwise one generous budget
 * for the whole instance so a single viewer cannot starve every public share.
 */
export function validatePublicReadRateLimit(request: Request): NextResponse | null {
  if (rateLimitPerMinute() <= 0) return null
  const address = trustedClientAddress(request)
  const retryAfter = address
    ? publicReadWindows.hit(`address:${address}`, PUBLIC_READS_PER_CLIENT_PER_MINUTE)
    : publicReadWindows.hit('*', PUBLIC_READS_PER_INSTANCE_PER_MINUTE)
  return rateLimitedResponse(request, retryAfter)
}

function rateLimitedResponse(request: Request, retryAfter: number): NextResponse | null {
  if (retryAfter === 0) return null
  const response = sceneApiJson(request, { error: 'rate_limited' }, { status: 429 })
  response.headers.set('Retry-After', String(retryAfter))
  return response
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization')
  if (!header) return null
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match?.[1] ?? null
}

function safeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a)
  const bBuffer = Buffer.from(b)
  if (aBuffer.length !== bBuffer.length) return false
  return timingSafeEqual(aBuffer, bBuffer)
}

function rateLimitPerMinute(): number {
  const raw = process.env.PASCAL_SCENE_API_RATE_LIMIT
  if (!raw) return DEFAULT_RATE_LIMIT_PER_MINUTE
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : DEFAULT_RATE_LIMIT_PER_MINUTE
}

function credentialKey(request: Request): string {
  if (sessionPrincipal(request)) return 'session'
  const token = process.env.PASCAL_SCENE_API_TOKEN
  const supplied = bearerToken(request) ?? request.headers.get('x-pascal-scene-token')
  if (token && supplied && safeEqual(supplied, token)) return 'token'
  return 'anonymous'
}

function isOriginAllowed(request: Request, origin: string): boolean {
  if (isSameOrigin(request, origin)) return true
  const parsed = parseUrl(origin)
  if (!parsed) return false
  if (isLoopbackHostname(parsed.hostname)) return true
  return configuredOrigins().has(normalizeOrigin(parsed))
}

function configuredOrigins(): Set<string> {
  const raw = process.env.PASCAL_SCENE_API_ORIGINS
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((part) => parseUrl(part.trim()))
      .filter((url): url is URL => url !== null)
      .map(normalizeOrigin),
  )
}

function isSameOrigin(request: Request, origin: string): boolean {
  const parsedOrigin = parseUrl(origin)
  if (!parsedOrigin) return false
  const requestUrl = new URL(request.url)
  return normalizeOrigin(parsedOrigin) === normalizeOrigin(requestUrl)
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function normalizeOrigin(url: URL): string {
  return `${url.protocol}//${url.host}`.toLowerCase()
}
