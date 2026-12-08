import {
  type AnyNode,
  buildNodeIntentHeightPatch,
  defaultI18n,
  findLevelAncestorId,
  getIntentTopConfig,
  getLocale,
  getNodeIntentBaseElevation,
  getNodeIntentCurrentHeight,
  getNodeIntentHeightRange,
  getNodeIntentPlanAnchor,
  getNodeTopBinding,
  type LevelNode,
  type LinearResizeHandle,
  type PascalI18n,
  resolveTopBindingSnap,
  type SceneApi,
  type TopBindingSnapResult,
} from '@pascal-app/core'
import { localizedLevelName } from '@pascal-app/viewer/ui'
import type { ElevationGuide3D } from '../store/use-elevation-guides'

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
 * Merges the transient effective `top` into a top-handle drag preview patch so bound nodes
 * preview the live height/top smoothly without jumping on release. Never written to authored state.
 */
export function withIntentTopPreviewPatch({
  initialNode,
  nodes,
  patch,
  height,
  snap,
}: {
  initialNode: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  patch: Partial<AnyNode>
  height: number
  snap: TopBindingSnapResult | null
}): Partial<AnyNode> {
  const existingTop = getNodeTopBinding(initialNode)
  if (snap) {
    return {
      ...patch,
      top: { ...snap.top, value: round6(snap.elevation) },
    } as Partial<AnyNode>
  }
  if (existingTop) {
    return {
      ...patch,
      top: undefined,
    } as Partial<AnyNode>
  }
  void nodes
  void height
  return patch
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
): LinearResizeHandle<AnyNode> | null {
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
    kind: 'linear-resize',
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
      if (existingTop) {
        const baseElevation = getNodeIntentBaseElevation(n, nodes)
        return {
          ...heightPatch,
          top: { ...existingTop, value: round6(baseElevation + clamped) },
        } as Partial<AnyNode>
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
  patch: Partial<AnyNode>
  snap: TopBindingSnapResult | null
  sceneApi: SceneApi
  baseCommit?: (patch: Partial<AnyNode>) => void
}): void {
  const hadTop = getNodeTopBinding(initialNode) !== undefined
  const { top: _previewTop, ...authoredPatch } = patch as Partial<AnyNode> & { top?: unknown }

  if (snap) {
    if (baseCommit) {
      baseCommit(authoredPatch as Partial<AnyNode>)
      sceneApi.update(overrideId, { top: snap.top } as Partial<AnyNode>)
    } else {
      sceneApi.update(overrideId, { ...authoredPatch, top: snap.top } as Partial<AnyNode>)
    }
    return
  }

  if (hadTop) {
    if (baseCommit) {
      // Remove `top` first so the intent settler does not overwrite the new height parameter.
      sceneApi.update(overrideId, { top: undefined } as Partial<AnyNode>)
      baseCommit(authoredPatch as Partial<AnyNode>)
    } else {
      sceneApi.update(overrideId, { ...authoredPatch, top: undefined } as Partial<AnyNode>)
    }
    return
  }

  if (baseCommit) {
    baseCommit(authoredPatch as Partial<AnyNode>)
  } else {
    sceneApi.update(overrideId, authoredPatch as Partial<AnyNode>)
  }
}
