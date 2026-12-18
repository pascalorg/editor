import type { ItemNode } from '@pascal-app/core'
import type { ManifestLodsV1 } from '@pascal-app/core/schema'
import { Box3, type Camera, Euler, Frustum, Matrix4, Quaternion, Vector3 } from 'three'
import { shadowReachesView } from './visual-lod-shadow'

export type VisualLevel = 0 | 1 | 2
export function itemVisualBounds(node: ItemNode) {
  const bounds = node.source!.manifest.bounds
  const transform = new Matrix4()
    .compose(
      new Vector3(...(node.asset.offset ?? [0, 0, 0])),
      new Quaternion().setFromEuler(new Euler(...(node.asset.rotation ?? [0, 0, 0]))),
      new Vector3(...(node.asset.scale ?? [1, 1, 1])),
    )
    .premultiply(new Matrix4().makeScale(...node.scale))
  return new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max)).applyMatrix4(transform)
}

export function levelForPixels(height: number, previous: VisualLevel): VisualLevel {
  if (previous === 2 && height <= 24) return 2
  if (height < 16) return 2
  if (previous !== 0 && height <= 112) return 1
  return height < 80 ? 1 : 0
}

const projection = new Matrix4(),
  frustum = new Frustum(),
  point = new Vector3(),
  world = new Box3()
const lastProjection = new Matrix4(),
  lastView = new Matrix4()
let lastCamera: Camera | undefined,
  lastReversed: boolean | undefined,
  lastSystem: number | undefined
export function boundsInView(local: Box3, matrix: Matrix4, camera: Camera) {
  if (
    camera !== lastCamera ||
    camera.reversedDepth !== lastReversed ||
    camera.coordinateSystem !== lastSystem ||
    !lastView.equals(camera.matrixWorldInverse) ||
    !lastProjection.equals(camera.projectionMatrix)
  ) {
    lastCamera = camera
    lastReversed = camera.reversedDepth
    lastSystem = camera.coordinateSystem
    lastProjection.copy(camera.projectionMatrix)
    lastView.copy(camera.matrixWorldInverse)
    projection.multiplyMatrices(lastProjection, lastView)
    frustum.setFromProjectionMatrix(projection, camera.coordinateSystem, camera.reversedDepth)
  }
  return frustum.intersectsBox(world.copy(local).applyMatrix4(matrix))
}
export function projectedLevel(
  local: Box3,
  matrix: Matrix4,
  camera: Camera,
  logicalHeight: number,
  previous: VisualLevel,
): VisualLevel {
  if (!boundsInView(local, matrix, camera) && !shadowReachesView(camera, frustum, world)) return 2
  let low = Infinity,
    high = -Infinity
  for (const x of [world.min.x, world.max.x])
    for (const y of [world.min.y, world.max.y])
      for (const z of [world.min.z, world.max.z]) {
        point.set(x, y, z).applyMatrix4(camera.matrixWorldInverse)
        if (point.z >= 0) return 0
        point.applyMatrix4(camera.projectionMatrix)
        low = Math.min(low, point.y)
        high = Math.max(high, point.y)
      }
  return levelForPixels(((high - low) * logicalHeight) / 2, previous)
}
export function visualArtifact(
  lods: ManifestLodsV1,
  base: string,
  level: VisualLevel,
): string | null {
  if (!level) return base
  const tier = level === 1 ? lods.lod1 : lods.lod2
  if (tier.kind === 'mesh') return tier.artifact
  if (tier.kind === 'cull') return null
  return level === 2 && tier.level === 1 ? visualArtifact(lods, base, 1) : base
}

const owners = new Set<() => Promise<void>>()
const wakes = new Set<() => void>()
let holds = 0
export const lod0Locked = () => holds > 0
export function registerVisualOwner(settle: () => Promise<void>, wake?: () => void) {
  const resume = () => wake?.()
  wakes.add(resume)
  owners.add(settle)
  return () => {
    owners.delete(settle)
    wakes.delete(resume)
  }
}
function abortError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new Error('LOD0 lock aborted')
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export async function acquireLod0Lock(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal)
  holds++
  let released = false
  const release = () => {
    if (!released) {
      released = true
      holds--
      if (!holds) for (const resume of wakes) resume()
    }
  }
  signal?.addEventListener('abort', release, { once: true })
  try {
    const seen = new Set<() => Promise<void>>()
    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      const pending = [...owners].filter((owner) => !seen.has(owner))
      if (!pending.length) {
        signal?.removeEventListener('abort', release)
        return release
      }
      await awaitWithSignal(
        Promise.all(
          pending.map((owner) => {
            seen.add(owner)
            return owner()
          }),
        ),
        signal,
      )
    }
  } catch (error) {
    signal?.removeEventListener('abort', release)
    release()
    throw error
  }
}
