import type {
  AnyNode,
  AnyNodeId,
  CutIntent,
  CutShape,
  ElementContracts,
  ElementLike,
} from '@pascal-app/core'
import { isGeneralElement } from '@pascal-app/core'
import { createElementTransformResolver } from '@pascal-app/core/element-transform'
import { rowParams } from './params'
import { type PlanarSurface, type Point2, surfaceAxes, validRing } from './planar'
import { dimension } from './recipes'

export type ElementCut = { placementId?: string; intent: CutIntent }
export function apertureRing(shape: CutShape): Point2[] {
  if (shape.kind === 'polygon') return validRing(shape.ring, 'aperture')
  if (!Number.isFinite(shape.radius) || shape.radius <= 0 || !shape.center.every(Number.isFinite))
    throw new Error('Invalid circular aperture')
  // Fixed tessellation keeps the same aperture at all render/export detail levels.
  return Array.from(
    { length: 64 },
    (_, i): Point2 => [
      shape.center[0] + shape.radius * Math.cos((i * Math.PI) / 32),
      shape.center[1] + shape.radius * Math.sin((i * Math.PI) / 32),
    ],
  )
}

/** Resolve hosted opening poses with exactly the transform resolver used by rendering/export. */
export function resolveElementCuts(
  host: ElementLike,
  nodes: Record<AnyNodeId, AnyNode>,
  contracts?: ElementContracts,
): ElementCut[] {
  const hostType = host.typeId ? nodes[host.typeId] : undefined
  contracts ??=
    host.contracts ?? (hostType?.type === 'element-type' ? hostType.contracts : undefined)
  const cuts: ElementCut[] = []
  const localHost: ElementLike = {
    ...host,
    contracts,
    parentId: null,
    hostedBy: undefined,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    // Hosted apertures are already relative to this row. Keep address validation, but remove
    // its pose before resolution so world/placement roundoff cannot enter a shape hash.
    placements: host.placements
      ? {
          ...host.placements,
          rows: host.placements.rows.map((row) => ({ ...row, pose: [0, 0, 0, 0, 0, 0] })),
        }
      : undefined,
  }
  const reader = {
    get: (id: AnyNodeId) => (id === host.id ? localHost : nodes[id]),
    query: () => [],
  }
  const resolver = createElementTransformResolver(reader)
  for (const child of Object.values(nodes)) {
    if (
      !isGeneralElement(child) ||
      child.hostedBy?.hostId !== host.id ||
      child.hostedBy.cutMode === 'none'
    )
      continue
    const ref = child.hostedBy
    if (ref.cutMode !== 'through' || (ref.taper ?? 0) !== 0 || ref.partKey)
      throw new Error('Analytic cuts accept through depth, zero taper and whole surfaces only')
    const surface = contracts?.hostsOpening?.find((s) => s.surfaceId === ref.surfaceId)
    if (!surface) throw new Error(`Unknown element surface: ${ref.surfaceId}`)
    if (surface.cutMode !== 'analytic-2d')
      throw new Error(`Surface ${surface.surfaceId} does not accept analytic cuts`)
    const { u, v, n } = surfaceAxes(surface)
    if (host.placements && !ref.hostPlacementId)
      throw new Error('A cut on repeated geometry requires hostPlacementId')
    const hostMatrix = resolver.resolve({ nodeId: host.id, placementId: ref.hostPlacementId })
    const type = child.typeId ? nodes[child.typeId] : undefined
    const childType = type?.type === 'element-type' ? type : undefined
    if (child.typeId && !childType) throw new Error(`Missing element type: ${child.typeId}`)
    for (const row of child.placements?.rows ?? [undefined]) {
      if (row?.suppressed) continue
      const params = rowParams(childType, child, row)
      const w = () => dimension(params, 'width', 1),
        h = () => dimension(params, 'height', 1)
      const aperture: CutShape = child.aperture ??
        childType?.aperture ?? {
          kind: 'polygon',
          ring: [
            [-w() / 2, 0],
            [w() / 2, 0],
            [w() / 2, h()],
            [-w() / 2, h()],
          ],
        }
      const childMatrix = resolver.resolve({ nodeId: child.id, placementId: row?.placementId })
      const ring = apertureRing(aperture).map(([x, y]): Point2 => {
        const world = [0, 1, 2].map(
          (i) =>
            childMatrix[i]! * x +
            childMatrix[i + 4]! * y +
            childMatrix[i + 12]! -
            hostMatrix[i + 12]!,
        )
        const local = [0, 1, 2].map(
          (i) =>
            world.reduce((sum, value, j) => sum + value * hostMatrix[i * 4 + j]!, 0) -
            surface.frame.origin[i]!,
        )
        if (Math.abs(local.reduce((sum, value, i) => sum + value * n[i]!, 0)) > 1e-6)
          throw new Error('Aperture must lie in the host surface plane')
        return [
          local.reduce((sum, value, i) => sum + value * u[i]!, 0),
          local.reduce((sum, value, i) => sum + value * v[i]!, 0),
        ]
      })
      cuts.push({
        placementId: ref.hostPlacementId,
        intent: {
          host: { nodeId: host.id, surfaceId: surface.surfaceId },
          shape: { kind: 'polygon', ring: validRing(ring, 'aperture') },
          depth: 'through',
        },
      })
    }
  }
  return cuts
}

export function cutHoles(
  surface: PlanarSurface,
  cuts: ElementCut[],
  placementId?: string,
): Point2[][] {
  return cuts
    .filter((cut) => cut.placementId === placementId)
    .map(({ intent }) => {
      if (intent.host.surfaceId !== surface.surfaceId)
        throw new Error('Cut surface must match the extruded face')
      return apertureRing(intent.shape)
    })
    .sort((a, b) =>
      JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0,
    )
}
