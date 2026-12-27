import {
  type AnyNode,
  getSlabBottomElevationAtPoint,
  getSlabElevationAtPoint,
  getSlabSlopePlane,
  type CanonicalHandleDescriptor as HandleDescriptor,
  hasSlabSlope,
  liftedManualSlab,
  MIN_SLAB_THICKNESS,
  pointInPolygon2D,
  type SceneApi,
  type SlabNode as SlabNodeType,
  sampleSlabSlopePlane,
} from '@pascal-app/core'

import {
  clearStructuralElevationGuide,
  DRAFTING_SURFACE_EXTENSION_KEY,
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DraftingSurfaceExtension,
  type DrawingOutlineExtension,
  drawingOutlineOption,
  type FloorplanNodeExtension,
  polygonPointHandles,
  publishStructuralElevationGuide,
  resolveStructuralElevationSnap,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { sameOutlineSurfaceCounterparts } from '../shared/surface-counterparts'
import { surfaceHoleActions, surfaceHoleHandles } from '../shared/surface-holes'
import {
  applySlabBaseElevationChange,
  applySlabThicknessChange,
  applySlabTopChange,
  getSlabBaseElevation,
  slabElevationUpperBound,
} from './elevation-limit'
import { slabPaint } from './paint'
import { slabParametrics } from './parametrics'
import { SlabNode } from './schema'

const HEIGHT_HANDLE_OFFSET = 0.22

const MIN_SLAB_ELEVATION = -1
/** The floor of a storey over its base: where a slab lies that says nothing else, as a room's does. */
const STOREY_FLOOR_TOP = SlabNode.parse({ polygon: [] }).elevation

function polygonVertexAverage(polygon: SlabNodeType['polygon']): [number, number] {
  if (polygon.length === 0) return [0, 0]
  let cx = 0
  let cz = 0
  for (const [x, z] of polygon) {
    cx += x
    cz += z
  }
  return [cx / polygon.length, cz / polygon.length]
}

function pointIsOnSolidSlab(point: [number, number], slab: SlabNodeType) {
  if (!pointInPolygon2D(point, slab.polygon, { includeBoundary: false })) return false
  return !(slab.holes ?? []).some(
    (hole) => hole.length >= 3 && pointInPolygon2D(point, hole, { includeBoundary: true }),
  )
}

function slabHandleAnchor(slab: SlabNodeType): [number, number] {
  const polygon = slab.polygon ?? []
  const fallback = polygonVertexAverage(polygon)
  if (polygon.length < 3) return fallback
  if (pointIsOnSolidSlab(fallback, slab)) return fallback

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of polygon) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }

  const candidates: [number, number][] = []
  for (const point of polygon) {
    candidates.push([
      fallback[0] + (point[0] - fallback[0]) * 0.35,
      fallback[1] + (point[1] - fallback[1]) * 0.35,
    ])
  }

  const steps = 12
  for (let xi = 1; xi < steps; xi += 1) {
    const x = minX + ((maxX - minX) * xi) / steps
    for (let zi = 1; zi < steps; zi += 1) {
      const z = minZ + ((maxZ - minZ) * zi) / steps
      candidates.push([x, z])
    }
  }

  let best: [number, number] | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    if (!pointIsOnSolidSlab(candidate, slab)) continue
    const dx = candidate[0] - fallback[0]
    const dz = candidate[1] - fallback[1]
    const distance = dx * dx + dz * dz
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }

  return best ?? fallback
}

function slabElevationGuideSource(slab: SlabNodeType) {
  return {
    nodeId: slab.id,
    levelId: slab.parentId,
    anchor: slabHandleAnchor(slab),
  }
}

function slabRecessedDepthHandle(): HandleDescriptor<SlabNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_SLAB_ELEVATION,
    max: (n, sceneApi) => slabElevationUpperBound(sceneApi.nodes(), n),
    currentValue: (n) => n.elevation ?? 0.05,
    magneticSnap: (n, newValue, sceneApi) =>
      resolveStructuralElevationSnap(slabElevationGuideSource(n), newValue, sceneApi.nodes()),
    onDrag: (n, sceneApi) =>
      publishStructuralElevationGuide(
        slabElevationGuideSource(n),
        n.elevation ?? 0.05,
        sceneApi.nodes(),
      ),
    onDragEnd: (n) => clearStructuralElevationGuide(n.id),
    apply: (n, newValue) => applySlabTopChange(n, newValue),
    placement: {
      position: (n) => {
        const [cx, cz] = slabHandleAnchor(n)
        const elevation = n.elevation ?? 0.05
        return [cx, elevation + HEIGHT_HANDLE_OFFSET, cz]
      },
    },
  }
}

function slabThicknessHandle(): HandleDescriptor<SlabNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_SLAB_THICKNESS,
    max: (n, sceneApi) =>
      Math.max(
        MIN_SLAB_THICKNESS,
        slabElevationUpperBound(sceneApi.nodes(), n) - getSlabBaseElevation(n),
      ),
    currentValue: (n) => n.thickness ?? 0.05,
    magneticSnap: (n, newThickness, sceneApi) => {
      const base = getSlabBaseElevation(n)
      const snappedTop = resolveStructuralElevationSnap(
        slabElevationGuideSource(n),
        base + newThickness,
        sceneApi.nodes(),
      )
      return Math.max(MIN_SLAB_THICKNESS, snappedTop - base)
    },
    onDrag: (n, sceneApi) =>
      publishStructuralElevationGuide(
        slabElevationGuideSource(n),
        n.elevation ?? 0.05,
        sceneApi.nodes(),
      ),
    onDragEnd: (n) => clearStructuralElevationGuide(n.id),
    apply: (n, newThickness) => applySlabThicknessChange(n, newThickness),
    placement: {
      position: (n) => {
        const [cx, cz] = slabHandleAnchor(n)
        return [cx, getSlabElevationAtPoint(n, cx, cz) + HEIGHT_HANDLE_OFFSET, cz]
      },
    },
  }
}

function slabBaseElevationHandle(): HandleDescriptor<SlabNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    shape: 'tracker',
    gridSnap: true,
    min: (n) => MIN_SLAB_ELEVATION - (n.thickness ?? 0.05),
    max: (n, sceneApi) => slabElevationUpperBound(sceneApi.nodes(), n) - (n.thickness ?? 0.05),
    currentValue: (n) => getSlabBaseElevation(n),
    magneticSnap: (n, newValue, sceneApi) =>
      resolveStructuralElevationSnap(slabElevationGuideSource(n), newValue, sceneApi.nodes()),
    onDrag: (n, sceneApi) =>
      publishStructuralElevationGuide(
        slabElevationGuideSource(n),
        getSlabBaseElevation(n),
        sceneApi.nodes(),
      ),
    onDragEnd: (n) => clearStructuralElevationGuide(n.id),
    apply: (n, newBase) => applySlabBaseElevationChange(n, newBase),
    placement: {
      position: (n) => {
        const [cx, cz] = slabHandleAnchor(n)
        return [cx, getSlabBottomElevationAtPoint(n, cx, cz), cz]
      },
    },
  }
}

function slabHandles(node: SlabNodeType, sceneApi?: SceneApi): HandleDescriptor<SlabNodeType>[] {
  const nodes = sceneApi?.nodes?.() as Record<string, AnyNode> | undefined
  const lifted = nodes ? liftedManualSlab(nodes, node) : node
  const plane = hasSlabSlope(lifted) ? getSlabSlopePlane(lifted) : null
  const handleHeight: number | ((x: number, z: number) => number) = plane
    ? (x, z) => {
        const y = sampleSlabSlopePlane(plane, x, z)
        return Number.isFinite(y) ? y : lifted.elevation
      }
    : lifted.elevation
  // A footprint's floor (base plate) has one control, its height above the
  // ground, drawn by the editor's footprint height handle; room plates are
  // reached through their room. Only user-drawn slabs keep an outline and a
  // thickness of their own; a stair's or lift's hole is shaped in any of them.
  if (node.plateRole) return surfaceHoleHandles(node, handleHeight, sceneApi)
  return [
    ...polygonPointHandles(node, 'polygon', node.polygon, handleHeight),
    ...(node.recessed
      ? [slabRecessedDepthHandle()]
      : [slabThicknessHandle(), slabBaseElevationHandle()]),
    // Last: the hole of a stair or lift can come and go while another handle is in hand.
    ...surfaceHoleHandles(node, handleHeight, sceneApi),
  ]
}

export const slabEditContribution: NodeEditContribution<typeof SlabNode> = {
  snapProfile: 'structural',
  extensions: {
    [DRAFTING_SURFACE_EXTENSION_KEY]: {
      kind: 'slab',
    } satisfies DraftingSurfaceExtension,
    [DRAWING_OUTLINE_EXTENSION_KEY]: {
      outlines: [{ source: 'polygon' }, { source: 'rectangle' }, { source: 'room' }],
    } satisfies DrawingOutlineExtension,
    'pascal:editor/floorplan': {
      selectionCounterparts: sameOutlineSurfaceCounterparts,
    } satisfies FloorplanNodeExtension,
  },
  capabilities: {
    paint: slabPaint,
  },
  parametrics: slabParametrics,
  handles: slabHandles,
  quickActions: ({ node }) => surfaceHoleActions(node),
  quickActionNodeScope: 'self',
  placement: {
    family: 'draw-area',
    options: { holes: true, elevation: 'ground' },
    // It is the floor of its storey: its top is level with the floor a room there gets, however thick
    // it is. Begun on something raised over that floor, or in something sunk under it, it stands
    // there. One saved with clear air under it is a platform, and stays that high over either. One
    // saved under the storey keeps its depth.
    placedFields: (node, context) => {
      const { elevation, thickness } = node
      const support = context?.supportElevation
      if (node.recessed || elevation < 0 || support == null) return { elevation }
      const rise = support - (context?.storeyElevation ?? support)
      const onFloor = rise > -1e-6 && rise < STOREY_FLOOR_TOP + 1e-6
      const floor = onFloor ? support - rise + STOREY_FLOOR_TOP : support
      if (elevation > thickness + 1e-6) return { elevation: floor + elevation }
      return { elevation: onFloor ? floor : floor + thickness }
    },
  },
  toolOptions: [drawingOutlineOption('slab', ['polygon', 'rectangle', 'room'])],
  floorplanDependsOnSiblings: true,
}
