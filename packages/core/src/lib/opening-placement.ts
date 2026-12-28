import {
  evaluateSurface,
  openingHostCoordinates,
  openingHostFeatures,
  surfaceFeatures,
} from '../intent/surface-charts'
import type { Frame } from '../procedural-items/spatial'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode, DoorNode, WindowNode } from '../schema'

export { openingHostCoordinates, openingHostFeatures } from '../intent/surface-charts'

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
/** What a host calls itself, and the surface, on what is on it. */
export const surfaceLinks = (host: AnyNode, feature?: string): Partial<DoorNode | WindowNode> =>
  surfaceHostOf(host)?.opening?.fields?.(host, feature) ?? {}

/** Of all a host may call itself, nothing. */
export const NO_SURFACE_LINKS = {
  wallId: undefined,
  roofSegmentId: undefined,
  roofFace: undefined,
  dormerId: undefined,
  dormerFace: undefined,
} satisfies Partial<DoorNode | WindowNode>

export function openingHostFields(host: AnyNode, feature?: string): Partial<DoorNode | WindowNode> {
  return { parentId: host.id, ...NO_SURFACE_LINKS, ...surfaceLinks(host, feature) }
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

/** Made to be cut into, with no straight stretch to cut: a curved wall. */
export const hasNoOpeningChart = (host: AnyNode): boolean =>
  !!surfaceHostOf(host)?.opening && openingHostFeatures(host).length === 0
