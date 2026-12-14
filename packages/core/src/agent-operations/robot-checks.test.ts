import { expect, test } from 'bun:test'
import { z } from 'zod'
import { BuildingNode, LevelNode, RobotNode, SiteNode, WallNode } from '../schema'
import { AGENT_OPERATIONS } from './index'
import type { AgentContext, SceneNodes } from './types'

/**
 * Opening a scene keeps built-in nodes as stored, so a file can bring a robot's runtime state
 * (joint motion, telemetry) that a save would keep: verify_scene names it.
 */

function scene(
  robot: Record<string, unknown>,
  siblings: Record<string, unknown>[] = [],
): SceneNodes {
  const site = SiteNode.parse({ id: 'site_r', children: ['building_r'] })
  const building = BuildingNode.parse({
    id: 'building_r',
    parentId: site.id,
    children: ['level_r'],
  })
  const level = LevelNode.parse({
    id: 'level_r',
    parentId: building.id,
    children: ['robot_r', ...siblings.map((sibling) => sibling.id)],
  })
  return {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level,
    robot_r: robot,
    ...Object.fromEntries(siblings.map((sibling) => [sibling.id, sibling])),
  } as never
}

const robotIssues = (nodes: SceneNodes, context: Partial<AgentContext> = {}) =>
  (
    AGENT_OPERATIONS.verify_scene(nodes, {}, { activeLevelId: null, ...context }).result as {
      issues: { type: string; nodeId?: string; fields?: string[]; severity?: string }[]
    }
  ).issues.filter((issue) => issue.type === 'robot_unrecorded_fields')

const withTelemetry = () => ({
  ...RobotNode.parse({ id: 'robot_r', parentId: 'level_r' }),
  telemetry: { battery: 0.7 },
})

test('a stored robot carrying runtime state is named, field by field', () => {
  const stored = {
    ...RobotNode.parse({ id: 'robot_r', parentId: 'level_r' }),
    telemetry: { battery: 0.7 },
    jointVelocities: { shoulder: 0.2 },
    description: { source: 'pascal', id: 'sample-arm', format: 'urdf', pose: [0, 0, 0] },
  }
  expect(robotIssues(scene(stored))).toEqual([
    expect.objectContaining({
      nodeId: 'robot_r',
      severity: 'warning',
      fields: ['telemetry', 'jointVelocities', 'description.pose'],
    }),
  ])
})

test('a robot as a person authors it raises nothing', () => {
  expect(
    robotIssues(scene(RobotNode.parse({ id: 'robot_r', parentId: 'level_r', name: 'Arm' }))),
  ).toEqual([])
})

test('a robot beside a node its schema rejects is still read as stored', () => {
  const broken = {
    ...WallNode.parse({ id: 'wall_r', parentId: 'level_r', start: [0, 0], end: [4, 0] }),
    start: 'here',
  }
  expect(robotIssues(scene(withTelemetry(), [broken]))).toEqual([
    expect.objectContaining({ nodeId: 'robot_r', fields: ['telemetry'] }),
  ])
})

test("a field the host's robot schema records, or only defaults, is not named", () => {
  const hostRobot = RobotNode.extend({
    fleet: z.string().optional(),
    status: z.string().default('idle'),
  })
  const stored = { ...RobotNode.parse({ id: 'robot_r', parentId: 'level_r' }), fleet: 'north' }
  const nodeSchema = (kind: string) => (kind === 'robot' ? hostRobot : undefined)
  expect(robotIssues(scene(stored), { nodeSchema })).toEqual([])
  expect(robotIssues(scene({ ...stored, telemetry: 1 }), { nodeSchema })).toEqual([
    expect.objectContaining({ fields: ['telemetry'] }),
  ])
})

test('the children link the store keeps for any node is not named', () => {
  expect(
    robotIssues(
      scene({ ...RobotNode.parse({ id: 'robot_r', parentId: 'level_r' }), children: [] }),
    ),
  ).toEqual([])
})

test('an entry that is not a node at all is passed over', () => {
  const nodes = { ...scene(withTelemetry()), ghost_r: null } as unknown as SceneNodes
  expect(robotIssues(nodes)).toEqual([expect.objectContaining({ fields: ['telemetry'] })])
})
