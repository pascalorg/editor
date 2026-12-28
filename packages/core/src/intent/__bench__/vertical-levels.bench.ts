import { SceneDocument } from '../../document/scene-document'
import { FAMILY_VERSIONS } from '../../ingress/family-versions'
import { BuildingNode, LevelNode, WallNode } from '../../schema'
import { verticalLevelIndexes } from '../level-index'

const meta = { origin: 'local', history: 'ignore' } as const
for (const count of [10_000, 50_000]) {
  for (const bound of [0, 100]) {
    const building = BuildingNode.parse({})
    const levels = [0, 1, 2].map((level) =>
      LevelNode.parse({ parentId: building.id, level, height: 3 }),
    )
    building.children = levels.map((level) => level.id)
    const template = WallNode.parse({ start: [0, 0], end: [1, 0], height: 3 })
    const walls = Array.from({ length: count }, (_, i) => ({
      ...template,
      id: `wall_bench_${i}` as const,
      ...(i < bound
        ? {
            parentId: levels[0]!.id,
            start: [i * 2, 0] as [number, number],
            end: [i * 2 + 1, 0] as [number, number],
            top: { target: levels[2]!.id, feature: 'top' as const, offset: 0, value: 9 },
            height: 9,
          }
        : {}),
    }))
    levels[0]!.children = walls.slice(0, bound).map((wall) => wall.id)
    const nodes = Object.fromEntries([building, ...levels, ...walls].map((node) => [node.id, node]))
    const document = new SceneDocument({
      familyVersions: FAMILY_VERSIONS,
      nodes,
      rootNodeIds: [building.id, ...walls.slice(bound).map((wall) => wall.id)],
      collections: {},
      materials: {},
      installedPlugins: [],
    })
    verticalLevelIndexes(document.retainedView().nodes)
    for (const kind of ['unrelated', 'level', 'wall'] as const) {
      const samples: number[] = []
      const enumerations = document.diagnostics.nodeEnumerations
      for (let i = 0; i < 120; i++) {
        const started = performance.now()
        document.transact(meta, (tx) => {
          if (kind === 'level') tx.updateNode(levels[1]!.id, { height: i % 2 ? 3 : 3.1 })
          else if (kind === 'wall' && bound)
            tx.updateNode(walls[0]!.id, {
              top: { target: levels[2]!.id, feature: 'top', offset: i % 2 ? 0 : 0.1 },
            })
          else tx.updateNode(walls.at(-1)!.id, { name: `edit ${i}` })
        })
        verticalLevelIndexes(document.retainedView().nodes)
        if (i >= 20) samples.push(performance.now() - started)
      }
      samples.sort((a, b) => a - b)
      if (document.diagnostics.nodeEnumerations !== enumerations)
        throw new Error('Per-commit scene enumeration')
      console.log(
        JSON.stringify({
          nodes: count,
          boundWalls: bound,
          edit: kind,
          meanMs: samples.reduce((a, b) => a + b, 0) / samples.length,
          p50Ms: samples[50],
          p95Ms: samples[95],
          sceneEnumerations: 0,
        }),
      )
    }
    document.dispose()
  }
}
