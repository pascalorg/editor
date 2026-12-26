import { isShaft, verticalMembership } from '../../intent/vertical-levels'
import { adjacentLevelId, floorOpeningTargets } from '../../lib/floor-opening-intent'
import { openingOutlineProblem } from '../../lib/opening-outline'
import { area, intersection, type Ring } from '../../lib/polygon-boolean'
import { queryNodes } from '../../runtime/node-queries'
import { type AnyNode, type AnyNodeId, FloorOpeningNode } from '../../schema'
import type { Binding } from '../../schema/intent'
import { isOpeningSurface } from '../../systems/automatic-openings'
import type { StructureNodes, StructurePlan } from './shared'

export type CutFloorOpeningInput = {
  levelId?: string
  zoneId?: string
  levelIds?: string[]
  base?: Binding
  top?: Binding
  polygon?: Ring
  rect?: { x: number; z: number; width: number; depth: number }
  drawnOn?: 'floor' | 'ceiling'
  cutsPrimary?: boolean
  cutsAdjacent?: boolean
  source?: string
  ownerId?: string
  mintId: (kind: 'floor-opening') => string
}

export type FloorOpeningHint = {
  code: 'manual-ceiling'
  openingId: string
  surfaceIds: string[]
  message: string
}

function surfaceFootprint(node: { polygon: Ring; holes?: Ring[] }) {
  return { outer: node.polygon, holes: node.holes ?? [] }
}

export function floorOpeningHints(
  nodes: StructureNodes,
  opening: FloorOpeningNode,
): FloorOpeningHint[] {
  if (isShaft(opening)) return []
  const ceilingTargets = floorOpeningTargets(nodes, opening).filter(
    (target) => target.surface === 'ceiling',
  )
  const surfaceIds = queryNodes<Extract<AnyNode, { type: 'ceiling' }>>(nodes, { type: 'ceiling' })
    .filter(
      (node) =>
        node.boundary !== 'auto' &&
        ceilingTargets.some((target) => target.levelId === node.parentId) &&
        area(intersection(opening.polygon, surfaceFootprint(node))) > 1e-6,
    )
    .map((node) => node.id)
    .sort()
  return surfaceIds.length
    ? [
        {
          code: 'manual-ceiling',
          openingId: opening.id,
          surfaceIds,
          message: 'The adjacent ceiling is manual. Select it and add a hole to cut it too.',
        },
      ]
    : []
}

function adjacentSurfaceExists(
  nodes: StructureNodes,
  levelId: string,
  drawnOn: 'floor' | 'ceiling',
  polygon: Ring,
) {
  const adjacent = adjacentLevelId(nodes, levelId, drawnOn === 'floor' ? -1 : 1)
  if (!adjacent) return false
  const type = drawnOn === 'floor' ? 'ceiling' : 'slab'
  return queryNodes<Extract<AnyNode, { type: 'ceiling' | 'slab' }>>(nodes, {
    type,
    parentId: adjacent,
  }).some(
    (node) => isOpeningSurface(node) && area(intersection(polygon, surfaceFootprint(node))) > 1e-6,
  )
}

export function cutFloorOpening(
  nodes: StructureNodes,
  input: CutFloorOpeningInput,
): StructurePlan & { openingIds: string[]; hints: FloorOpeningHint[] } {
  const selected = input.zoneId ? nodes[input.zoneId] : undefined
  const zone = selected?.type === 'zone' && selected.spaceRole === 'room' ? selected : undefined
  if (input.zoneId && !zone) throw Error(`Room not found: ${input.zoneId}`)
  if (
    !!input.base !== !!input.top ||
    (input.base &&
      (input.zoneId || input.levelIds || (input.levelId && input.levelId !== input.base.target)))
  )
    throw Error('A shaft needs two storey bindings and one base level.')
  const levelIds = [
    ...new Set(input.levelIds ?? [input.levelId ?? input.base?.target ?? zone?.parentId ?? '']),
  ]
  if (!levelIds.length || levelIds.some((id) => nodes[id]?.type !== 'level'))
    throw Error('Specify an existing levelId or room zoneId.')
  if (zone && input.levelId && zone.parentId !== input.levelId)
    throw Error('The room is not on the specified level.')
  const polygon =
    input.polygon ??
    (input.rect
      ? ([
          [input.rect.x, input.rect.z],
          [input.rect.x + input.rect.width, input.rect.z],
          [input.rect.x + input.rect.width, input.rect.z + input.rect.depth],
          [input.rect.x, input.rect.z + input.rect.depth],
        ] as Ring)
      : undefined)
  if (!polygon || polygon.length < 3 || !polygon.every((point) => point.every(Number.isFinite)))
    throw Error('Supply a finite polygon with at least three vertices, or a rect.')
  const problem = openingOutlineProblem(polygon)
  if (problem)
    throw Error(
      problem === 'crossing'
        ? 'The opening polygon must not cross or touch itself.'
        : 'The opening is too small to cut.',
    )
  const drawnOn = input.drawnOn ?? 'floor'
  if (zone?.floor?.support === 'open' && drawnOn !== 'floor')
    throw Error('A mezzanine hatch must be drawn on its floor.')
  const openings = levelIds.map((levelId) => {
    const hostZoneId =
      zone?.floor?.support === 'open' && zone.parentId === levelId ? zone.id : undefined
    const id = input.mintId('floor-opening')
    if (nodes[id]) throw Error(`Duplicate opening id: ${id}`)
    const opening = FloorOpeningNode.parse({
      ...(input.base ? { base: input.base, top: input.top } : {}),
      id,
      parentId: levelId,
      name: input.base ? 'Shaft' : 'Floor opening',
      polygon,
      ...(hostZoneId ? { hostZoneId } : {}),
      source: input.source ?? 'manual',
      ownerId: input.ownerId,
      drawnOn,
      cutsPrimary: input.cutsPrimary ?? true,
      cutsAdjacent:
        input.base || hostZoneId !== undefined
          ? false
          : (input.cutsAdjacent ?? adjacentSurfaceExists(nodes, levelId, drawnOn, polygon)),
    })
    if (
      isShaft(opening) &&
      (!verticalMembership(opening, nodes) ||
        [opening.base, opening.top].some(
          (b) => b.feature && !['elevation', 'top'].includes(b.feature),
        ))
    )
      throw Error('Shaft top must be above its base in the same building.')
    return opening
  })
  const levelUpdates = levelIds.map((levelId) => {
    const level = nodes[levelId] as Extract<AnyNode, { type: 'level' }>
    return {
      op: 'update' as const,
      id: level.id,
      data: {
        children: [
          ...level.children,
          ...openings
            .filter((opening) => opening.parentId === levelId)
            .map((opening) => opening.id),
        ],
      },
    }
  })
  return {
    changes: [...openings.map((node) => ({ op: 'create' as const, node })), ...levelUpdates],
    openingIds: openings.map((opening) => opening.id),
    hints: openings.flatMap((opening) => floorOpeningHints(nodes, opening)),
  }
}

export function removeFloorOpening(
  nodes: StructureNodes,
  id: string,
): StructurePlan & { openingId: string } {
  const opening = nodes[id]
  if (opening?.type !== 'floor-opening') throw Error(`Floor opening not found: ${id}`)
  const level = nodes[opening.parentId ?? '']
  return {
    openingId: id,
    changes: [
      { op: 'delete', id: opening.id as AnyNodeId },
      ...(level?.type === 'level'
        ? [
            {
              op: 'update' as const,
              id: level.id,
              data: { children: level.children.filter((child) => child !== id) },
            },
          ]
        : []),
    ],
  }
}
