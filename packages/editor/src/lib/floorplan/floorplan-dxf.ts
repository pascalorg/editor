import {
  area,
  containsPoint,
  difference,
  distanceToBoundary,
  type FloorplanGeometry,
  type FloorplanPoint,
  intersection,
  type Ring,
  readFloorplanGeometryMetadata,
} from '@pascal-app/core'
import { type DxfEntity, type DxfVertex, writeDxf } from './dxf-document'
import { type PathOutline, readSvgPathOutlines } from './svg-path-vertices'

export type FloorplanDxfEntry = {
  id: string
  /** The node this one is mounted in: its openings are cut out of that node's polygons, rects and lines. */
  hostId?: string
  layer: string
  model: FloorplanGeometry
}

type ShapeGeometry = Extract<
  FloorplanGeometry,
  { kind: 'path' | 'polygon' | 'polyline' | 'rect' | 'circle' | 'line' }
>
type Placement = { cos: number; sin: number; x: number; y: number }
type PlacedShape = { geometry: ShapeGeometry; placement: Placement }

const PLAN_ORIGIN: Placement = { cos: 1, sin: 0, x: 0, y: 0 }
/** Below this a fill is a tint behind the linework (a door's swept area), not an object. */
const MIN_FILL_OPACITY = 0.25
/** Clipping rounds to 0.1 mm: an edge this close to the host's face lies on it. */
const ON_FACE_M = 2e-4
const FACE_OVERCUT_M = 1e-3
/** A post or panel that merely touches an opening overlaps it by rounding only. */
const MIN_CUT_AREA_M2 = 1e-4

/**
 * Plan linework as DXF, at 1:1 in metres. Fills, hatches and pointer targets
 * have no linework; images cannot be embedded and are counted instead.
 */
export function renderFloorplanGeometryToDxf(entries: readonly FloorplanDxfEntry[]): {
  dxf: string
  skippedImages: number
} {
  let skippedImages = 0
  const drawn = entries.map((entry) => {
    const { shapes, images } = placeShapes(entry.model, PLAN_ORIGIN)
    skippedImages += images
    return { entry, shapes: shapes.filter(({ geometry }) => isDrawn(geometry)) }
  })

  const cutouts = new Map<string, Ring[]>()
  for (const { entry, shapes } of drawn) {
    if (!entry.hostId) continue
    const rings = shapes.flatMap(({ geometry, placement }) =>
      geometry.kind === 'polygon' && readFloorplanGeometryMetadata(geometry).hostCutout
        ? [geometry.points.map((point) => place(point, placement))]
        : [],
    )
    if (rings.length > 0) {
      cutouts.set(entry.hostId, [...(cutouts.get(entry.hostId) ?? []), ...rings])
    }
  }

  const entities = drawn.flatMap(({ entry, shapes }) => {
    const layer = layerName(entry.layer)
    const openings = cutouts.get(entry.id) ?? []
    return shapes.flatMap((shape) => shapeEntities(shape, layer, openings))
  })
  return { dxf: writeDxf(entities), skippedImages }
}

function placeShapes(
  geometry: FloorplanGeometry,
  placement: Placement,
): { shapes: PlacedShape[]; images: number } {
  switch (geometry.kind) {
    case 'group': {
      const [x, y] = place(geometry.transform?.translate ?? [0, 0], placement)
      const angle = geometry.transform?.rotate ?? 0
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const inner = {
        cos: placement.cos * cos - placement.sin * sin,
        sin: placement.sin * cos + placement.cos * sin,
        x,
        y,
      }
      const children = geometry.children.map((child) => placeShapes(child, inner))
      return {
        shapes: children.flatMap((child) => child.shapes),
        images: children.reduce((sum, child) => sum + child.images, 0),
      }
    }
    case 'image':
      return { shapes: [], images: 1 }
    case 'path':
    case 'polygon':
    case 'polyline':
    case 'rect':
    case 'circle':
    case 'line':
      return { shapes: [{ geometry, placement }], images: 0 }
    default:
      return { shapes: [], images: 0 }
  }
}

function shapeEntities(
  { geometry, placement }: PlacedShape,
  layer: string,
  openings: readonly Ring[],
): DxfEntity[] {
  const style = { layer, dashed: !!geometry.strokeDasharray }
  const vertex = (point: FloorplanPoint, sweep = 0): DxfVertex => {
    const [x, y] = place(point, placement)
    // Plan Y runs down the page and DXF Y runs up, which also reverses arcs.
    return { x, y: -y, bulge: -Math.tan(sweep / 4) }
  }

  if (geometry.kind === 'line') {
    const start = place([geometry.x1, geometry.y1], placement)
    const end = place([geometry.x2, geometry.y2], placement)
    return cutSegment(start, end, openings).map(([from, to]) => ({
      ...style,
      kind: 'line',
      start: { x: from![0], y: -from![1] },
      end: { x: to![0], y: -to![1] },
    }))
  }
  if (geometry.kind === 'circle') {
    const center = vertex([geometry.cx, geometry.cy])
    return geometry.r > 0 ? [{ ...style, kind: 'circle', center, radius: geometry.r }] : []
  }
  if ((geometry.kind === 'polygon' || geometry.kind === 'rect') && openings.length > 0) {
    const corners =
      geometry.kind === 'rect' ? rectVertices(geometry).map(({ point }) => point) : geometry.points
    const outline = corners.map((point) => place(point, placement))
    const cuts = openings
      .filter((ring) => area(intersection(outline, ring)) > MIN_CUT_AREA_M2)
      .map((ring) => ({ outer: overcutFaces(ring, outline), holes: [] }))
    // A clip that fails must not pass for a wall that is not there.
    const remaining = difference(outline, cuts, { throwOnError: true })
    return remaining
      .flatMap(({ outer, holes }) => [outer, ...holes])
      .map((ring) => ({
        ...style,
        kind: 'polyline',
        closed: true,
        vertices: ring.map(([x, y]) => ({ x, y: -y })),
      }))
  }
  return shapeOutlines(geometry).flatMap(({ vertices, closed }) => {
    const chain = vertices.filter(({ point, sweep }, index) => {
      const next = vertices[index + 1] ?? (closed ? vertices[0] : undefined)
      return sweep || !next || point[0] !== next.point[0] || point[1] !== next.point[1]
    })
    return chain.length < 2
      ? []
      : [
          {
            ...style,
            kind: 'polyline' as const,
            closed,
            vertices: chain.map(({ point, sweep }) => vertex(point, sweep)),
          },
        ]
  })
}

function shapeOutlines(
  geometry: Extract<ShapeGeometry, { kind: 'path' | 'polygon' | 'polyline' | 'rect' }>,
): PathOutline[] {
  switch (geometry.kind) {
    case 'path':
      return readSvgPathOutlines(geometry.d)
    case 'rect':
      return [{ vertices: rectVertices(geometry), closed: true }]
    default:
      return [
        {
          vertices: geometry.points.map((point) => ({ point })),
          closed: geometry.kind === 'polygon',
        },
      ]
  }
}

function rectVertices({
  x,
  y,
  width,
  height,
  rx,
  ry,
}: Extract<ShapeGeometry, { kind: 'rect' }>): PathOutline['vertices'] {
  const right = x + width
  const bottom = y + height
  const radius = Math.min(Math.max(rx ?? 0, ry ?? 0), width / 2, height / 2)
  if (radius <= 0) {
    return [
      { point: [x, y] },
      { point: [right, y] },
      { point: [right, bottom] },
      { point: [x, bottom] },
    ]
  }
  const sweep = Math.PI / 2
  return [
    { point: [x + radius, y] },
    { point: [right - radius, y], sweep },
    { point: [right, y + radius] },
    { point: [right, bottom - radius], sweep },
    { point: [right - radius, bottom] },
    { point: [x + radius, bottom], sweep },
    { point: [x, bottom - radius] },
    { point: [x, y + radius], sweep },
  ]
}

/** The parts of a segment outside every opening. */
function cutSegment(
  start: [number, number],
  end: [number, number],
  openings: readonly Ring[],
): [number, number][][] {
  if (openings.length === 0) return [[start, end]]
  const [dx, dy] = [end[0] - start[0], end[1] - start[1]]
  const at = (t: number): [number, number] => [start[0] + dx * t, start[1] + dy * t]
  const crossings = openings.flatMap((ring) =>
    ring.flatMap(([ax, ay], index) => {
      const [bx, by] = ring[(index + 1) % ring.length]!
      const cross = dx * (by - ay) - dy * (bx - ax)
      if (cross === 0) return []
      const t = ((ax - start[0]) * (by - ay) - (ay - start[1]) * (bx - ax)) / cross
      const u = ((ax - start[0]) * dy - (ay - start[1]) * dx) / cross
      return t > 0 && t < 1 && u >= 0 && u <= 1 ? [t] : []
    }),
  )
  const stops = [0, ...crossings.sort((a, b) => a - b), 1]
  const holes = openings.map((outer) => ({ outer, holes: [] }))
  return stops.slice(1).flatMap((stop, index) => {
    const from = stops[index]!
    const visible =
      (stop - from) * Math.hypot(dx, dy) > ON_FACE_M && !containsPoint(holes, at((from + stop) / 2))
    return visible ? [[at(from), at(stop)]] : []
  })
}

/** Push the edges lying on the host's face past it, so rounding cannot leave a sliver across the gap. */
function overcutFaces(ring: Ring, outline: Ring): Ring {
  const [cx, cy] = centroid(ring)
  const body = [{ outer: outline, holes: [] }]
  return ring.map((point, index) => {
    const moved: [number, number] = [...point]
    for (const neighbour of [ring.at(index - 1)!, ring[(index + 1) % ring.length]!]) {
      const middle: [number, number] = [
        (point[0] + neighbour[0]) / 2,
        (point[1] + neighbour[1]) / 2,
      ]
      const length = Math.hypot(neighbour[0] - point[0], neighbour[1] - point[1])
      if (length === 0 || distanceToBoundary(body, middle) > ON_FACE_M) continue
      const normal = [(neighbour[1] - point[1]) / length, (point[0] - neighbour[0]) / length]
      const outward =
        normal[0]! * (middle[0] - cx) + normal[1]! * (middle[1] - cy) >= 0
          ? FACE_OVERCUT_M
          : -FACE_OVERCUT_M
      moved[0] += normal[0]! * outward
      moved[1] += normal[1]! * outward
    }
    return moved
  })
}

function centroid(ring: Ring): [number, number] {
  const sum = ring.reduce(([sx, sy], [x, y]) => [sx + x, sy + y], [0, 0])
  return [sum[0]! / ring.length, sum[1]! / ring.length]
}

function place([x, y]: FloorplanPoint, { cos, sin, x: dx, y: dy }: Placement): [number, number] {
  return [dx + x * cos - y * sin, dy + x * sin + y * cos]
}

function isDrawn(geometry: ShapeGeometry): boolean {
  const opacity = geometry.opacity ?? 1
  const stroke = paintOpacity(geometry.stroke) * (geometry.strokeOpacity ?? 1) * opacity
  const fill = paintOpacity(geometry.fill) * (geometry.fillOpacity ?? 1) * opacity
  // White without an outline is a mask over what lies below, not linework.
  return stroke > 0 || (fill >= MIN_FILL_OPACITY && !isWhite(geometry.fill))
}

function paintOpacity(paint: string | undefined): number {
  const value = paint?.trim().toLowerCase()
  if (!value || value === 'none' || value === 'transparent' || value.startsWith('url(')) return 0
  const alpha = /^(?:rgba|hsla)\(.*,\s*([\d.]+)\s*\)$/.exec(value)
  return alpha ? Number(alpha[1]) : 1
}

function isWhite(paint: string | undefined): boolean {
  return /^(?:#fff|#ffffff|white)$/i.test(paint ?? '')
}

function layerName(name: string): string {
  return name.replace(/[<>/\\":;?*|=,`]/g, '_')
}
