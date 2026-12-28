import type { Vec3 } from '../procedural-items/recipe'
import type { Frame } from '../procedural-items/spatial'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'
import { dot, subtract } from './surfaces'

export type SurfaceGet = (id: string) => AnyNode | undefined
export const noNode: SurfaceGet = () => undefined

/** Declared surfaces only. An arbitrary mesh hit never becomes a persistent reference. */
export function surfaceFeatures(node: AnyNode, get: SurfaceGet = noNode): string[] {
  return surfaceHostOf(node)?.features?.(node, get) ?? []
}

/** Host-local surface chart. u/v are metres in the chart (roof charts use plan X/Z). */
export function evaluateSurface(
  node: AnyNode,
  feature: string,
  u: number,
  v: number,
  get: SurfaceGet = noNode,
): Frame {
  if (![u, v].every(Number.isFinite) || !surfaceFeatures(node, get).includes(feature))
    throw new Error(`Unavailable surface ${node.id}#${feature}`)
  const result = surfaceHostOf(node)?.evaluate?.(node, feature, u, v, get)
  if (!result) throw new Error('Unavailable surface')
  return result
}

/** Inverse chart used by both placement and copies; roof charts deliberately retain plan metres. */
export function surfaceCoordinates(
  node: AnyNode,
  feature: string,
  point: Vec3,
  get: SurfaceGet = noNode,
): { u: number; v: number; offset: number } {
  const custom = surfaceHostOf(node)?.coordinates?.(node, feature, point, get, evaluateSurface)
  if (custom) return custom
  const f = evaluateSurface(node, feature, 0, 0, get),
    delta = subtract(point, f.position)
  return { u: dot(delta, f.axes[0]), v: dot(delta, f.axes[2]), offset: dot(delta, f.axes[1]) }
}

/** Roof picks use the actual height field, including in plan where the cursor has no height. */
export function roofSurfaceFeatureAt(host: AnyNode, point: Vec3): string | undefined {
  return surfaceHostOf(host)?.featureAt?.(host, point, { surfaceFeatures, surfaceCoordinates })
}

/** Wall-like charts declared by the host kind. */
export function openingHostFeatures(host: AnyNode): string[] {
  return surfaceHostOf(host)?.opening?.features(host) ?? []
}
export function openingHostCoordinates(
  host: AnyNode,
  feature: string,
  point: [number, number, number],
): [number, number, number] {
  return surfaceHostOf(host)?.opening?.coordinates?.(host, feature, point) ?? point
}
