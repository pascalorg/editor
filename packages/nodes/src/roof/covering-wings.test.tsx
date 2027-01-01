import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DormerNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { RoofSystem, useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import type { Mesh } from 'three'
import { builtinPlugin } from '../index'
import { RoofRenderer } from './renderer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
let renderer: Awaited<ReturnType<typeof create>> | undefined
let restoreRegistry: () => void
let oldScene: ReturnType<typeof useScene.getState>
let oldViewer: ReturnType<typeof useViewer.getState>
beforeEach(() => {
  oldScene = useScene.getState()
  oldViewer = useViewer.getState()
  restoreRegistry = nodeRegistry._snapshot()
  for (const definition of builtinPlugin.nodes ?? []) registerNode(definition)
})
afterEach(async () => {
  await renderer?.unmount()
  renderer = undefined
  restoreRegistry()
  useScene.setState(oldScene)
  useViewer.setState(oldViewer)
  sceneRegistry.clear()
})

// Two crossing wings, one with a dormer, beside a second roof on the same level.
async function draw(covering: Record<string, unknown>) {
  const segment = (id: string, parentId: string, options: Record<string, unknown>) =>
    RoofSegmentNode.parse({ id, parentId, pitch: 45, wallHeight: 2, ...options })
  const top = { topMaterialPreset: '#6f7880', covering }
  const wings = RoofNode.parse({
    id: 'roof_wings',
    parentId: 'level_wings',
    children: ['rseg_long', 'rseg_cross'],
    ...top,
  })
  const annex = RoofNode.parse({
    id: 'roof_annex',
    parentId: 'level_wings',
    children: ['rseg_annex'],
    position: [12, 0, 0],
    ...top,
  })
  const nodes: AnyNode[] = [
    LevelNode.parse({ id: 'level_wings', children: [wings.id, annex.id] }),
    wings,
    annex,
    segment('rseg_long', wings.id, {
      roofType: 'gable',
      width: 12,
      depth: 6,
      children: ['dormer_wings'],
    }),
    segment('rseg_cross', wings.id, {
      roofType: 'hip',
      width: 8,
      depth: 4,
      position: [0, 0, 3],
      rotation: Math.PI / 2,
    }),
    segment('rseg_annex', annex.id, { roofType: 'hip', width: 5, depth: 4 }),
    DormerNode.parse({
      id: 'dormer_wings',
      parentId: 'rseg_long',
      roofSegmentId: 'rseg_long',
      position: [-4, 0, 1.5],
    }),
  ]
  useScene
    .getState()
    .setScene(
      Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
      ['level_wings' as AnyNodeId],
      { installedPlugins: [], hasExplicitPluginInstallState: false },
    )
  useViewer.setState({ wallMode: 'up', levelMode: 'stacked', nodesRevealing: [] })
  renderer = await create(
    <>
      <RoofRenderer node={wings} />
      <RoofRenderer node={annex} />
      <RoofSystem />
    </>,
    { camera: { position: [0, 8, 6] } },
  )
  const shell = (id: string) =>
    sceneRegistry.nodes.get(id)?.getObjectByName('merged-roof') as Mesh | undefined
  for (let i = 0; i < 20; i++) {
    await act(async () => {
      await renderer!.advanceFrames(2, 1 / 60)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    if (
      [wings.id, annex.id].every(
        (id) => (shell(id)?.geometry.getAttribute('position')?.count ?? 0) > 3,
      ) &&
      i > 4
    )
      break
  }
  return [wings.id, annex.id].map((id) => shell(id)!)
}

test.each([
  ['roof-covering-seams', { profile: 'standing-seam', caps: true }],
  ['roof-covering-caps', { profile: 'slate', caps: true }],
] as const)('%s dress every wing beside a sibling roof and a dormer', async (name, covering) => {
  const shells = await draw(covering)
  const highest: number[] = []
  for (const shell of shells) {
    expect(shell.children).toHaveLength(1)
    const raised = shell.getObjectByName(name) as Mesh
    expect(raised.visible).toBe(true)
    // One draw wearing the top finish itself.
    expect(Array.isArray(raised.material)).toBe(false)
    raised.geometry.computeBoundingBox()
    shell.geometry.computeBoundingBox()
    const own = raised.geometry.boundingBox!
    const roof = shell.geometry.boundingBox!
    highest.push(own.max.y - roof.max.y)
    expect(own.min.x).toBeGreaterThan(roof.min.x - 0.1)
    expect(own.max.z).toBeLessThan(roof.max.z + 0.1)
  }
  // Both ridges are capped: something stands just above each shell, never far off it.
  for (const lift of highest) {
    expect(lift).toBeGreaterThan(0.01)
    expect(lift).toBeLessThan(0.12)
  }
})
