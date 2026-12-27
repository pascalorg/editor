import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  DuctSegmentNode,
  loadPlugin,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
} from '@pascal-app/core'
import { linkedPortFixture } from '../__tests__/linked-ports'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { builtinPlugin } from '../index'
import { getPipeFittingPorts } from '../pipe-fitting/ports'
import {
  createDuctRunEndCap,
  createPipeRunEndCap,
  findAutomaticRunEndCapIds,
  findMatedRunEndCapIds,
  isRunEndCapPort,
  planRunEndCapFollowUpdates,
} from './automatic-run-end-cap'

describe('automatic run end caps', () => {
  beforeEach(async () => {
    nodeRegistry._reset()
    await loadPlugin(builtinPlugin)
  })

  afterEach(() => {
    nodeRegistry._reset()
  })

  test('closes a rectangular return duct with a matching profile and orientation', () => {
    const duct = DuctSegmentNode.parse({
      path: [
        [0, 1, 0],
        [3, 1, 0],
      ],
      shape: 'rect',
      width: 20 * 0.0254,
      height: 10 * 0.0254,
      ductMaterial: 'duct-board',
      system: 'return',
      roll: Math.PI / 4,
    })
    const cap = createDuctRunEndCap(duct)!
    const inlet = getDuctFittingPorts(cap)[0]!
    const nodes = { [duct.id]: duct, [cap.id]: cap } as Record<string, AnyNode>

    expect(cap.fittingType).toBe('end-cap')
    expect([cap.shape, cap.width, cap.height, cap.ductMaterial, cap.system]).toEqual([
      'rect',
      20 * 0.0254,
      10 * 0.0254,
      'duct-board',
      'return',
    ])
    expect(inlet.position[0]).toBeCloseTo(3)
    expect(inlet.position[1]).toBeCloseTo(1)
    expect(inlet.position[2]).toBeCloseTo(0)
    expect(
      findMatedRunEndCapIds(
        {
          ...inlet,
          id: 'end',
          nodeId: duct.id,
          direction: [1, 0, 0],
        },
        nodes,
        'duct-fitting',
      ),
    ).toEqual([cap.id])
    expect(isRunEndCapPort({ ...inlet, nodeId: cap.id }, nodes)).toBe(true)
  })

  test('spiral ducts use sheet-metal end caps at both collars', () => {
    const duct = DuctSegmentNode.parse({
      path: [
        [0, 1, 0],
        [3, 1, 0],
      ],
      shape: 'round',
      diameter: 6 * 0.0254,
      ductMaterial: 'spiral',
    })
    for (const endpoint of ['start', 'end'] as const) {
      const cap = createDuctRunEndCap(duct, endpoint)!
      expect(cap.ductMaterial).toBe('sheet-metal')
      expect(cap.diameter).toBe(6 * 0.0254)
      const inlet = getDuctFittingPorts(cap)[0]!
      expect(inlet.position[0]).toBeCloseTo(endpoint === 'start' ? 0 : 3)
      expect(inlet.position[1]).toBeCloseTo(1)
      expect(inlet.position[2]).toBeCloseTo(0)
    }
    expect(duct.ductMaterial).toBe('spiral')
  })

  test('closes a vertical vent pipe and preserves its material', () => {
    const pipe = PipeSegmentNode.parse({
      path: [
        [2, 0, 4],
        [2, 3, 4],
      ],
      diameter: 3 * 0.0254,
      pipeMaterial: 'cast-iron',
      system: 'vent',
    })
    const cap = createPipeRunEndCap(pipe)!
    const inlet = getPipeFittingPorts(cap)[0]!
    const nodes = { [pipe.id]: pipe, [cap.id]: cap } as Record<string, AnyNode>

    expect([cap.fittingType, cap.diameter, cap.pipeMaterial, cap.system]).toEqual([
      'end-cap',
      3 * 0.0254,
      'cast-iron',
      'vent',
    ])
    expect(inlet.position[0]).toBeCloseTo(2)
    expect(inlet.position[1]).toBeCloseTo(3)
    expect(inlet.position[2]).toBeCloseTo(4)
    expect(
      findMatedRunEndCapIds(
        {
          ...inlet,
          id: 'end',
          nodeId: pipe.id,
          direction: [0, 1, 0],
        },
        nodes,
        'pipe-fitting',
      ),
    ).toEqual([cap.id])
  })

  test('can cap the starting endpoint of a run', () => {
    const pipe = PipeSegmentNode.parse({
      path: [
        [1, 2, 3],
        [4, 2, 3],
      ],
      diameter: 2 * 0.0254,
    })
    const cap = createPipeRunEndCap(pipe, 'start')!
    const inlet = getPipeFittingPorts(cap)[0]!

    expect(inlet.position[0]).toBeCloseTo(1)
    expect(inlet.position[1]).toBeCloseTo(2)
    expect(inlet.position[2]).toBeCloseTo(3)
    expect(inlet.direction[0]).toBeCloseTo(1)
    expect(inlet.direction[1]).toBeCloseTo(0)
    expect(inlet.direction[2]).toBeCloseTo(0)
  })

  test('only matches the end cap owned by a coincident run endpoint', () => {
    const first = PipeSegmentNode.parse({
      path: [
        [0, 1, 0],
        [3, 1, 0],
      ],
    })
    const second = PipeSegmentNode.parse({
      path: [
        [6, 1, 0],
        [3, 1, 0],
      ],
    })
    const firstCap = createPipeRunEndCap(first)!
    const secondCap = createPipeRunEndCap(second)!
    const firstPort = getPipeFittingPorts(firstCap)[0]!
    const nodes = {
      [first.id]: first,
      [second.id]: second,
      [firstCap.id]: firstCap,
      [secondCap.id]: secondCap,
    } as Record<string, AnyNode>

    expect(
      findMatedRunEndCapIds({ ...firstPort, nodeId: first.id, id: 'end' }, nodes, 'pipe-fitting'),
    ).toEqual([firstCap.id])
  })

  test('finds automatic caps by run owner without matching manual caps', () => {
    const pipe = PipeSegmentNode.parse({
      path: [
        [0, 1, 0],
        [3, 1, 0],
      ],
    })
    const automatic = createPipeRunEndCap(pipe)!
    const manual = PipeFittingNode.parse({
      fittingType: 'end-cap',
      metadata: {},
    })
    const nodes = {
      [pipe.id]: pipe,
      [automatic.id]: automatic,
      [manual.id]: manual,
    } as Record<string, AnyNode>

    expect(findAutomaticRunEndCapIds(pipe.id, nodes, 'pipe-fitting')).toEqual([automatic.id])
  })

  test.each([
    [
      'duct',
      DuctSegmentNode.parse({
        path: [
          [0, 1, 0],
          [3, 1, 0],
        ],
      }),
    ],
    [
      'pipe',
      PipeSegmentNode.parse({
        path: [
          [0, 1, 0],
          [3, 1, 0],
        ],
      }),
    ],
  ] as const)('moves and reorients a %s end cap with its resized endpoint', (_kind, run) => {
    const cap = run.type === 'duct-segment' ? createDuctRunEndCap(run)! : createPipeRunEndCap(run)!
    const nextRun = {
      ...run,
      path: [
        [0, 1, 0],
        [0, 1, 4],
      ],
    } as typeof run
    const nodes = linkedPortFixture({ [run.id]: run, [cap.id]: cap } as Record<string, AnyNode>)

    const [update] = planRunEndCapFollowUpdates(run, nextRun, 'end', nodes)

    expect(update?.id).toBe(cap.id)
    const moved = { ...cap, ...update!.data } as typeof cap
    const inlet =
      moved.type === 'duct-fitting'
        ? getDuctFittingPorts(moved)[0]!
        : getPipeFittingPorts(moved)[0]!
    expect(inlet.position[0]).toBeCloseTo(0)
    expect(inlet.position[1]).toBeCloseTo(1)
    expect(inlet.position[2]).toBeCloseTo(4)
    expect(inlet.direction[0]).toBeCloseTo(0)
    expect(inlet.direction[2]).toBeCloseTo(-1)
    for (const node of Object.values(nodes))
      if ('links' in node) node.links = node.links.map((link) => ({ ...link, mode: 'free' }))
    expect(planRunEndCapFollowUpdates(run, nextRun, 'end', nodes)).toEqual([])
  })
})
