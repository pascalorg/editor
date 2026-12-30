import type { AnyNode, MultiPolygon } from '@pascal-app/core'

export type LevelBoundsXZ = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

export function expandBoundsXZ(
  boundsMap: Map<string, LevelBoundsXZ>,
  levelId: string,
  ring: readonly [number, number][],
) {
  let bounds = boundsMap.get(levelId)
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i]
    if (!pt) continue
    const x = pt[0]
    const z = pt[1]
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue
    if (!bounds) {
      bounds = { minX: x, maxX: x, minZ: z, maxZ: z }
      boundsMap.set(levelId, bounds)
    } else {
      if (x < bounds.minX) bounds.minX = x
      if (x > bounds.maxX) bounds.maxX = x
      if (z < bounds.minZ) bounds.minZ = z
      if (z > bounds.maxZ) bounds.maxZ = z
    }
  }
}

export function pushPolygonWithHoles(
  map: Map<string, MultiPolygon>,
  key: string,
  outer: readonly [number, number][],
  holes: readonly (readonly [number, number][])[] = [],
): void {
  let list = map.get(key)
  if (!list) {
    list = []
    map.set(key, list)
  }
  list.push({
    outer: outer as [number, number][],
    holes: holes as [number, number][][],
  })
}

function readFinitePositionXZ(node: AnyNode): readonly [number, number] {
  const pos = (node as { position?: unknown }).position
  if (!Array.isArray(pos) || pos.length < 3) return [0, 0]
  const x = typeof pos[0] === 'number' && Number.isFinite(pos[0]) ? pos[0] : 0
  const z = typeof pos[2] === 'number' && Number.isFinite(pos[2]) ? pos[2] : 0
  return [x, z]
}

function readRotationY(node: AnyNode): number {
  const rot = (node as { rotation?: unknown }).rotation
  if (typeof rot === 'number') return Number.isFinite(rot) ? rot : 0
  if (Array.isArray(rot) && rot.length >= 2) {
    const ry = rot[1]
    return typeof ry === 'number' && Number.isFinite(ry) ? ry : 0
  }
  return 0
}

function transformRingXZ(
  ring: readonly [number, number][],
  px: number,
  pz: number,
  rotY: number,
): [number, number][] {
  if (px === 0 && pz === 0 && rotY === 0) {
    return ring as [number, number][]
  }
  const cos = rotY === 0 ? 1 : Math.cos(rotY)
  const sin = rotY === 0 ? 0 : Math.sin(rotY)
  const out: [number, number][] = new Array(ring.length)
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i]!
    const x = pt[0]
    const z = pt[1]
    out[i] = [x * cos + z * sin + px, -x * sin + z * cos + pz]
  }
  return out
}

export function transformPolygonXZ(
  outer: readonly [number, number][],
  holes: readonly (readonly [number, number][])[],
  node: AnyNode | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
): { outer: [number, number][]; holes: [number, number][][] } {
  let nextOuter = outer as [number, number][]
  let nextHoles = holes as [number, number][][]
  let cur: AnyNode | undefined = node
  let depth = 0
  while (
    cur &&
    cur.type !== 'level' &&
    cur.type !== 'building' &&
    cur.type !== 'site' &&
    depth++ < 16
  ) {
    const [px, pz] = readFinitePositionXZ(cur)
    const rotY = readRotationY(cur)
    if (px !== 0 || pz !== 0 || rotY !== 0) {
      nextOuter = transformRingXZ(nextOuter, px, pz, rotY)
      if (nextHoles.length > 0) {
        nextHoles = nextHoles.map((hole) => transformRingXZ(hole, px, pz, rotY))
      }
    }
    cur = cur.parentId ? nodes[cur.parentId] : undefined
  }
  return { outer: nextOuter, holes: nextHoles }
}
