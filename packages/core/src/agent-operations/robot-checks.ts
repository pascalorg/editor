import { z } from 'zod'
import { nodeRegistry } from '../registry'
import { queryNodes } from '../runtime/node-queries'
import { type AnyNode, RobotDescriptionRef, RobotNode } from '../schema'
import type { AgentContext } from './types'
import { registerSceneCheck } from './verify-scene'

/** The fields an object schema records, through its defaults and optionals; null if not an object. */
function fieldsOf(schema: unknown): Set<string> | null {
  let at = schema
  for (let depth = 0; at && depth < 8; depth++) {
    if (at instanceof z.ZodObject) return new Set(Object.keys(at.shape))
    const unwrap = (at as { unwrap?: () => unknown }).unwrap
    if (typeof unwrap !== 'function') return null
    at = unwrap.call(at)
  }
  return null
}

/**
 * The robot record in effect, as verify_scene reads robots: the host's schema where it lends one,
 * else the registered kind's, else core's.
 */
function robotRecord(context: AgentContext) {
  const schema = context.nodeSchema?.('robot') ?? nodeRegistry.get('robot')?.schema ?? RobotNode
  const record = fieldsOf(schema) ?? new Set(Object.keys(RobotNode.shape))
  const description = schema instanceof z.ZodObject ? fieldsOf(schema.shape.description) : null
  return { record, reference: description ?? new Set(Object.keys(RobotDescriptionRef.shape)) }
}

/**
 * The fields a stored robot carries beyond its record. Opening a scene does not parse built-in
 * kinds, so a file can bring runtime state (joint motion, telemetry, battery, task) that a save
 * would keep: it is named here, never silently kept. `children`, the graph link the store keeps
 * for any node, is not one.
 */
function unrecordedFields(
  robot: AnyNode,
  { record, reference }: ReturnType<typeof robotRecord>,
): string[] {
  const fields = Object.keys(robot).filter((field) => !(record.has(field) || field === 'children'))
  const description = (robot as { description?: unknown }).description
  if (description && typeof description === 'object' && !Array.isArray(description))
    for (const field of Object.keys(description))
      if (!reference.has(field)) fields.push(`description.${field}`)
  return fields
}

registerSceneCheck({
  name: 'robots',
  order: 50,
  // What a file stored: no defaults filled in, and robots beside a node its schema rejects too.
  reads: 'stored',
  run: (nodes, _input, context) => {
    const known = robotRecord(context)
    return queryNodes(nodes, { type: 'robot' }).flatMap((robot) => {
      const fields = unrecordedFields(robot as AnyNode, known)
      return fields.length === 0
        ? []
        : [
            {
              type: 'robot_unrecorded_fields',
              severity: 'warning' as const,
              message: `Robot ${robot.name ?? robot.id} stores ${fields.join(', ')}, which a robot's record does not hold: its live state belongs to the runtime, not the scene. They are kept as stored until the robot is replaced.`,
              nodeId: robot.id,
              fields,
            },
          ]
    })
  },
})
