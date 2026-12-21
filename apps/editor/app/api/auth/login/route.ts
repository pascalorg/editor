import { NextResponse } from 'next/server'
import {
  clearLoginFailures,
  issueSession,
  loginDeviceCookie,
  loginRetryAfter,
  loginThrottleKey,
  recordLoginFailure,
  resolveAuthMode,
  SESSION_TTL_SECONDS,
  sessionCookie,
  verifyPassword,
} from '@/lib/self-host-auth'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  if (resolveAuthMode(request) !== 'password') {
    return NextResponse.json({ error: 'password_not_configured' }, { status: 404 })
  }
  let password: unknown
  try {
    password = ((await request.json()) as { password?: unknown }).password
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }
  if (typeof password !== 'string') {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }
  // Check the budget, verify and record with no await in between, so a burst of
  // concurrent guesses cannot all pass the check before the first failure lands.
  const key = loginThrottleKey(request)
  const retryAfter = loginRetryAfter(key)
  if (retryAfter > 0) {
    const response = NextResponse.json({ error: 'rate_limited' }, { status: 429 })
    response.headers.set('Retry-After', String(retryAfter))
    return response
  }
  if (!verifyPassword(password)) {
    recordLoginFailure(key)
    return NextResponse.json({ error: 'invalid_password' }, { status: 401 })
  }
  clearLoginFailures(key)
  const response = new NextResponse(null, { status: 204 })
  response.headers.append('Set-Cookie', sessionCookie(request, issueSession(), SESSION_TTL_SECONDS))
  response.headers.append('Set-Cookie', loginDeviceCookie(request))
  return response
}
