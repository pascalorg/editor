import {
  type AnyNode,
  areSemanticValuesEqual,
  buildNodeIntentHeightPatch,
  defaultI18n,
  derivedParts,
  type ExtentHandle,
  findLevelAncestorId,
  getIntentTopConfig,
  getLocale,
  getNodeIntentBaseElevation,
  getNodeIntentCurrentHeight,
  getNodeIntentHeightRange,
  getNodeIntentPlanAnchor,
  getNodeTopBinding,
  type IntentGet,
  isNativeWall,
  type LevelNode,
  type PascalI18n,
  resolveTopBindingSnap,
  type SceneApi,
  type TopBindingSnapResult,
  topFact,
  topFollowOf,
  wallUnderRoof,
} from '@pascal-app/core'
import { localizedLevelName } from '@pascal-app/viewer/ui'
import type { ElevationGuide3D } from '../store/use-elevation-guides'
import { nodeWith, patchWith } from './node-with'

const DEFAULT_TOP_HANDLE_OFFSET = 0.15

function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return Object.is(rounded, -0) ? 0 : rounded
}

export function formatVerticalDatumLabel(
  targetNode: AnyNode,
  feature: string,
  i18n: PascalI18n = defaultI18n,
  locale: string = getLocale(),
): string {
  const targetName =
    targetNode.type === 'level'
      ? localizedLevelName(targetNode as LevelNode, i18n, locale)
      : (targetNode.name ?? targetNode.id)
  if (feature === 'top') {
    return i18n._({
      id: 'editor.intent.datumTop',
      message: '{target} top',
      values: { target: targetName },
    })
  }
  if (feature === 'underside') {
    return i18n._({
      id: 'editor.intent.datumUnderside',
      message: '{target} underside',
      values: { target: targetName },
    })
  }
  if (feature === 'elevation') {
    return i18n._({
      id: 'editor.intent.datumElevation',
      message: '{target} floor',
      values: { target: targetName },
    })
  }
  return targetName
}

export function getIntentNodeBaseElevation(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): number {
  return getNodeIntentBaseElevation(node, nodes)
}

/**
 * Generates the standard `linear-resize` Y top handle for any kind declaring
 * `intent.top` that does not already provide an `axis: 'y'` resize handle.
 * Kind-specific geometry and limits come exclusively from `def.intent.top`
 * metadata (E-002), using the existing `linear-resize` handle kind.
 */
export function buildIntentTopHandleDescriptor(
  node: AnyNode,
  sceneApi: SceneApi,
): ExtentHandle<AnyNode> | null {
  const topConfig = getIntentTopConfig(node)
  if (!topConfig) return null

  const placement = topConfig.handlePlacement ?? {
    position: (n: AnyNode, api: SceneApi) => [
      0,
      getNodeIntentCurrentHeight(n, api.nodes()) + DEFAULT_TOP_HANDLE_OFFSET,
      0,
    ],
  }

  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    direction: 1,
    cursor: 'ns-resize',
    ...(topConfig.measureLabel ? { measureLabel: topConfig.measureLabel } : {}),
    ...(topConfig.gridSnap ? { gridSnap: true } : {}),
    min: (n, api) => getNodeIntentHeightRange(n, api.nodes(), { surface: 'handle' }).min,
    max: (n, api) => getNodeIntentHeightRange(n, api.nodes(), { surface: 'handle' }).max,
    currentValue: (n) => getNodeIntentCurrentHeight(n, sceneApi.nodes()),
    apply: (n, value, api) => {
      const nodes = (api ?? sceneApi).nodes()
      const { min, max } = getNodeIntentHeightRange(n, nodes, { surface: 'handle' })
      const clamped = round6(Math.min(max, Math.max(min, value)))
      const heightPatch = buildNodeIntentHeightPatch(n, nodes, clamped)
      const existingTop = getNodeTopBinding(n)
      if (existingTop && !Object.hasOwn(heightPatch, 'top')) {
        const baseElevation = getNodeIntentBaseElevation(n, nodes)
        return patchWith(heightPatch, {
          top: { ...existingTop, value: round6(baseElevation + clamped) },
        })
      }
      return heightPatch
    },
    placement,
  }
}

export type IntentTopDragStep = {
  height: number
  snap: TopBindingSnapResult | null
  willUnbind: boolean
  guide: ElevationGuide3D | null
}

/**
 * Pure step evaluation for any top-handle drag on a kind declaring `intent.top`.
 * Snaps to vertical datums from `DATUM_REGISTRY` and produces a filled binding guide
 * when snapped (or unbind guide when dragging a bound top off its datum).
 */
export function resolveIntentTopDragStep({
  initialNode,
  nodes,
  rawHeight,
  snapActive,
  i18n = defaultI18n,
  locale = getLocale(),
}: {
  initialNode: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  rawHeight: number
  snapActive: boolean
  i18n?: PascalI18n
  locale?: string
}): IntentTopDragStep {
  const { min, max } = getNodeIntentHeightRange(initialNode, nodes, { surface: 'handle' })
  const baseElevation = getNodeIntentBaseElevation(initialNode, nodes)
  const clampedRaw = Math.min(max, Math.max(min, rawHeight))
  const snap = snapActive
    ? resolveTopBindingSnap({
        node: initialNode,
        nodes,
        proposedHeight: clampedRaw,
        baseElevation,
        minHeight: min,
      })
    : null

  const hadTop = getNodeTopBinding(initialNode) !== undefined
  const levelId = findLevelAncestorId(initialNode.id, nodes as Record<string, AnyNode>)
  const anchor = getNodeIntentPlanAnchor(initialNode, nodes)

  if (snap && levelId) {
    return {
      height: snap.height,
      snap,
      willUnbind: false,
      guide: {
        ownerId: initialNode.id,
        levelId,
        center: anchor.center,
        direction: anchor.direction,
        elevation: snap.elevation,
        label: formatVerticalDatumLabel(snap.targetNode, snap.datum.feature, i18n, locale),
        binding: true,
        datum: snap.datum,
        willUnbind: false,
      },
    }
  }

  if (hadTop && levelId) {
    return {
      height: clampedRaw,
      snap: null,
      willUnbind: true,
      guide: {
        ownerId: initialNode.id,
        levelId,
        center: anchor.center,
        direction: anchor.direction,
        elevation: baseElevation + clampedRaw,
        label: i18n._({ id: 'editor.intent.unbindPreview', message: 'Unbind' }),
        binding: false,
        willUnbind: true,
      },
    }
  }

  return {
    height: clampedRaw,
    snap: null,
    willUnbind: false,
    guide: null,
  }
}

/** The fields a top-handle drag stores: the height, and the datum it was let go on or left. */
export function intentTopDragFields(
  initialNode: AnyNode,
  patch: Partial<AnyNode>,
  snap: TopBindingSnapResult | null,
  nodes: Readonly<Record<string, AnyNode>>,
): Partial<AnyNode> {
  if (
    !snap &&
    (getNodeTopBinding(initialNode) === undefined ||
      (Object.hasOwn(patch, 'top') && !getNodeTopBinding(patch as AnyNode)))
  )
    return patch
  if (snap) return patchWith(patch, { top: snap.top })
  // A preview can still carry the old binding alongside the new height.
  const { top: _, ...height } = patch as Partial<AnyNode> & { top?: unknown }
  return patchWith(
    { top: undefined },
    topFollowOf(initialNode)?.release(initialNode, nodes),
    height,
  )
}

/**
 * What the scene shows of those fields once they settle, for the preview. Overrides merge across
 * drag ticks: every field a datum caught on the way may have set is given.
 */
export function withIntentTopPreviewPatch({
  patch,
  snap,
  initialNode,
  nodes,
}: {
  patch: Partial<AnyNode>
  snap: TopBindingSnapResult | null
  initialNode: AnyNode
  nodes: Readonly<Record<string, AnyNode>>
}): Partial<AnyNode> {
  const fields = { top: undefined, ...intentTopDragFields(initialNode, patch, snap, nodes) }
  if (!isNativeWall(initialNode)) {
    return (
      snap && derivedParts(nodeWith(initialNode, fields)).top
        ? { ...fields, top: { ...snap.top, value: round6(snap.elevation) } }
        : fields
    ) as Partial<AnyNode>
  }
  const { topProfile, endHeightOffset } = initialNode
  if (!snap) return patchWith({ topProfile, endHeightOffset }, fields)
  const under = wallUnderRoof(nodeWith(initialNode, { top: snap.top }), nodes)
  return patchWith(
    fields,
    under ?? {
      top: { ...snap.top, value: round6(snap.elevation) },
      topProfile: undefined,
      endHeightOffset,
    },
  )
}

/** Whether a top was changed since it was taken hold of: a drag of it no longer says what it shows. */
export const topChangedSince = (held: AnyNode, now: AnyNode | undefined, get: IntentGet): boolean =>
  !now || !areSemanticValuesEqual(topFact(held, get), topFact(now, get))

/**
 * Commits a top-handle drag for any `intent.top` node with zero dialogs:
 * - Snapped to a vertical datum -> writes authored `top` (and height patch) in one step.
 * - Previously bound top dragged off-datum -> removes `top` first so the height patch persists.
 * - Unbound top dragged freely -> commits only the height patch.
 */
export function commitIntentTopDrag({
  initialNode,
  overrideId,
  patch,
  snap,
  sceneApi,
  baseCommit,
}: {
  initialNode: AnyNode
  overrideId: AnyNode['id']
  /** What the last tick was given, before it was dressed for the preview. */
  patch: Partial<AnyNode>
  snap: TopBindingSnapResult | null
  sceneApi: SceneApi
  baseCommit?: (patch: Partial<AnyNode>) => void
}): void {
  const data = intentTopDragFields(
    initialNode,
    patch,
    snap,
    sceneApi.nodes(),
  ) as Partial<AnyNode> & { top?: unknown }
  if (!baseCommit) {
    sceneApi.update(overrideId, data)
    return
  }
  const { top, ...height } = data
  // Remove `top` first so the intent settler does not overwrite the new height parameter.
  if ('top' in data && !snap) sceneApi.update(overrideId, { top } as Partial<AnyNode>)
  baseCommit(height as Partial<AnyNode>)
  if (snap) sceneApi.update(overrideId, { top } as Partial<AnyNode>)
}
