import {
  type AnyNodeId,
  type FenceConstructionOptions as FenceCommitOptions,
  FenceNode,
  getFenceSplineLength,
  resolveFenceConstructionSupport,
  type SceneApi,
} from '@pascal-app/core'
import {
  drawingSurface,
  drawingSurfaceId,
  isSegmentLongEnough,
  triggerSFX,
  useEditor,
  type WallPlanPoint,
} from '@pascal-app/editor'

export type FencePlanPoint = WallPlanPoint

export type FenceDraftContext = {
  sceneApi: SceneApi
  levelId: AnyNodeId | null
}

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
  context: FenceDraftContext,
  currentNodes: ReturnType<SceneApi['nodes']> = context.sceneApi.nodes(),
): Partial<FenceNode> | null {
  const { levelId } = context
  if (!levelId) return null
  const nodes = currentNodes
  const source = Object.values(nodes).find(
    (node): node is FenceNode =>
      node.type === 'fence' &&
      node.parentId === levelId &&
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

export function createFenceOnCurrentLevel(
  start: FencePlanPoint,
  end: FencePlanPoint,
  options: FenceCommitOptions | undefined,
  context: FenceDraftContext,
): FenceNode | null {
  const { sceneApi, levelId: currentLevelId } = context
  const nodes = sceneApi.nodes()

  if (!(currentLevelId && isSegmentLongEnough(start, end))) {
    return null
  }

  const fenceCount = Object.values(nodes).filter((node) => node.type === 'fence').length
  // Build parameters seeded by a placed preset (height, style, post
  // spacing, …) merge in first; `name`/`start`/`end` always win. The
  // schema parse validates and drops anything unexpected.
  const defaults = {
    ...getFenceDefaultsForCurrentLevel(),
    ...getFenceInheritedDefaults(start, context),
  }
  const authoredFence = FenceNode.parse({
    ...defaults,
    name: `Fence ${fenceCount + 1}`,
    start,
    end,
  })
  // Fences run no per-frame support election — the persisted host IS the
  // lift (absent = level floor), so elect it at commit, pointer-capped.
  const fence = resolveFenceConstructionSupport(authoredFence, currentLevelId, nodes, options)

  sceneApi.upsert(fence, currentLevelId)
  triggerSFX('sfx:structure-build')

  return fence
}

/**
 * Commit a smooth spline fence from a list of drawn control points. The
 * centerline becomes a Catmull-Rom curve through `path`; `start`/`end` are
 * pinned to the first/last point so endpoint handles, bbox, and miter
 * references stay valid. Requires >= 2 points spanning a usable distance.
 */
export function createSplineFenceOnCurrentLevel(
  path: FencePlanPoint[],
  tangents: FenceNode['tangents'] | undefined,
  context: FenceDraftContext,
): FenceNode | null {
  const { sceneApi, levelId: currentLevelId } = context
  const nodes = sceneApi.nodes()

  if (!currentLevelId || path.length < 2) {
    return null
  }
  const start = path[0]!
  const end = path[path.length - 1]!
  // A degenerate single-point-ish path (all clicks on one spot) is rejected
  // the same way a too-short straight segment is.
  if (getFenceSplineLength(path, tangents) < 0.01) {
    return null
  }

  const fenceCount = Object.values(nodes).filter((node) => node.type === 'fence').length
  const defaults = {
    ...getFenceDefaultsForCurrentLevel(),
    ...getFenceInheritedDefaults(start, context),
  }
  const authoredFence = FenceNode.parse({
    ...defaults,
    name: `Fence ${fenceCount + 1}`,
    start,
    end,
    path,
    tangents,
  })
  const fence = authoredFence

  sceneApi.upsert(fence, currentLevelId)
  triggerSFX('sfx:structure-build')

  return fence
}
