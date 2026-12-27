import { initializeWallLayout, BuildingNode, DoorNode, LevelNode, SlabNode, WallNode, WindowNode, SceneDocument,
} from '@pascal-app/core'

export function multiLevelWallFixture() {
  const building = BuildingNode.parse({ id: 'building_multi' })
  const levels = [0, 1, 2].map((level) => LevelNode.parse({ id: `level_multi${level}`, parentId: building.id, level, height: 3 }))
  const polygon: [number, number][] = [[0, 0], [6, 0], [6, 6], [0, 6]]
  const slabs = levels.map((level, i) => SlabNode.parse({ id: `slab_multi${i}`, parentId: level.id, polygon, elevation: 0, thickness: 0.2 }))
  const walls = polygon.map((start, i) => WallNode.parse({
    id: `wall_multi${i}`, parentId: levels[0]!.id, start, end: polygon[(i + 1) % 4],
    thickness: 0.2, supportSlabId: slabs[0]!.id,
    top: { target: levels[2]!.id, feature: 'top', offset: 0 },
  }))
  const openings = [1, 2].flatMap((i) => [
    DoorNode.parse({ id: `door_multi${i}`, parentId: walls[0]!.id, position: [2, i * 3 + 1, 0], width: 0.9, height: 2 }),
    WindowNode.parse({ id: `window_multi${i}`, parentId: walls[2]!.id, position: [2, i * 3 + 1.6, 0], width: 1, height: 1.2 }),
  ])
  initializeWallLayout([...walls,...openings])
  const doc = new SceneDocument()
  doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.createNodes([building, ...levels, ...slabs, ...walls, ...openings].map((node) => ({ node }))))
  doc.history.clear()
  return { doc, building, levels, slabs, walls, openings }
}
