import { BuildingNode, LevelNode, registerNode, useScene, WallNode } from '@pascal-app/core'
import { wallDefinition } from '@pascal-app/nodes'
import { buildFloorplanEntryGeometry } from '../../packages/editor/src/components/editor-2d/renderers/floorplan-registry-layer'

registerNode(wallDefinition)
const building = BuildingNode.parse({ id: 'building_bench' })
const levels = [0, 1].map((level) =>
  LevelNode.parse({ id: `level_bench${level}`, parentId: building.id, level, height: 3 }),
)
building.children = levels.map((n) => n.id)
const wall = WallNode.parse({
  id: 'wall_bench',
  parentId: levels[0]!.id,
  start: [0, 0],
  end: [5, 0],
  height: 6,
  top: { target: levels[1]!.id, feature: 'top', offset: 0, value: 6 },
})
levels[0]!.children = [wall.id]
const template = WallNode.parse({ start: [100, 100], end: [101, 100] })
const others = Array.from({ length: 20_000 }, (_, i) => ({
  ...template,
  id: `wall_other${i}` as const,
}))
useScene.setState({
  nodes: Object.fromEntries([building, ...levels, wall, ...others].map((n) => [n.id, n])),
  rootNodeIds: [building.id, ...others.map((n) => n.id)],
})
for (const mode of ['drag', 'commit'] as const) {
  const samples: number[] = []
  const geometryCache = new Map(),
    levelDataCache = new Map()
  const levelNodeIdsByType = new Map([['wall', [wall.id]]])
  for (let tick = 0; tick < 35; tick++) {
    const started = performance.now()
    const override = { end: [5 + tick / 100, 0] as [number, number] }
    if (mode === 'commit')
      useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
        tx.updateNode(wall.id, override),
      )
    const nodes = useScene.document.retainedView().nodes
    const liveOverrides = mode === 'drag' ? new Map([[wall.id, override]]) : new Map()
    buildFloorplanEntryGeometry({
      automaticDimensions: false,
      planLevelId: levels[1]!.id,
      ctxOverrides: undefined,
      geometryCache,
      highlighted: false,
      hovered: false,
      interactiveElevators: undefined,
      levelDataCache,
      levelNodeIdsByType,
      live: undefined,
      liveOverride: liveOverrides.get(wall.id),
      liveOverrides,
      moving: mode === 'drag',
      node: nodes[wall.id]!,
      nodeId: wall.id,
      nodes,
      palette: undefined,
      selected: false,
      siblingEpoch: tick,
      unit: 'metric',
      metricNotation: 'meters',
      visibilityRootId: undefined,
    })
    if (tick >= 5) samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      mode,
      sceneNodes: others.length + 4,
      meanMs: samples.reduce((a, b) => a + b, 0) / samples.length,
      p50Ms: samples[15],
      p95Ms: samples[28],
    }),
  )
}
