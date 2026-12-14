import { resolveAssetUrl } from '@pascal-app/viewer'
import { RobotAssetRefused, redactRobotUrl, robotAssetRefusal } from './descriptions'
import { megabytes, ROBOT_LOAD_DEADLINE_MS, ROBOT_MESH_MAX_BYTES } from './limits'

/** A read that did not deliver: an error status, a redirect, the network, or a file too large. */
export class RobotReadFailed extends Error {
  override name = 'RobotReadFailed'
  constructor(
    readonly url: string,
    readonly reason: string,
  ) {
    super(`${redactRobotUrl(url)} could not be read: ${reason}`)
  }
}

/** Rejects with the signal's reason once it aborts, whatever `work` does meanwhile. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop)
        reject(error)
      },
    )
  })
}

/**
 * A signal that aborts when `outer` does, or with `timedOut()` once `ROBOT_LOAD_DEADLINE_MS`
 * passes; `done` clears the timer.
 */
export function withDeadline(outer: AbortSignal | undefined, timedOut: () => Error) {
  const controller = new AbortController()
  const stop = () => controller.abort(outer?.reason)
  const timer = setTimeout(() => controller.abort(timedOut()), ROBOT_LOAD_DEADLINE_MS)
  if (outer?.aborted) stop()
  else outer?.addEventListener('abort', stop, { once: true })
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer)
      outer?.removeEventListener('abort', stop)
    },
  }
}

// The viewer's resolver matches lowercase schemes only; the policy reads any case.
const lowerScheme = (url: string) => url.replace(/^https?:/i, (scheme) => scheme.toLowerCase())

/** Stops a response's body from downloading; nothing more is read from it. */
const discard = (body: ReadableStream<Uint8Array> | null) => void body?.cancel().catch(() => {})

/** A body read as it streams in, refused as soon as it passes `maxBytes`. */
async function readAtMost(response: Response, url: string, maxBytes: number) {
  const tooLarge = () => new RobotReadFailed(url, `it is larger than ${megabytes(maxBytes)}`)
  if (Number(response.headers.get('content-length')) > maxBytes) {
    discard(response.body)
    throw tooLarge()
  }
  if (!response.body) return new ArrayBuffer(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      void reader.cancel().catch(() => {})
      throw tooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  return bytes.buffer
}

/**
 * The one way a robot reads anything, its URDF and each mesh file. The URL must pass the editor's
 * asset policy as written and again as the viewer's resolver answers it (an artifact, an asset, an
 * app path against the CDN; `blob:` and `data:` are read as they are); the answer is fetched with
 * redirects refused (a redirect is a failure and its target is never asked for), its body read up
 * to `maxBytes` and refused past it, until `signal` aborts (the robot's load deadline, or the robot
 * replaced or taken down). Rejects with `RobotAssetRefused` for a URL the policy refuses,
 * `RobotReadFailed` for one that did not deliver, or the signal's reason.
 */
export async function readRobotAsset(
  url: string,
  signal?: AbortSignal,
  maxBytes = ROBOT_MESH_MAX_BYTES,
): Promise<ArrayBuffer> {
  const refusal = robotAssetRefusal(url)
  if (refusal) throw new RobotAssetRefused(url, refusal)
  const written = lowerScheme(url)
  const target =
    written.startsWith('blob:') || written.startsWith('data:')
      ? written
      : await untilAborted(resolveAssetUrl(written), signal)
  if (!target) throw new RobotAssetRefused(url, 'the asset resolver does not know it')
  const answered = robotAssetRefusal(target)
  if (answered)
    throw new RobotAssetRefused(target, `the resolver answered with it, and ${answered}`)
  let response: Response
  try {
    response = await fetch(target, { redirect: 'error', signal })
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    throw new RobotReadFailed(
      target,
      `the request failed or was redirected (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  if (!response.ok) {
    discard(response.body)
    throw new RobotReadFailed(target, `it answered ${response.status}`)
  }
  try {
    return await readAtMost(response, target, maxBytes)
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    if (error instanceof RobotReadFailed) throw error
    throw new RobotReadFailed(target, `its body was cut short (${String(error)})`)
  }
}
