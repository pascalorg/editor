import {
  RAMP_SLOT_COLORS,
  type RampNode,
  rampOffsetPoint,
  rampSlots,
  rampStations,
} from '@pascal-app/core'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { BufferGeometry, Float32BufferAttribute } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'

const RETAINING_WIDTH = 0.2

type Station = ReturnType<typeof rampStations>[number]
type Point3 = [number, number, number]
type UV = [number, number]
type Row = { left: Point3; right: Point3; distance: number }
type RibbonWriter = ReturnType<typeof ribbonWriter>

function ribbonWriter() {
  const positions: number[] = []
  const uvs: number[] = []
  const quad = (points: [Point3, Point3, Point3, Point3], texture: [UV, UV, UV, UV]) => {
    for (const index of [0, 1, 2, 0, 2, 3]) {
      const point = points[index]
      const uv = texture[index]
      if (point && uv) {
        positions.push(...point)
        uvs.push(...uv)
      }
    }
  }
  return { positions, uvs, quad }
}

function ribbonRows(stations: Station[], width: number): Row[] {
  let distance = 0
  return stations.map((station, index): Row => {
    const previous = stations[index - 1]
    if (previous)
      distance += Math.hypot(station.distance - previous.distance, station.height - previous.height)
    const [x, z] = station.point
    const [tx, tz] = station.tangent
    return {
      left: [x - (tz * width) / 2, station.height, z + (tx * width) / 2],
      right: [x + (tz * width) / 2, station.height, z - (tx * width) / 2],
      distance,
    }
  })
}

function writeRibbonTop(rows: Row[], width: number, writer: RibbonWriter) {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]
    const b = rows[i]
    if (!a || !b) continue
    // Forward along the left edge, then across to the right: upward-facing in XZ.
    writer.quad(
      [a.left, b.left, b.right, a.right],
      [
        [a.distance, 0],
        [b.distance, 0],
        [b.distance, width],
        [a.distance, width],
      ],
    )
  }
}

function writeRibbonEdges(rows: Row[], width: number, thickness: number, writer: RibbonWriter) {
  const bottom = (point: Point3): Point3 => [point[0], point[1] - thickness, point[2]]
  const length3 = (a: Point3, b: Point3) => Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
  let leftDistance = 0
  let rightDistance = 0
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]
    const b = rows[i]
    if (!a || !b) continue
    const nextLeft = leftDistance + length3(a.left, b.left)
    const nextRight = rightDistance + length3(a.right, b.right)
    writer.quad(
      [bottom(a.left), bottom(a.right), bottom(b.right), bottom(b.left)],
      [
        [a.distance, 0],
        [a.distance, width],
        [b.distance, width],
        [b.distance, 0],
      ],
    )
    writer.quad(
      [a.left, bottom(a.left), bottom(b.left), b.left],
      [
        [leftDistance, 0],
        [leftDistance, thickness],
        [nextLeft, thickness],
        [nextLeft, 0],
      ],
    )
    writer.quad(
      [a.right, b.right, bottom(b.right), bottom(a.right)],
      [
        [rightDistance, 0],
        [nextRight, 0],
        [nextRight, thickness],
        [rightDistance, thickness],
      ],
    )
    leftDistance = nextLeft
    rightDistance = nextRight
  }
  const first = rows[0]
  const last = rows.at(-1)
  if (!first || !last) return
  writer.quad(
    [first.left, first.right, bottom(first.right), bottom(first.left)],
    [
      [0, 0],
      [width, 0],
      [width, thickness],
      [0, thickness],
    ],
  )
  writer.quad(
    [last.left, bottom(last.left), bottom(last.right), last.right],
    [
      [0, 0],
      [0, thickness],
      [width, thickness],
      [width, 0],
    ],
  )
}

/** Separate faces keep top and solid edges crisp; each UV unit is one metre. */
function solidRibbon(stations: Station[], width: number, thickness: number): BufferGeometry {
  const geometry = new BufferGeometry()
  if (stations.length < 2) return geometry
  const rows = ribbonRows(stations, width)
  const writer = ribbonWriter()
  writeRibbonTop(rows, width, writer)
  const edgeStart = writer.positions.length / 3
  writeRibbonEdges(rows, width, thickness, writer)
  geometry.addGroup(0, edgeStart, 0)
  geometry.addGroup(edgeStart, writer.positions.length / 3 - edgeStart, 1)
  geometry.setAttribute('position', new Float32BufferAttribute(writer.positions, 3))
  geometry.setAttribute('uv', new Float32BufferAttribute(writer.uvs, 2))
  geometry.setAttribute('uv2', new Float32BufferAttribute(writer.uvs, 2))
  geometry.computeVertexNormals()
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

/** Site-local positions, absolute Site-local top Y, thickness down. */
export function buildRampRibbonGeometry(node: RampNode): BufferGeometry {
  return solidRibbon(rampStations(node), node.width, node.thickness)
}

function rampMaterialSlots(node: RampNode): MaterialSlotDescriptor[] {
  return rampSlots().map(({ slotId }) => ({
    slotId,
    materialRef: node.slots?.[slotId],
    surfaceRole: 'floor',
    shader: 'standard',
    default: {
      color: RAMP_SLOT_COLORS[slotId as keyof typeof RAMP_SLOT_COLORS],
      roughness: 0.85,
      metalness: 0,
    },
  }))
}

/** The roadway and, past its edges, the sides that retain the cut above it down to its underside. */
function rampSolids(node: RampNode): { name: string; slotId: string; geometry: BufferGeometry }[] {
  const stations = rampStations(node)
  const { retainingHeight, thickness, width } = node
  const ribbon = solidRibbon(stations, width, thickness)
  const solids = ribbon.groups.map(({ start, count }, index) => {
    const slotId = index === 0 ? 'surface' : 'edge'
    const geometry = new BufferGeometry()
    for (const [name, attribute] of Object.entries(ribbon.attributes)) {
      const size = attribute.itemSize
      geometry.setAttribute(
        name,
        new Float32BufferAttribute(
          attribute.array.slice(start * size, (start + count) * size),
          size,
        ),
      )
    }
    return { name: `ramp-${slotId}`, slotId, geometry }
  })
  ribbon.dispose()
  if (retainingHeight <= 0) return solids
  const sides = [-1, 1].map((side) => {
    const offset = side * (width / 2 + RETAINING_WIDTH / 2)
    const top = stations.map((station) => ({
      ...station,
      height: station.height + retainingHeight,
      point: rampOffsetPoint(station, offset),
    }))
    return {
      name: side > 0 ? 'ramp-retaining-left' : 'ramp-retaining-right',
      slotId: 'retaining',
      geometry: solidRibbon(top, RETAINING_WIDTH, retainingHeight + thickness),
    }
  })
  return [...solids, ...sides]
}

export const buildPlainRampGeometry: PlainGeometryBuilder<RampNode> = (input) => {
  let solids: ReturnType<typeof rampSolids> = []
  try {
    solids = rampSolids(input.node)
  } catch (error) {
    // A centreline that is refused now can be in a saved scene: it has no shape, and coherence says why.
    if (!isAgentRefusal(error)) throw error
  }
  const parts = solids.map(({ name, slotId, geometry }): PlainMeshPart => {
    const part: PlainMeshPart = {
      ...copyPlainMeshPart(geometry, name, slotId),
      name,
      surfaceRole: 'floor',
      castShadow: true,
      receiveShadow: true,
    }
    geometry.dispose()
    return { ...part, bufferHash: geometryBufferHash(part) }
  })
  return {
    parts,
    materialSlots: rampMaterialSlots(input.node),
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'ramp',
      builderVersion: 1,
      detail: input.detail,
      geometry: parts.map(({ materialSlot, bufferHash }) => [materialSlot, bufferHash!]),
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
