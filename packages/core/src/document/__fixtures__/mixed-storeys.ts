import { familyVersionFields } from '../../ingress/family-versions'
import type { AnyNode, AnyNodeId } from '../../schema/types'
import type { SceneSnapshot } from '../../store/history-control'

/** Two rows of furnished rooms sharing partitions, with a central corridor. */
export function mixedStoreys(count: number): SceneSnapshot {
  const nodes: Record<string, AnyNode> = {}
  const add = (type: string, parentId: string | null, data: Record<string, unknown> = {}) => {
    const id = `${type}_${serial++}` as AnyNodeId
    nodes[id] = { object: 'node', type, id, parentId, ...data } as AnyNode
    if (parentId) {
      const parent = nodes[parentId] as { children: string[] }
      ;(parent.children ??= []).push(id)
    }
    return id
  }
  const box = (x: number, z: number, w: number, d: number) => [
    [x, z],
    [x + w, z],
    [x + w, z + d],
    [x, z + d],
  ]
  let serial = 0
  const site = add('site', null, { polygon: { type: 'polygon', points: box(0, -10, 200, 20) } })
  const building = add('building', site)
  const rooms: { level: string; supportSlabId: string; x: number; z: number }[] = []
  for (let i = 0; i < count; i++) {
    const level = add('level', building, { level: i, height: 3.4 })
    const wall = (start: number[], end: number[]) =>
      add('wall', level, {shapeSource:{kind:'native',recipeId:'wall'},containedIn:level,links:[],start, end, children: [], height: 3, thickness: 0.16 })
    const zone = (polygon: number[][], boundaryWallIds: string[] = []) =>
      add('zone', level, {
        name: 'Room',
        polygon,
        spaceRole: 'room',
        autoFromWalls: false,
        hasFloor: false,
        hasCeiling: false,
        ceilingHeight: 3,
        boundaryWallIds,
      })
    const covers = (polygon: number[][], room?: string) => {
      const id = add('slab', level, {
        shapeSource: { kind: 'native', recipeId: 'slab' },
        containedIn: level,
        polygon,
        elevation: 0,
        thickness: 0.2,
        plateRole: room ? 'base' : 'platform',
        zoneIds: room ? [room] : [],
        autoFromWalls: false,
      })
      add('ceiling', level, { polygon, height: 3, autoFromWalls: false })
      return id
    }
    zone(box(0, -1.5, 200, 3))
    for (const s of [-1, 1]) wall([0, s * 1.5], [0, s * 10])
    for (const x of [0, 200]) wall([x, -1.5], [x, 1.5])
    for (let x = 0; x < 200; x += 10) {
      covers(box(x, -1.5, 10, 3))
      for (const s of [-1, 1]) {
        const z = s < 0 ? -10 : 1.5
        const polygon = box(x, z, 10, 8.5)
        const outer = wall([x, s * 10], [x + 10, s * 10])
        const inner = wall([x, s * 1.5], [x + 10, s * 1.5])
        const partition = wall([x + 10, s * 1.5], [x + 10, s * 10])
        add('door', inner, {shapeSource:{kind:'native',recipeId:'door'},containedIn:level,hostedBy:{hostId:inner,surfaceId:'a',cutMode:'through'},wallId: inner, position: [5, 1.05, 0], width: 1, height: 2.1 })
        for (const u of [2.5, 7.5])
          add('window', outer, {shapeSource:{kind:'native',recipeId:'window'},containedIn:level,hostedBy:{hostId:outer,surfaceId:'a',cutMode:'through'},wallId: outer, position: [u, 1.7, 0], width: 1.6, height: 1.4 })
        const supportSlabId = covers(polygon, zone(polygon, [outer, inner, partition]))
        add('column', level, {
          shapeSource: { kind: 'native', recipeId: 'column' },
          containedIn: level,
          supportedBy: { nodeId: supportSlabId },
          position: [x + 9.6, 0, s * 9.6],
          height: 3,
          width: 0.3,
          depth: 0.3,
          crossSection: 'square',
          supportSlabId,
        })
        rooms.push({ level, supportSlabId, x, z })
      }
    }
  }
  const asset = {
    id: 'chair',
    name: 'Chair',
    category: 'chair',
    src: '/chair.glb',
    dimensions: [0.5, 1, 0.5],
  }
  for (let i = 0; i < count * 596; i++) {
    const { level, supportSlabId, x, z } = rooms[i % rooms.length]!
    const slot = Math.floor(i / rooms.length)
    add('item', level, {
      asset,
      position: [x + 1.3 + (slot % 4) * 2.3, 0, z + 1.2 + Math.floor(slot / 4) * 1.8],
      rotation: [0, (i % 2) * Math.PI, 0],
      children: [],
      supportSlabId,
    })
  }
  return {
    ...familyVersionFields(),
    nodes,
    rootNodeIds: [site],
    collections: {},
    materials: {},
    installedPlugins: [],
  }
}
