import {
  type AnyNode,
  type DrawnOutline,
  FenceNode,
  queryNodes,
  resolveFenceConstructionSupport,
} from '@pascal-app/core'
import { drawingSurface, drawingSurfaceId, useEditor, type WallPlanPoint } from '@pascal-app/editor'

export type FencePlanPoint = WallPlanPoint
type Nodes = Readonly<Record<string, AnyNode>>

const INHERITED_FENCE_FIELDS = [
  'height',
  'thickness',
  'material',
  'materialPreset',
  'slots',
  'baseHeight',
  'postSpacing',
  'picketSpacing',
  'patternDistribution',
  'patternAlignment',
  'patternCount',
  'patternRemainder',
  'picketWidth',
  'picketTop',
  'picketRailCount',
  'picketProfile',
  'picketTopClearance',
  'picketVariation',
  'picketRailProjection',
  'postSize',
  'topRailHeight',
  'groundClearance',
  'edgeInset',
  'slatGap',
  'postCap',
  'baseStyle',
  'surfaceMode',
  'supportOffset',
  'transitionMode',
  'transitionWidth',
  'showInfill',
  'infillPlacement',
  'color',
  'style',
] as const satisfies readonly (keyof FenceNode)[]

export function getFenceInheritedDefaults(
  start: FencePlanPoint,
  levelId: string | null,
  nodes: Nodes,
): Partial<FenceNode> | null {
  if (!levelId) return null
  const source = queryNodes<FenceNode>(nodes as Record<string, AnyNode>, {
    type: 'fence',
    parentId: levelId,
  }).find(
    (node) =>
      node.visible !== false &&
      [node.start, node.end].some(([x, z]) => Math.hypot(start[0] - x, start[1] - z) < 0.001),
  )
  if (!source) return null
  const defaults: Record<string, unknown> = {}
  for (const field of INHERITED_FENCE_FIELDS) {
    if (source[field] !== undefined) defaults[field] = source[field]
  }
  return defaults as Partial<FenceNode>
}

/** What fences are drawn on instead of a floor, whatever tool is in hand. */
export const getFenceDrawingSurface = () => drawingSurface(undefined, drawingSurfaceId('fence'))

function getFenceDefaultsForCurrentLevel() {
  const defaults = useEditor.getState().toolDefaults.fence ?? {}
  if (typeof defaults.supportSurfaceNodeId !== 'string' || getFenceDrawingSurface()) return defaults
  const { supportSurfaceNodeId: _supportSurfaceNodeId, ...unhostedDefaults } = defaults
  return unhostedDefaults
}

const nextFenceName = (nodes: Nodes) =>
  `Fence ${queryNodes(nodes as Record<string, AnyNode>, { type: 'fence' }).length + 1}`

/** A fence as it is drawn: like the one it goes on from, else as the armed preset has it. */
export function draftFence(
  { id, parentId, path, ...line }: Pick<FenceNode, 'id' | 'parentId' | 'path'> & Partial<FenceNode>,
  nodes: Nodes,
): FenceNode {
  const start = path?.[0] ?? line.start!
  return FenceNode.parse({
    ...getFenceDefaultsForCurrentLevel(),
    ...getFenceInheritedDefaults(start, parentId, nodes),
    id,
    parentId,
    start,
    end: path?.at(-1) ?? line.end,
    path,
  })
}

/** A drawn fence with its name, on what its first point stands on. A curve follows what is under it. */
export function planDrawnFence(node: FenceNode, nodes: Nodes, drawn?: DrawnOutline) {
  const base = drawn?.run?.base
  const named = { ...node, name: nextFenceName(nodes) }
  if (node.path || !node.parentId) return { node: named }
  return {
    node: resolveFenceConstructionSupport(
      named,
      node.parentId,
      nodes as Record<string, AnyNode>,
      base && {
        supportCap: base.elevation,
        preferredSupportSlabId: base.supportSlabId,
        constructionElevation: base.sourceNodeId ? base.elevation : null,
      },
    ),
  }
}
