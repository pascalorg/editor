import { describe, expect, test } from 'bun:test'
import {
  clearSceneHistory,
  createSceneApi,
  DownspoutNode,
  downspoutLink,
  type GeometryContext,
  GutterNode,
  outletLink,
  RoofNode,
  RoofSegmentNode,
  resolveGutterOutletById,
  useScene,
} from '@pascal-app/core'
import { downspoutDefinition } from '../downspout/definition'
import { initializeAutomaticDownspoutSync } from '../downspout/system'
import { createBuiltinGeometryBuilder } from '../geometry'
import { gutterDefinition } from './definition'
import { computeEaveY } from './eave-snap'
import { buildGutterFloorplan } from './floorplan'
import { buildGutterGeometry } from './geometry'
import { resolveGutterDependencies } from './plain-geometry'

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
  return { nodes, lower, higher, a, b, downspout }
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
