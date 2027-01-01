import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  DoorNode,
  LevelNode,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Reference uses the live built-in host capabilities.
import { builtinPlugin } from '@pascal-app/nodes'
// biome-ignore lint/style/noRestrictedImports: Parity uses the same public builders as the host.
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { Vector3 } from 'three'
import { parityScene } from './__tests__/parity'
import type { CachedDoorEntry } from './room-build-cache'
import { liveRoomScene } from './room-scene'
import { RoomLighting } from './rooms'

const DOOR = 'door_shared'

/** One room with a door out, on a storey that the next one repeats turned and mirrored. */
function linkedStoreys() {
  const building = BuildingNode.parse({ id: 'building_links', children: ['level_a', 'level_b'] })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id, height: 3 })
  const linked = LevelNode.parse({
    id: 'level_b',
    parentId: building.id,
    level: 1,
    instanceOf: { prototypeLevelId: level.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  const polygon = [
    [0, 0],
    [8, 0],
    [8, 6],
    [0, 6],
  ] as [number, number][]
  const walls = polygon.map((start, i) =>
    WallNode.parse({
      id: `wall_links_${i}`,
      parentId: level.id,
      start,
      end: polygon[(i + 1) % 4],
      height: 3,
    }),
  )
  const door = DoorNode.parse({
    id: DOOR,
    parentId: walls[0]!.id,
    position: [2, 1.05, 0],
    width: 1,
    height: 2.1,
  })
  walls[0]!.children.push(door.id)
  const zone = ZoneNode.parse({ id: 'zone_links', name: 'Room', parentId: level.id, polygon })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_links',
    parentId: level.id,
    polygon,
    height: 3,
  })
  level.children = [...walls.map(({ id }) => id), zone.id, ceiling.id]
  return Object.fromEntries(
    [building, level, linked, ...walls, door, zone, ceiling].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
}

test('a door on a repeated storey is one door for each storey, under one switch', () => {
  const nodes = linkedStoreys()
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  const lighting = new RoomLighting()
  const build = () => {
    const job = lighting.prepare(liveRoomScene(true)!)
    while (!job.advance(8)) {}
    job.commit()
    return [
      ...(lighting as unknown as { doorCache: Map<string, CachedDoorEntry> }).doorCache.values(),
    ]
  }
  const portals = () => lighting.portals.filter(({ doorId }) => doorId === DOOR)
  try {
    const first = build()
    expect(first.map(({ id }) => id)).toEqual([DOOR, DOOR])
    // Turned and mirrored, the plan of the storey above swaps x and z.
    const places = [
      scene.objects.get('level_a')!.localToWorld(new Vector3(2, 1.05, 0)),
      scene.objects.get('level_b')!.localToWorld(new Vector3(0, 1.05, 2)),
    ]
    places.forEach((place, i) => {
      const { box } = first[i]!
      expect(box.containsPoint(place)).toBe(true)
      expect(box.containsPoint(places[1 - i]!)).toBe(false)
    })
    expect(portals().map(({ room }) => room)).toEqual([0, 1])

    const again = build()
    again.forEach((entry, i) => {
      expect(entry).toBe(first[i]!)
    })
    expect(lighting.reusedRooms).toBe(2)
    expect(lighting.testedOpeningTiles).toBe(0)
    expect(portals().map(({ room }) => room)).toEqual([0, 1])

    for (const gain of [0, 1]) {
      lighting.updateDoors(() => gain)
      expect(portals().map((portal) => portal.gain)).toEqual([gain, gain])
    }

    // An edit of the door reaches both.
    useScene.getState().updateNode(DOOR, { width: 2 })
    const wider = build()
    const width = ({ box }: CachedDoorEntry) => {
      const size = box.getSize(new Vector3())
      return Math.max(size.x, size.z)
    }
    expect(wider.map((entry, i) => width(entry) - width(first[i]!) > 0.9)).toEqual([true, true])
    expect(lighting.testedOpeningTiles).toBeGreaterThan(0)
  } finally {
    lighting.dispose()
    scene.dispose()
  }
})
