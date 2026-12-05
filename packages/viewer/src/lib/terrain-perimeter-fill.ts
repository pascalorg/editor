import { BufferGeometry, Float32BufferAttribute, ShapeUtils, Vector2 } from 'three'
import { ensureRenderableGeometryAttributes } from './csg-utils'

export type TerrainPerimeterPoint = { x: number; z: number }

export function buildTerrainPerimeterFillGeometry(
  points: readonly TerrainPerimeterPoint[],
  bottomY: readonly number[],
  topY: number | readonly number[],
  epsilon = 1e-6,
): BufferGeometry | null {
  if (points.length < 3 || bottomY.length !== points.length) return null
  if (typeof topY !== 'number' && topY.length !== points.length) return null
  const topAt = (index: number) => (typeof topY === 'number' ? topY : topY[index]!)
  if (bottomY.every((y, index) => y >= topAt(index) - epsilon)) return null

  let signedArea = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]!
    const b = points[(index + 1) % points.length]!
    signedArea += a.x * b.z - b.x * a.z
  }
  const counterClockwise = signedArea > 0
  const positions: number[] = []
  const uvs: number[] = []
  const push = (point: TerrainPerimeterPoint, y: number, u = point.x, v = point.z) => {
    positions.push(point.x, y, point.z)
    uvs.push(u, v)
  }

  let perimeter = 0
  for (let index = 0; index < points.length; index += 1) {
    const next = (index + 1) % points.length
    const a = points[index]!
    const b = points[next]!
    const aTop = topAt(index)
    const bTop = topAt(next)
    const ay = Math.min(bottomY[index]!, aTop)
    const by = Math.min(bottomY[next]!, bTop)
    const length = Math.hypot(b.x - a.x, b.z - a.z)
    const ua = perimeter
    perimeter += length
    const ub = perimeter
    if (length < epsilon || (ay >= aTop - epsilon && by >= bTop - epsilon)) continue
    if (counterClockwise) {
      push(a, aTop, ua, aTop)
      push(b, by, ub, by)
      push(a, ay, ua, ay)
      push(a, aTop, ua, aTop)
      push(b, bTop, ub, bTop)
      push(b, by, ub, by)
    } else {
      push(a, aTop, ua, aTop)
      push(a, ay, ua, ay)
      push(b, by, ub, by)
      push(a, aTop, ua, aTop)
      push(b, by, ub, by)
      push(b, bTop, ub, bTop)
    }
  }

  const faces = ShapeUtils.triangulateShape(
    points.map((point) => new Vector2(point.x, point.z)),
    [],
  )
  for (const face of faces) {
    const [ia, ib, ic] = face
    if (ia == null || ib == null || ic == null) continue
    if (
      bottomY[ia]! >= topAt(ia) - epsilon &&
      bottomY[ib]! >= topAt(ib) - epsilon &&
      bottomY[ic]! >= topAt(ic) - epsilon
    ) {
      continue
    }
    const a = points[ia]!
    const b = points[ib]!
    const c = points[ic]!
    const capYa = Math.min(bottomY[ia]!, topAt(ia))
    const capYb = Math.min(bottomY[ib]!, topAt(ib))
    const capYc = Math.min(bottomY[ic]!, topAt(ic))
    const cross = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)
    push(a, capYa)
    if (cross >= 0) {
      push(b, capYb)
      push(c, capYc)
    } else {
      push(c, capYc)
      push(b, capYb)
    }
  }

  if (positions.length === 0) return null
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2))
  geometry.computeVertexNormals()
  ensureRenderableGeometryAttributes(geometry)
  return geometry
}
