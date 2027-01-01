import { describe, expect, test } from 'bun:test'
import {
  clearSceneHistory,
  createSceneApi,
  DownspoutNode,
  downspoutLink,
  type GeometryContext,
  GutterNode,
  LeanToExtensionNode,
  outletLink,
  RoofNode,
  RoofSegmentNode,
  resolveGutterOutletById,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { downspoutDefinition } from '../downspout/definition'
import { initializeAutomaticDownspoutSync } from '../downspout/system'
import { createBuiltinGeometryBuilder } from '../geometry'
import {
  buildPlainLeanToExtensionGeometry,
  type LeanToExtensionGeometryDeps,
} from '../lean-to-extension/plain-geometry'
import { gutterDefinition } from './definition'
import { computeEaveY } from './eave-snap'
import { buildGutterFloorplan } from './floorplan'
import { buildGutterGeometry } from './geometry'
import { resolveGutterDependencies } from './plain-geometry'
import { useGutterEaveY, useGutterRun } from './use-gutter-eave-y'

function connectedRun() {
  const roof = RoofNode.parse({})
  const lower = RoofSegmentNode.parse({
    parentId: roof.id,
    roofType: 'flat',
    wallHeight: 2.5,
    position: [0, 0.25, 0],
  })
  const higher = RoofSegmentNode.parse({
    parentId: roof.id,
    roofType: 'flat',
    wallHeight: 3,
    position: [0, 0.5, 0],
  })
  const a = GutterNode.parse({
    parentId: lower.id,
    roofSegmentId: lower.id,
    position: [0, 0, 2],
    outlets: [{ id: 'outlet_a', offset: 0.5, diameter: 0.07 }],
    length: 4,
  })
  const b = GutterNode.parse({
    parentId: higher.id,
    roofSegmentId: higher.id,
    position: [2, 0, 0],
    length: 4,
    rotation: Math.PI / 2,
  })
  const downspout = DownspoutNode.parse({
    parentId: lower.id,
    links: [downspoutLink(a.id, 'outlet_a')],
    lengthMode: 'to-ground',
  })
  a.links = [outletLink(downspout.id, 'outlet_a')]
  roof.children = [lower.id, higher.id]
  lower.children = [a.id, downspout.id]
  higher.children = [b.id]
  const nodes = Object.fromEntries([roof, lower, higher, a, b, downspout].map((n) => [n.id, n]))
  return { nodes, roof, lower, higher, a, b, downspout }
}

test('gutter and downspout frames and exported geometry follow the highest connected eave', () => {
  const { nodes, lower, higher, a, downspout } = connectedRun()
  const outlet = resolveGutterOutletById(a, 'outlet_a')!
  const expectRunHeight = (expected: number) => {
    const ctx = { parent: lower, nodes }
    expect(resolveGutterDependencies(a, nodes).sharedEaveY).toBeCloseTo(expected, 8)
    expect(gutterDefinition.frame?.(a, ctx)?.position[1]).toBeCloseTo(expected, 8)
    const pipeY = expected + outlet.y
    expect(downspoutDefinition.frame?.(downspout, ctx)?.position[1]).toBeCloseTo(pipeY, 8)
    const pipe = createBuiltinGeometryBuilder(nodes)(downspout)
    expect(pipe?.parts[0]?.localMatrix?.[13]).toBeCloseTo(pipeY, 8)
  }
  expectRunHeight(computeEaveY(higher) + higher.position[1] - lower.position[1])
  higher.position = [5, 0.5, 0]
  expectRunHeight(computeEaveY(lower))
})

test('partial canopy drainage meets a saved neighbour without drawing saved parts again', () => {
  const { roof, lower, higher, a, b, downspout } = connectedRun()
  const node = LeanToExtensionNode.parse({})
  const deps = {
    effectiveLeanTo: node,
    persistedRoof: { ...roof, children: [higher.id] },
    persistedSegments: [higher],
    persistedGutters: [b],
    segments: [{ ...lower, children: [] }],
    gutters: [a],
    downspouts: [downspout],
  } as unknown as LeanToExtensionGeometryDeps
  const { parts } = buildPlainLeanToExtensionGeometry({
    node,
    deps,
    detail: 'high',
    depsVersion: 'partial',
  })
  const height = (name: string) => parts.find((p) => p.partId.startsWith(name))?.localMatrix?.[13]
  const eave = computeEaveY(higher) + higher.position[1]
  expect(height('gutter-0:')).toBeCloseTo(eave, 8)
  expect(height('downspout-0:')).toBeCloseTo(eave + resolveGutterOutletById(a, 'outlet_a')!.y, 8)
  expect(parts.some((p) => p.partId.startsWith('gutter-1:'))).toBe(false)
})

test('a parent segment still hosts a gutter when the optional explicit link is absent', () => {
  const { nodes, lower, higher, a, b, downspout } = connectedRun()
  delete a.roofSegmentId
  delete b.roofSegmentId
  const expected = computeEaveY(higher) + higher.position[1] - lower.position[1]
  const ctx = { parent: lower, nodes }
  expect(resolveGutterDependencies(a, nodes).sharedEaveY).toBeCloseTo(expected, 8)
  expect(gutterDefinition.frame?.(a, ctx)?.position[1]).toBeCloseTo(expected, 8)
  const pipeY = expected + resolveGutterOutletById(a, 'outlet_a')!.y
  expect(downspoutDefinition.frame?.(downspout, ctx)?.position[1]).toBeCloseTo(pipeY, 8)
  expect(createBuiltinGeometryBuilder(nodes)(downspout)?.parts[0]?.localMatrix?.[13]).toBeCloseTo(
    pipeY,
    8,
  )
})

test('similar local coordinates on different roofs do not form a lean-to corner', () => {
  const { nodes, lower, higher, a, b } = connectedRun()
  const other = RoofNode.parse({ position: [100, 0, 0], children: [higher.id] })
  nodes[other.id] = other
  const roof = nodes[lower.parentId!]
  if (roof?.type !== 'roof') throw new Error('Missing roof')
  roof.children = [lower.id]
  higher.parentId = other.id
  a.metadata = { managedByLeanTo: 'left' }
  b.metadata = { managedByLeanTo: 'right' }
  const deps = resolveGutterDependencies(a, nodes)
  expect(deps.sharedEaveY).toBeCloseTo(computeEaveY(lower), 8)
  expect(deps.mitres).toEqual({ left: 0, right: 0 })
})

test('gutter and downspout previews follow a neighbouring height and drag before commit', async () => {
  const { nodes, roof, lower, higher, a, b, downspout } = connectedRun()
  const previous = useScene.getState().nodes
  const overrides = useLiveNodeOverrides.getState()
  const transforms = useLiveTransforms.getState()
  const globals = globalThis as Record<string, unknown>
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT
  const previousCancel = globals.cancelAnimationFrame
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.cancelAnimationFrame ??= () => {}
  const draws: (number | undefined)[][] = []
  function Probe() {
    const run = useGutterRun(a, lower)
    const pipe = useGutterEaveY(a, lower)
    draws.push([run.sharedEaveY, pipe])
    return null
  }
  const detached = RoofNode.parse({})
  useScene.setState({ nodes: { ...nodes, [detached.id]: detached } })
  const doc = useScene.document
  const check = () => {
    const fresh = resolveGutterDependencies(a, { ...doc.view().nodes })
    expect(draws.at(-1)).toEqual([fresh.sharedEaveY, fresh.sharedEaveY])
  }
  const edit = async (run: Parameters<typeof doc.transact>[1]) => {
    await act(async () => {
      doc.transact({ origin: 'local', history: 'record' }, run)
    })
    check()
  }
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    renderer = await create(createElement(Probe))
    expect(draws.at(-1)).toEqual([3.25, 3.25])
    const count = draws.length
    await act(async () => overrides.set(downspout.id, { length: 5 }))
    expect(draws).toHaveLength(count)
    await act(async () => overrides.set(higher.id, { wallHeight: 4 }))
    expect(draws.at(-1)).toEqual([4.25, 4.25])
    await act(async () =>
      transforms.set(b.id, { position: [7, 0, 0], rotation: b.rotation, hostLocal: true }),
    )
    expect(draws.at(-1)).toEqual([2.5, 2.5])
    await act(async () => transforms.clear(b.id))
    expect(draws.at(-1)).toEqual([4.25, 4.25])
    await act(async () => overrides.clear(higher.id))
    expect(draws.at(-1)).toEqual([3.25, 3.25])
    await edit((tx) => tx.updateNode(higher.id, { parentId: detached.id }))
    expect(draws.at(-1)).toEqual([2.5, 2.5])
    await edit((tx) => tx.updateNode(higher.id, { wallHeight: 4 }))
    await edit((tx) => tx.updateNode(higher.id, { parentId: roof.id }))
    expect(draws.at(-1)).toEqual([4.25, 4.25])
    await edit((tx) => tx.reorderChildren(roof.id, [higher.id, lower.id]))
    await edit((tx) => tx.updateNode(b.id, { position: [7, 0, 0] }))
    await edit((tx) => tx.updateNode(b.id, { position: [2, 0, 0] }))
    const saved = doc.snapshot()
    await edit((tx) => tx.deleteNode(b.id))
    expect(draws.at(-1)).toEqual([2.5, 2.5])
    await act(async () => {
      doc.history.undo()
    })
    check()
    await act(async () => {
      doc.history.redo()
    })
    check()
    await act(async () => {
      doc.load(saved)
    })
    check()
    expect(draws.at(-1)).toEqual([4.25, 4.25])
  } finally {
    await renderer?.unmount()
    overrides.clear(higher.id)
    overrides.clear(downspout.id)
    transforms.clear(b.id)
    useScene.setState({ nodes: previous })
    globals.IS_REACT_ACT_ENVIRONMENT = previousAct
    globals.cancelAnimationFrame = previousCancel
  }
})

test('automatic downspout length tracks a neighbouring segment and disconnected gutter', () => {
  const { nodes, lower, higher, a, b, downspout } = connectedRun()
  const previous = useScene.getState()
  useScene.setState({ nodes, dirtyNodes: new Set() })
  let stop: (() => void) | undefined
  try {
    stop = initializeAutomaticDownspoutSync(createSceneApi(useScene))
    const length = () => (useScene.getState().nodes[downspout.id] as DownspoutNode).length
    const initial = length()
    useScene.setState(({ nodes }) => ({
      nodes: { ...nodes, [higher.id]: { ...higher, wallHeight: higher.wallHeight + 1 } },
    }))
    expect(length()).toBeCloseTo(initial + 1, 8)
    useScene.setState(({ nodes }) => ({
      nodes: { ...nodes, [b.id]: { ...b, position: [7, 0, 0] } },
    }))
    expect(length()).toBeCloseTo(lower.position[1] + computeEaveY(lower) - a.size, 8)
  } finally {
    stop?.()
    useScene.setState(previous)
    clearSceneHistory()
  }
})

describe('gutter paint capability', () => {
  test('paints the complete gutter through the gutter slot', () => {
    const node = GutterNode.parse({ id: 'gutter_test', type: 'gutter' })
    const paint = gutterDefinition.capabilities.paint

    expect(gutterDefinition.capabilities.slots?.(node)).toEqual([
      { slotId: 'gutter', label: 'Gutter', default: 'library:preset-softwhite' },
    ])
    expect(paint?.materialTarget).toBe('gutter')
    expect(
      paint?.resolveRole({
        node,
        materialIndex: null,
      }),
    ).toBe('gutter')
    expect(
      paint?.buildPatch({
        node,
        role: 'gutter',
        material: undefined,
        materialPreset: 'library:metal-steel',
      }),
    ).toEqual({
      slots: { gutter: 'library:metal-steel' },
    })
  })
})

test('a gutter past the hanger limit spreads its hangers out instead of adding more, in 3D and in plan', () => {
  const roof = RoofNode.parse({})
  const segment = RoofSegmentNode.parse({ parentId: roof.id })
  const ctx = {
    parent: segment,
    children: [],
    siblings: [],
    resolve: (id: string) => (id === roof.id ? roof : undefined),
  } as unknown as GeometryContext
  const hangers = (length: number) => {
    const [strap, none] = (['strap', 'none'] as const).map((hangerStyle) => {
      const gutter = GutterNode.parse({ length, hangerStyle })
      const plan = buildGutterFloorplan(gutter, ctx)
      return {
        vertices: buildGutterGeometry(gutter).getAttribute('position').count,
        lines: plan?.kind === 'group' ? plan.children.length : 0,
      }
    })
    return {
      boxes: (strap!.vertices - none!.vertices) / 36,
      lines: strap!.lines - none!.lines,
    }
  }
  expect(hangers(2)).toEqual({ boxes: 4, lines: 3 })
  expect(hangers(5000)).toEqual({ boxes: 1000, lines: 1000 })
})
