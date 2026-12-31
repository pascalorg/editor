import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { AGENT_TOOL_CONTRACTS, isAgentRefusal } from '../agent-tools'
import {
  type AnyNode,
  BeamNode,
  BuildingNode,
  LevelNode,
  type SceneMaterial,
  SiteNode,
} from '../schema'
import { applySceneChanges } from './apply-changes'
import { AGENT_OPERATIONS } from './index'
import type { AgentContext, SceneChanges, SceneNodes } from './types'

const TIMBER = { preset: 'custom', properties: { color: '#71503a', roughness: 0.86, metalness: 0 } }

/** The storey the beam stands on. */
function room(): Record<string, AnyNode> {
  const nodes: AnyNode[] = [
    SiteNode.parse({ id: 'site_paint', children: ['building_paint'] }),
    BuildingNode.parse({ id: 'building_paint', parentId: 'site_paint', children: ['level_paint'] }),
    LevelNode.parse({ id: 'level_paint', parentId: 'building_paint', children: ['beam_paint'] }),
  ]
  return Object.fromEntries(nodes.map((node) => [node.id, node]))
}

const parse = (input: unknown) =>
  z.object(AGENT_TOOL_CONTRACTS.find((tool) => tool.name === 'paint')!.input).parse(input)

function paint(
  nodes: SceneNodes,
  input: Record<string, unknown>,
  materials?: Readonly<Record<string, SceneMaterial>>,
) {
  const context: AgentContext = {
    activeLevelId: 'level_paint',
    ...(materials ? { materials } : {}),
  }
  return AGENT_OPERATIONS.paint(nodes, parse(input) as never, context)
}

/** The scene and its materials once a host has applied the change. */
function applied(
  nodes: SceneNodes,
  materials: Readonly<Record<string, SceneMaterial>>,
  changes: SceneChanges | undefined,
) {
  return {
    nodes: applySceneChanges(nodes, changes) as Record<string, AnyNode>,
    materials: {
      ...materials,
      ...Object.fromEntries((changes?.materials ?? []).map((material) => [material.id, material])),
    },
  }
}

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
  throw new Error('expected a refusal')
}

describe('a beam', () => {
  const OAK = 'library:wood-finewood27'
  const withBeam = () => {
    const beam = BeamNode.parse({
      id: 'beam_paint',
      parentId: 'level_paint',
      start: [0, 2],
      end: [6, 2],
      material: 'glulam',
    })
    return { ...room(), [beam.id]: beam } as Record<string, AnyNode>
  }
  const beamOf = (nodes: Record<string, AnyNode>) => nodes.beam_paint as BeamNode

  test('takes a library finish and a native material, and stays what it is made of', () => {
    expect(beamOf(withBeam()).slots).toEqual({})
    for (const [material, stored] of [
      [OAK, OAK],
      [TIMBER, /^scene:/],
    ] as const) {
      const outcome = paint(withBeam(), { targets: ['beam_paint'], material }, {})
      const after = beamOf(applied(withBeam(), {}, outcome.changes).nodes)
      expect(after.slots?.body).toMatch(stored)
      expect(after.material).toBe('glulam')
      expect(BeamNode.parse(after).slots).toEqual(after.slots)
    }
  })

  test('takes a color, exact or the nearest of the library', () => {
    for (const [exact, stored] of [
      [true, /^scene:/],
      [undefined, /^library:/],
    ] as const) {
      const outcome = paint(withBeam(), { targets: ['beam_paint'], color: '#71503a', exact }, {})
      const after = beamOf(applied(withBeam(), {}, outcome.changes).nodes)
      expect(after.slots?.body).toMatch(stored)
    }
  })

  test('erased, it is bare again; a role it lacks is refused', () => {
    const painted = applied(
      withBeam(),
      {},
      paint(withBeam(), { targets: ['beam_paint'], role: 'body', material: OAK }, {}).changes,
    )
    const erased = paint(painted.nodes, { targets: ['beam_paint'], erase: true }, {})
    expect(beamOf(applied(painted.nodes, {}, erased.changes).nodes).slots?.body).toBeUndefined()
    expect(
      refusal(() =>
        paint(withBeam(), { targets: ['beam_paint'], role: 'shaft', material: OAK }, {}),
      ),
    ).toBeTruthy()
  })
})
