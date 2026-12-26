import {
  type AnyNode,
  type AnyNodeId,
  cutterContextNodes,
  difference,
  type GeometryContext,
  getRenderableSlabPolygon,
  liftedManualSlab,
  type PolygonPoint2D,
  plateDoorwayCuts,
  plateLevelContext,
  pointInPolygon2D,
  polygonsIntersect,
  type SlabNode,
  type SlabPolygonContext,
  slabPolygonContextForLevel,
  subtractPolygonsFromPolygon,
  union,
  unionPolygons,
  wallThroughCuts,
  withHostedCutterHoles,
} from '@pascal-app/core'
import * as THREE from 'three'
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

// Manufacturing geometry belongs to the editor layer, not the read-only viewer runtime.
const DIMENSION_EPSILON = 1e-7
const MIN_SLAB_REGION_AREA = 1e-6

export type PrintSlabSolidDiagnostic = {
  severity: 'error'
  code: 'invalid_slab_print_dimensions' | 'unsupported_slab_print_recessed'
  message: string
  nodeIds: string[]
}

export type PrintSlabSolidResult =
  | { status: 'ready'; object: THREE.Group; diagnostics: [] }
  | { status: 'blocked'; object: null; diagnostics: PrintSlabSolidDiagnostic[] }

function signedArea2(polygon: ReadonlyArray<readonly [number, number]>): number {
  let area2 = 0
  for (let i = 0; i < polygon.length; i += 1) {
    const j = (i + 1) % polygon.length
    area2 += polygon[i]![0] * polygon[j]![1] - polygon[j]![0] * polygon[i]![1]
  }
  return area2
}

function isCollapsedPolygon(polygon: ReadonlyArray<readonly [number, number]>): boolean {
  return polygon.length < 3 || Math.abs(signedArea2(polygon)) / 2 < MIN_SLAB_REGION_AREA
}

function ensureCounterClockwisePolygon(polygon: PolygonPoint2D[]): PolygonPoint2D[] {
  return signedArea2(polygon) < 0 ? [...polygon].reverse() : polygon
}

function isStrictInteriorHole(contour: PolygonPoint2D[], hole: PolygonPoint2D[]): boolean {
  return (
    hole.every((point) => pointInPolygon2D(point, contour, { includeBoundary: false })) &&
    !polygonsIntersect(contour, hole)
  )
}

function affectsContour(contour: PolygonPoint2D[], hole: PolygonPoint2D[]): boolean {
  return (
    polygonsIntersect(contour, hole) ||
    hole.some((point) => pointInPolygon2D(point, contour, { includeBoundary: false })) ||
    contour.some((point) => pointInPolygon2D(point, hole, { includeBoundary: false }))
  )
}

function buildSlabRegions(contour: PolygonPoint2D[], holes: PolygonPoint2D[][]) {
  const containedHoles: PolygonPoint2D[][] = []
  const edgeCutouts: PolygonPoint2D[][] = []

  for (const hole of holes) {
    if (isCollapsedPolygon(hole)) continue
    if (isStrictInteriorHole(contour, hole)) containedHoles.push(hole)
    else if (affectsContour(contour, hole)) edgeCutouts.push(hole)
  }

  const contours =
    edgeCutouts.length > 0 ? subtractPolygonsFromPolygon(contour, edgeCutouts) : [contour]

  return contours.map((regionContour) => ({
    contour: regionContour,
    holes: containedHoles.filter((hole) => isStrictInteriorHole(regionContour, hole)),
  }))
}

function resolveSlabContext(
  node: SlabNode,
  nodes: Record<string, AnyNode> | undefined,
): { polygonContext: SlabPolygonContext; geometryContext: GeometryContext | undefined } {
  if (!nodes) {
    return { polygonContext: { walls: [], siblingSlabs: [] }, geometryContext: undefined }
  }

  const resolve = <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined
  const parent = node.parentId ? (nodes[node.parentId] ?? null) : null
  const levelContext = slabPolygonContextForLevel(parent, resolve)
  const siblingSlabs = levelContext.siblingSlabs.filter((sibling) => sibling.id !== node.id)
  const children = Object.values(nodes).filter((candidate) => candidate.parentId === node.id)
  const geometryContext: GeometryContext = {
    resolve,
    parent,
    children,
    siblings: siblingSlabs,
    sceneNodes: nodes as Record<AnyNodeId, AnyNode>,
  }

  return {
    polygonContext: { walls: levelContext.walls, siblingSlabs },
    geometryContext,
  }
}

function buildRegionGeometry(
  contour: PolygonPoint2D[],
  holes: PolygonPoint2D[][],
  bottom: number,
  elevation: number,
): THREE.BufferGeometry | null {
  if (isCollapsedPolygon(contour)) return null
  const contour2d = ensureCounterClockwisePolygon(contour).map(([x, z]) => new THREE.Vector2(x, z))
  const holes2d = holes
    .filter((hole) => !isCollapsedPolygon(hole))
    .map((hole) => ensureCounterClockwisePolygon(hole).map(([x, z]) => new THREE.Vector2(x, z)))

  const capTris = THREE.ShapeUtils.triangulateShape(contour2d, holes2d)
  if (capTris.length === 0) return null

  const positions: number[] = []
  const indices: number[] = []

  const capPoints = [...contour2d, ...holes2d.flat()]
  const topBase = positions.length / 3
  for (const point of capPoints) positions.push(point.x, elevation, point.y)
  const bottomBase = positions.length / 3
  for (const point of capPoints) positions.push(point.x, bottom, point.y)

  for (const tri of capTris) {
    const [a, b, c] = [tri[0]!, tri[1]!, tri[2]!]
    indices.push(topBase + a, topBase + c, topBase + b)
    indices.push(bottomBase + a, bottomBase + b, bottomBase + c)
  }

  // Emit single-sided outward-facing outer walls and inward-facing hole walls
  // so every edge is shared by exactly two triangles (manifold).
  const addWall = (a: THREE.Vector2, b: THREE.Vector2, inward: boolean) => {
    const base = positions.length / 3
    positions.push(a.x, bottom, a.y)
    positions.push(b.x, bottom, b.y)
    positions.push(b.x, elevation, b.y)
    positions.push(a.x, elevation, a.y)
    if (!inward) {
      indices.push(base, base + 2, base + 1, base, base + 3, base + 2)
    } else {
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
    }
  }

  for (let i = 0; i < contour2d.length; i += 1) {
    addWall(contour2d[i]!, contour2d[(i + 1) % contour2d.length]!, false)
  }
  for (const hole of holes2d) {
    for (let i = 0; i < hole.length; i += 1) {
      addWall(hole[i]!, hole[(i + 1) % hole.length]!, true)
    }
  }

  const raw = new THREE.BufferGeometry()
  raw.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  raw.setIndex(indices)
  const indexed = mergeVertices(raw, DIMENSION_EPSILON)
  raw.dispose()
  indexed.computeVertexNormals()
  return indexed
}

export function buildPrintableSlabSolids(
  rawNode: SlabNode,
  nodes?: Record<string, AnyNode>,
): PrintSlabSolidResult {
  if (rawNode.recessed) {
    return {
      status: 'blocked',
      object: null,
      diagnostics: [
        {
          severity: 'error',
          code: 'unsupported_slab_print_recessed',
          message: `Slab ${rawNode.id} is recessed (open shell) and does not yet have a printable solid fixture.`,
          nodeIds: [rawNode.id],
        },
      ],
    }
  }

  const { polygonContext, geometryContext } = resolveSlabContext(rawNode, nodes)
  let node = rawNode
  if (geometryContext) {
    node = withHostedCutterHoles(node, cutterContextNodes(node, geometryContext))
    if (!node.plateRole && !node.autoFromWalls) {
      node = liftedManualSlab(
        plateLevelContext(geometryContext.parent, geometryContext.resolve).nodes ?? {},
        node,
      )
    }
  }

  const elevation = node.elevation ?? 0.05
  const thickness = node.thickness ?? 0.05
  if (
    !Number.isFinite(elevation) ||
    !Number.isFinite(thickness) ||
    thickness <= DIMENSION_EPSILON
  ) {
    return {
      status: 'blocked',
      object: null,
      diagnostics: [
        {
          severity: 'error',
          code: 'invalid_slab_print_dimensions',
          message: `Slab ${node.id} needs finite elevation and positive thickness for print compilation.`,
          nodeIds: [node.id],
        },
      ],
    }
  }

  const polygon = ensureCounterClockwisePolygon(getRenderableSlabPolygon(node, polygonContext))
  if (isCollapsedPolygon(polygon)) {
    return {
      status: 'blocked',
      object: null,
      diagnostics: [
        {
          severity: 'error',
          code: 'invalid_slab_print_dimensions',
          message: `Slab ${node.id} has a collapsed polygon with no printable area.`,
          nodeIds: [node.id],
        },
      ],
    }
  }

  const doorways = geometryContext
    ? plateDoorwayCuts(node, plateLevelContext(geometryContext.parent, geometryContext.resolve))
    : []
  const rawHoles = doorways.length
    ? [...(node.holes ?? []), ...doorways.map((part) => part.outer)]
    : (node.holes ?? [])
  const mergedHoles = rawHoles.length > 0 ? unionPolygons(rawHoles) : []
  const throughCuts = nodes ? wallThroughCuts(rawNode, nodes) : []

  const regions = buildSlabRegions(polygon, mergedHoles)
  const cutRegions = throughCuts.length
    ? difference(
        regions.map((region) => ({ outer: region.contour, holes: region.holes })),
        union(throughCuts),
      ).map((region) => ({ contour: region.outer, holes: region.holes }))
    : regions

  const bottom = elevation - thickness
  const root = new THREE.Group()
  root.name = 'print-slab-solids'
  root.userData = { pascalId: node.id }

  let partIndex = 0
  for (const region of cutRegions) {
    const geometry = buildRegionGeometry(region.contour, region.holes, bottom, elevation)
    if (!geometry) continue
    const mesh = new THREE.Mesh(geometry)
    mesh.name = `print-slab-solid-${partIndex}`
    mesh.userData = { pascalId: node.id }
    root.add(mesh)
    partIndex += 1
  }

  if (partIndex === 0) {
    return {
      status: 'blocked',
      object: null,
      diagnostics: [
        {
          severity: 'error',
          code: 'invalid_slab_print_dimensions',
          message: `Slab ${node.id} produced no closed printable solid regions.`,
          nodeIds: [node.id],
        },
      ],
    }
  }

  return { status: 'ready', object: root, diagnostics: [] }
}
