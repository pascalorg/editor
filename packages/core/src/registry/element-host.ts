import { ELEMENT_BASE_KINDS, isNativeConstruction } from '../schema/element-base-kinds'
import { isElementIn, isElementType } from '../schema/element-classes'
import type { ElementContracts, ElementLike, HostedByRef, Vec3 } from '../schema/nodes/element'
import type { AnyNode } from '../schema/types'
import { surfaceHostOf } from './surface-host'

type Ancestry = { type?: unknown; parentId?: unknown }
const spatialContainers = { site: 'site', building: 'building', storey: 'level' } as const
const spatialKinds: ReadonlySet<unknown> = new Set(Object.values(spatialContainers))

/** A storey owns local datums. Its building owns multi-storey systems. */
export function spatialOwner<K extends keyof typeof spatialContainers>(
  node: AnyNode | undefined,
  role: K,
): Extract<AnyNode, { type: (typeof spatialContainers)[K] }> | undefined {
  return node?.type === spatialContainers[role]
    ? (node as Extract<AnyNode, { type: (typeof spatialContainers)[K] }>)
    : undefined
}

export function spatialContainer(node: Ancestry, get: (id: string) => Ancestry | undefined) {
  const seen = new Set<unknown>()
  let parent = node.parentId
  while (typeof parent === 'string') {
    if (seen.has(parent)) throw new Error('Element parent cycle')
    seen.add(parent)
    const ancestor = get(parent)
    if (!ancestor) throw new Error(`Missing parent: ${parent}`)
    if (spatialKinds.has(ancestor.type)) return parent
    parent = ancestor.parentId
  }
  return null
}

export function hostContainer(host: AnyNode, get: (id: string) => AnyNode | undefined) {
  return isElementIn(host, ELEMENT_BASE_KINDS)
    ? host.containedIn
    : (spatialContainer(host, get) as ElementLike['containedIn'])
}

export function elementContracts(
  reader: { get: (id: string) => AnyNode | undefined },
  node: Pick<ElementLike, 'contracts' | 'typeId'>,
): ElementContracts | undefined {
  const type = node.typeId ? reader.get(node.typeId) : undefined
  return node.contracts ?? (isElementType(type) ? type.contracts : undefined)
}

/** Host capability, including non-element ancestors such as a dormer. Charts are host local. */
export function resolveElementHost(
  get: (id: string) => AnyNode | undefined,
  ref: HostedByRef,
  kinds = ELEMENT_BASE_KINDS,
): {
  host: AnyNode
  frame: { origin: Vec3; uAxis: Vec3; normal: Vec3 }
  surfaceId: string
  cutMode: 'analytic-2d' | 'none'
  thickness?: number
  polygon?: [number, number][]
  fields: Record<string, unknown>
} {
  const host = get(ref.hostId)
  if (!host) throw new Error(`Missing element host: ${ref.hostId}`)
  const element = isElementIn(host, kinds) ? host : undefined
  if (
    ref.hostPlacementId !== undefined &&
    !element?.placements?.rows.some(
      (row) => row.placementId === ref.hostPlacementId && !row.suppressed,
    )
  )
    throw new Error(`Missing host placement: ${ref.hostPlacementId}`)
  const contract =
    element &&
    elementContracts({ get }, element)?.hostsOpening?.find(
      (surface) => surface.surfaceId === ref.surfaceId,
    )
  if (contract) {
    if (ref.cutMode !== 'none' && contract.cutMode !== 'analytic-2d')
      throw new Error(`Surface ${ref.surfaceId} does not accept opening cuts`)
    return { host, ...contract, fields: {} }
  }
  const declaration = !element || isNativeConstruction(host) ? surfaceHostOf(host) : undefined
  const opening = declaration?.opening
  const feature = ref.surfaceId
  const chart = opening?.features(host).includes(feature)
  if (!chart && !declaration?.features?.(host, get).includes(feature))
    throw new Error(`Unknown element surface: ${feature}`)
  const aperture = chart || declaration?.acceptsCut?.(host, feature)
  if (ref.cutMode !== 'none' && !aperture)
    throw new Error(`Surface ${feature} does not accept opening cuts`)
  const local =
    (chart ? opening?.evaluate?.(host, feature, 0, 0) : undefined) ??
    declaration?.evaluate?.(host, feature, 0, 0, get)
  if (!local) throw new Error(`Missing host chart: ${feature}`)
  const frame = {
    origin: local.position as Vec3,
    uAxis: local.axes[0] as Vec3,
    normal: local.axes[1] as Vec3,
  }
  return {
    host,
    frame,
    surfaceId: feature,
    fields: ref.cutMode === 'none' ? {} : (opening?.fields?.(host, feature) ?? {}),
    cutMode: aperture ? 'analytic-2d' : 'none',
    thickness: 'thickness' in host ? host.thickness : undefined,
  }
}
