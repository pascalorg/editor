import { evaluateSurface, surfaceFeatures } from '../intent/surfaces'
import type { Frame } from '../procedural-items/spatial'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode, DoorNode, WindowNode } from '../schema'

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
/** Host-local surface frame (axes[1] = outward normal) for any opening host chart. */
export function openingHostFrame(
  host: AnyNode,
  feature: string,
  u: number,
  v: number,
  get: (id: string) => AnyNode | undefined = () => undefined,
): Frame | null {
  const custom = surfaceHostOf(host)?.opening?.evaluate?.(host, feature, u, v)
  if (custom) return custom
  if (surfaceFeatures(host, get).includes(feature)) return evaluateSurface(host, feature, u, v, get)
  return null
}
export function openingHostFields(host: AnyNode, feature?: string): Partial<DoorNode | WindowNode> {
  return {
    parentId: host.id,
    wallId: undefined,
    roofSegmentId: undefined,
    roofFace: undefined,
    dormerId: undefined,
    dormerFace: undefined,
    ...surfaceHostOf(host)?.opening?.fields?.(host, feature),
  }
}
/** Signed normal component in the opening chart, shared by face acceptance and side selection. */
export function openingHostNormalComponent(
  host: AnyNode,
  feature: string,
  normal: [number, number, number],
): number {
  return (
    openingHostCoordinates(host, feature, normal)[2] -
    openingHostCoordinates(host, feature, [0, 0, 0])[2]
  )
}

export function openingHostPlanDistance(host: AnyNode, point: [number, number, number]): number {
  return surfaceHostOf(host)?.opening?.distance?.(host, point) ?? Infinity
}
