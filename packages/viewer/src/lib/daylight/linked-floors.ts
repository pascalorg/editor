import { type AnyNode, type AnyNodeId, resolveLinkedLevelPrototype } from '@pascal-app/core'
import { MathUtils, Matrix4, Vector3 } from 'three'
import { documentRoomMatrix } from './document-openings'
import type { RoomInstance } from './rooms'

export type LinkedFloor = RoomInstance & {
  levelIndex: number
  ring: (points: [number, number][]) => [number, number][]
}

/** A level-local ring in world XZ. */
export function transformRing(transform: Matrix4, points: [number, number][]): [number, number][] {
  const point = new Vector3()
  return points.map(([x, z]) => {
    point.set(x, 0, z).applyMatrix4(transform)
    return [point.x, point.z]
  })
}

/** Match the renderer's R_y × mirror in level-local coordinates, including chained links. */
export function linkedFloors(
  nodes: Readonly<Record<string, AnyNode>>,
  levelIndex: ReadonlyMap<string, number>,
) {
  const links = new Map<number, LinkedFloor[]>()
  for (const [linkedLevelId, index] of levelIndex) {
    const level = nodes[linkedLevelId as AnyNodeId]
    if (level?.type !== 'level' || !level.instanceOf) continue
    const source = resolveLinkedLevelPrototype(nodes, level)
    if (!source) continue
    const { prototype, rotationDeg, mirrorAxis } = source
    const from = levelIndex.get(prototype.id)
    if (from === undefined) continue
    const transform = documentRoomMatrix(level, nodes)
      .multiply(new Matrix4().makeRotationY(MathUtils.degToRad(rotationDeg)))
      .multiply(
        new Matrix4().makeScale(mirrorAxis === 'x' ? -1 : 1, 1, mirrorAxis === 'z' ? -1 : 1),
      )
      .multiply(documentRoomMatrix(prototype, nodes).invert())
    const list = links.get(from) ?? []
    list.push({
      linkedLevelId,
      levelIndex: index,
      transform,
      ring: (points) => transformRing(transform, points),
    })
    links.set(from, list)
  }
  return links
}
