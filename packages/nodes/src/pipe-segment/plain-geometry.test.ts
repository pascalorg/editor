import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  type GeometryContext,
  LevelNode,
  PipeSegmentNode,
} from '@pascal-app/core'
import { expectPlainParity } from '../shared/__tests__/plain-geometry'
import { planRunHangers } from '../shared/run-hangers'
import { buildPipeSegmentGeometry } from './geometry'
import { buildPlainPipeSegmentGeometry, type PipeSegmentGeometryDeps } from './plain-geometry'

const input = (node: PipeSegmentNode, deps: PipeSegmentGeometryDeps = { hangers: [] }) => ({
  node,
  deps,
  detail: 'high' as const,
  depsVersion: 'hosts-1',
  previewGeneration: 2,
})
const paths: [string, [number, number, number][]][] = [
  [
    'straight',
    [
      [0, 2, 0],
      [4, 2, 0],
    ],
  ],
  [
    'sloped',
    [
      [2, 3, 5],
      [6, 2, 5],
    ],
  ],
  [
    'elbow',
    [
      [1, 2, 3],
      [5, 2, 3],
      [5, 4, 7],
    ],
  ],
  [
    'vertical',
    [
      [1, 2, 3],
      [1, 6, 3],
    ],
  ],
  [
    'downward',
    [
      [1, 6, 3],
      [1, 2, 3],
    ],
  ],
  [
    'duplicate interior point',
    [
      [0, 0, 0],
      [0, 0, 0],
      [2, 0, 0],
    ],
  ],
  [
    'zero length',
    [
      [0, 0, 0],
      [0, 0, 0],
    ],
  ],
]
for (const [name, path] of paths)
  test(`plain pipe matches legacy ${name}`, () => {
    const node = PipeSegmentNode.parse({ path })
    const result = buildPlainPipeSegmentGeometry(structuredClone(input(node)))
    expect(result.depsVersion).toBe('hosts-1')
    expect(result.previewGeneration).toBe(2)
    expectPlainParity(result, buildPipeSegmentGeometry(node))
  })

for (const hangerStyle of ['single', 'double'] as const)
  test(`resolved ${hangerStyle} hangers match scene-resolved geometry`, () => {
    const level = LevelNode.parse({ height: 3 })
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: [
        [-2, -2],
        [5, -2],
        [5, 5],
        [-2, 5],
      ],
      height: 3,
    })
    const node = PipeSegmentNode.parse({
      parentId: level.id,
      path: [
        [0, 2, 0.5],
        [3, 2, 0.5],
      ],
      autoHangers: true,
      hangerStyle,
    })
    const nodes: Record<AnyNodeId, AnyNode> = {
      [level.id]: level,
      [ceiling.id]: ceiling,
      [node.id]: node,
    }
    const ctx: GeometryContext = {
      resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
      children: [],
      siblings: [],
      parent: level,
      sceneNodes: nodes,
    }
    const deps = {
      hangers: planRunHangers(node, nodes).map(({ center, anchor, direction }) => ({
        center: center.toArray(),
        anchor: anchor.toArray(),
        direction: direction.toArray(),
      })),
    }
    expect(deps.hangers.length).toBeGreaterThan(0)
    const result = buildPlainPipeSegmentGeometry(structuredClone(input(node, deps)))
    expect(result.materialSlots.map((slot) => slot.slotId)).toEqual(['body', 'hanger'])
    expectPlainParity(result, buildPipeSegmentGeometry(node, ctx))
    const changedDeps = structuredClone(deps)
    changedDeps.hangers[0]!.anchor[1] += 0.5
    expect(buildPlainPipeSegmentGeometry(input(node, changedDeps)).geometryHash).not.toBe(
      result.geometryHash,
    )
  })

test('pipe translation, appearance and freshness reuse shape; path and diameter invalidate it', () => {
  const node = PipeSegmentNode.parse({
    path: [
      [0, 2, 0],
      [4, 2, 0],
      [4, 2, 4],
    ],
  })
  const original = buildPlainPipeSegmentGeometry(input(node))
  const moved = buildPlainPipeSegmentGeometry({
    ...input({
      ...node,
      path: node.path.map(([x, y, z]) => [x + 10, y + 20, z + 30]),
      pipeMaterial: 'cast-iron',
      system: 'vent',
    }),
    depsVersion: 'hosts-2',
    previewGeneration: 9,
  })
  expect(moved.geometryHash).toBe(original.geometryHash)
  expect(moved.parts.map((part) => part.positions)).toEqual(
    original.parts.map((part) => part.positions),
  )
  expect(moved.bounds).not.toEqual(original.bounds)
  expect(moved.materialSlots).not.toEqual(original.materialSlots)
  expect(buildPlainPipeSegmentGeometry(input({ ...node, diameter: 4 })).geometryHash).not.toBe(
    original.geometryHash,
  )
  expect(
    buildPlainPipeSegmentGeometry(
      input({
        ...node,
        path: [
          [0, 2, 0],
          [5, 2, 0],
        ],
      }),
    ).geometryHash,
  ).not.toBe(original.geometryHash)
})

import { PipeSegmentNode as ContractNode } from '@pascal-app/core'
import { buildPlainPipeSegmentGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('pipe-segment preserves vertex count, bounds, area and source identity', () => {
  expectRecipeContract(
    contractBuilder,
    ContractNode.parse({
      path: [
        [0, 2, 0],
        [3, 2, 0],
        [3, 3, 2],
      ],
    }),
    {
      vertices: 569,
      area: 0.8512700416523917,
      bounds: [
        4.440892098500626e-16, 1.97155199944973, -0.02844800055027008, 3.02844800055027,
        3.022718457717944, 2.011359239870626,
      ],
    },
  )
})
