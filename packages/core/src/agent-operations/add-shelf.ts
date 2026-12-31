import { ShelfNode } from '../schema'
import { achievedChanges } from './achieved'
import { targetLevel } from './level-target'
import { roofLevelRefusal } from './roof-writes'
import { queryNodes } from './scene-queries'
import type { AgentOperation, SceneChanges } from './types'

export type AddShelfInput = {
  x: number
  z: number
  rotation?: number
  width?: number
  depth?: number
  height?: number
  style?: 'wall-shelf' | 'bookshelf' | 'open-rack' | 'cubby'
  rows?: number
  columns?: number
  level?: string
}

const DEFAULTS_BY_STYLE: Record<
  NonNullable<AddShelfInput['style']>,
  {
    width: number
    depth: number
    height: number
    rows: number
    columns: number
    withBack: boolean
    withSides: boolean
    withBottom: boolean
  }
> = {
  'wall-shelf': {
    width: 1.2,
    depth: 0.3,
    height: 1.6,
    rows: 2,
    columns: 1,
    withBack: false,
    withSides: true,
    withBottom: false,
  },
  bookshelf: {
    width: 1.0,
    depth: 0.35,
    height: 1.8,
    rows: 4,
    columns: 1,
    withBack: true,
    withSides: true,
    withBottom: true,
  },
  'open-rack': {
    width: 1.0,
    depth: 0.45,
    height: 1.8,
    rows: 4,
    columns: 1,
    withBack: false,
    withSides: false,
    withBottom: false,
  },
  cubby: {
    width: 1.2,
    depth: 0.4,
    height: 1.6,
    rows: 3,
    columns: 2,
    withBack: true,
    withSides: true,
    withBottom: true,
  },
}

/**
 * `add_shelf`: add a parametric shelf node on the resolved level, keeping the same style defaults
 * and roof-level refusal across every agent surface.
 */
export const addShelf: AgentOperation<AddShelfInput> = (nodes, input, context) => {
  const level = targetLevel(nodes, { level: input.level }, context)
  const onRoofLevel = roofLevelRefusal(nodes, level.id, 'a shelf')
  if (onRoofLevel) throw onRoofLevel

  const shelfCount = queryNodes(nodes, { type: 'shelf' }).length
  const rotationRad = ((input.rotation ?? 0) * Math.PI) / 180
  const resolvedStyle = input.style ?? 'bookshelf'
  const defaults = DEFAULTS_BY_STYLE[resolvedStyle]

  const shelf = ShelfNode.parse({
    name: `${resolvedStyle.charAt(0).toUpperCase()}${resolvedStyle.slice(1)} ${shelfCount + 1}`,
    position: [input.x, 0, input.z],
    rotation: [0, rotationRad, 0],
    style: resolvedStyle,
    width: input.width ?? defaults.width,
    depth: input.depth ?? defaults.depth,
    height: input.height ?? defaults.height,
    rows: input.rows ?? defaults.rows,
    columns: input.columns ?? defaults.columns,
    withBack: defaults.withBack,
    withSides: defaults.withSides,
    withBottom: defaults.withBottom,
  })

  const changes: SceneChanges = {
    create: [{ node: shelf, parentId: level.id }],
  }
  return {
    changes,
    result: {
      ok: true,
      shelfId: shelf.id,
      message: `Added ${resolvedStyle} "${shelf.name}"`,
      achieved: achievedChanges(nodes, changes),
    },
  }
}
