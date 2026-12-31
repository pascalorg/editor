import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  nodeRegistry,
  type RoofCovering,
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
globalThis.cancelAnimationFrame ??= () => {}

const ROOF = 'roof_edits' as AnyNodeId
const SEGMENT = 'rseg_edits' as AnyNodeId
let renderer: Awaited<ReturnType<typeof create>> | undefined
let restoreRegistry: () => void
let oldScene: ReturnType<typeof useScene.getState>
let oldViewer: ReturnType<typeof useViewer.getState>
let oldRequest: typeof globalThis.requestAnimationFrame

beforeEach(() => {
  oldScene = useScene.getState()
  oldViewer = useViewer.getState()
  oldRequest = globalThis.requestAnimationFrame
  // The store marks an edited node dirty on the next animation frame.
  globalThis.requestAnimationFrame = (callback) =>
    setTimeout(() => callback(0), 0) as unknown as number
  restoreRegistry = nodeRegistry._snapshot()
  for (const definition of builtinPlugin.nodes ?? []) registerNode(definition)
})
afterEach(async () => {
  await renderer?.unmount()
  renderer = undefined
  restoreRegistry()
  globalThis.requestAnimationFrame = oldRequest
  useScene.setState(oldScene)
  useViewer.setState(oldViewer)
  sceneRegistry.clear()
})

function StoredRoof() {
  const node = useScene((state) => state.nodes[ROOF])
  return node?.type === 'roof' ? <RoofRenderer node={node} /> : null
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 12; i++) {
      await renderer!.advanceFrames(2, 1 / 60)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  })

async function draw(covering: Partial<RoofCovering>) {
  const nodes: AnyNode[] = [
    LevelNode.parse({ id: 'level_edits', children: [ROOF] }),
    RoofNode.parse({
      id: ROOF,
      parentId: 'level_edits',
      children: [SEGMENT],
      topMaterialPreset: '#6f7880',
      covering,
    }),
    RoofSegmentNode.parse({
      id: SEGMENT,
      parentId: ROOF,
      roofType: 'gable',
      width: 8,
      depth: 6,
      pitch: 45,
    }),
  ]
  useScene
    .getState()
    .setScene(
      Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
      ['level_edits' as AnyNodeId],
      { installedPlugins: [], hasExplicitPluginInstallState: false },
    )
  useViewer.setState({ wallMode: 'up', levelMode: 'stacked', nodesRevealing: [] })
  renderer = await create(
    <>
      <StoredRoof />
      <RoofSystem />
    </>,
    { camera: { position: [0, 8, 6] } },
  )
  await settle()
}

function read() {
  const shell = sceneRegistry.nodes.get(ROOF)!.getObjectByName('merged-roof') as Mesh
  const raised = shell.children[0] as Mesh | undefined
  const top = (mesh: Mesh) => {
    mesh.geometry.computeBoundingBox()
    return mesh.geometry.boundingBox!.max.y
  }
  return {
    ridge: top(shell),
    lift: raised ? top(raised) - top(shell) : null,
    shown: raised?.visible ?? false,
    finish: (shell.material as { name: string }[])[3]!.name,
  }
}

const COVERINGS = [
  ['seams', { profile: 'standing-seam', caps: true }],
  ['caps', { profile: 'slate', caps: true }],
] as const

test.each(COVERINGS)('%s follow a pitch edited under them', async (_, covering) => {
  await draw(covering)
  const before = read()
  await act(async () => useScene.getState().updateNode(SEGMENT, { pitch: 25 }))
  await settle()
  const after = read()
  expect(after.ridge).toBeLessThan(before.ridge - 1)
  expect(after.shown).toBe(true)
  expect(after.lift).toBeGreaterThan(0.01)
  expect(after.lift).toBeLessThan(0.12)
})

test.each(COVERINGS)('%s never lag a frame behind a rebuilt shell', async (_, covering) => {
  await draw(covering)
  const old = read().ridge
  await act(async () => useScene.getState().updateNode(SEGMENT, { pitch: 25 }))
  let rebuilt = 0
  await act(async () => {
    for (let i = 0; i < 12 && !rebuilt; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await renderer!.advanceFrames(1, 1 / 60)
      // The viewer draws once every frame hook has run: this is what it would show.
      const { ridge, lift } = read()
      if (ridge > old - 1) continue
      rebuilt++
      expect(lift).toBeLessThan(0.12)
    }
  })
  expect(rebuilt).toBe(1)
})

test.each(COVERINGS)('%s stay after an edit that keeps the roof finish', async (_, covering) => {
  await draw(covering)
  const before = read()
  expect(before.shown).toBe(true)
  await act(async () => useScene.getState().updateNode(ROOF, { position: [1, 0, 0] }))
  await settle()
  expect(read()).toEqual(before)
})
