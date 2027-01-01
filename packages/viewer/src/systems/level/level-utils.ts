import {
  type AnyNode,
  type AnyNodeId,
  EXPLODED_GAP,
  getLevelElevations,
  type ItemNode,
  isRoofLevel,
  type LevelNode,
  queryNodes,
  sceneRegistry,
  transversalKinds,
  transversalSpanOf,
  useScene,
} from '@pascal-app/core'
import {
  type SceneViewPresentation,
  sceneViewPresentationLevel,
} from '@pascal-app/core/agent-operations'
import type { Object3D } from 'three'
import type { ClippingGroup } from 'three/webgpu'
import { syncCompiledFrames } from '../../lib/compiled-frame-sync'
import { SCENE_LAYER } from '../../lib/layers'
import {
  temporarilyHideFromScene,
  temporarilyShowPresentation,
  temporarilyShowShadowOnly,
} from '../../lib/scene-visibility'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import type useViewer from '../../store/use-viewer'
import { pushCapturePresentation } from './capture-presentation-stack'
import { shadowOnlyLevels } from './shadow-only-levels'
import {
  type Storey,
  type StoreyBands,
  type StoreyCache,
  StoreyDisplay,
  StoreyJobs,
  type StoreyPose,
  type StoreyView,
  type StoreyWorkerFactory,
  storeyBands,
} from './storey-slicer'

export { EXPLODED_GAP } from '@pascal-app/core'

/** A tenth of a millimetre: nobody sees a floor travel it. */
const LANDED = 1e-4

/**
 * One frame of a floor sliding to its height. The step is clamped so a slow frame lands instead
 * of overshooting, and the floor lands once what is left cannot be seen: approaching for ever,
 * every frame moves it by a hair and redraws the shadows of the whole project.
 */
export function slideLevelY(y: number, target: number, delta: number): number {
  const next = y + (target - y) * Math.min(1, delta * 12)
  return Math.abs(target - next) < LANDED ? target : next
}

const bakedBaseY = new WeakMap<Object3D, number>()

/** Capture on artifact mount, before presentation moves the baked level. */
export function bakedLevelBaseY(object: Object3D): number {
  let y = bakedBaseY.get(object)
  if (y === undefined) {
    y = object.position.y
    bakedBaseY.set(object, y)
  }
  return y
}

/**
 * The Y a level settles at under the given presentation mode — its stacked
 * elevation plus the exploded gap. Analytic (scene store + mode), never a
 * mesh read: a level created this frame has its Object3D at y=0 until
 * LevelSystem lerps it, and a mode switch leaves meshes mid-lerp — camera
 * code framing a level must aim at the destination, not the moving target.
 */
export function getLevelPresentationY(
  levelId: string,
  nodes: Record<string, unknown>,
  levelMode: 'stacked' | 'exploded' | 'solo' | 'manual',
): number {
  const level = nodes[levelId] as LevelNode | undefined
  const baseY = getLevelElevations(nodes as never).get(levelId)?.baseY ?? 0
  const explodedExtra = levelMode === 'exploded' && level ? level.level * EXPLODED_GAP : 0
  return baseY + explodedExtra
}

/**
 * Whether a level renders this frame, and whether it renders as a
 * shadow-caster only.
 *
 * Two unrelated things hide a level and they do not compose: the author's own
 * `visible` flag (the sidebar eye), which hides the floor outright, and
 * presentation hiding — solo mode hides every level but the soloed one, and
 * the editor's level display (`hideAbove`) hides the levels above the
 * selected one. Presentation-hidden levels ABOVE the selected one stay in the
 * shadow map so the sun still shadows the selected floor through them.
 * A level the author hid never enters that shadow-caster branch: its shadows
 * on the floor below would be exactly what hiding it was meant to remove.
 *
 * A level a construction reveal is playing on (`revealing`) shows whatever the
 * presentation hides, so the animation is seen; only the author's own hiding
 * keeps it out.
 */
export function resolveLevelVisibility({
  levelMode,
  hideAbove,
  hasSelectedLevel,
  isSelected,
  index,
  selectedIndex,
  nodeVisible,
  revealing,
}: {
  levelMode: 'stacked' | 'exploded' | 'solo' | 'manual'
  hideAbove: boolean
  hasSelectedLevel: boolean
  isSelected: boolean
  index: number
  selectedIndex: number | undefined
  nodeVisible: boolean
  revealing: boolean
}): { visible: boolean; shadowOnly: boolean } {
  if (!nodeVisible) return { visible: false, shadowOnly: false }
  if (revealing) return { visible: true, shadowOnly: false }

  const hidden =
    (levelMode === 'solo' && hasSelectedLevel && !isSelected) ||
    (hideAbove && selectedIndex !== undefined && index > selectedIndex)
  const shadowOnly = hidden && selectedIndex !== undefined && index > selectedIndex
  return { visible: shadowOnly || !hidden, shadowOnly }
}

type LevelPresentation = Pick<
  ReturnType<typeof useViewer.getState>,
  'levelMode' | 'hideLevelsAboveSelection' | 'selection' | 'levelsRevealing'
>

function presentedVisibility(
  level: LevelNode,
  nodes: Record<string, AnyNode>,
  state: LevelPresentation,
) {
  const selected = state.selection.levelId ? nodes[state.selection.levelId] : undefined
  return resolveLevelVisibility({
    levelMode: state.levelMode,
    hideAbove: state.hideLevelsAboveSelection,
    hasSelectedLevel: Boolean(state.selection.levelId),
    isSelected: level.id === state.selection.levelId,
    index: level.level,
    selectedIndex: selected?.type === 'level' ? selected.level : undefined,
    nodeVisible: level.visible !== false,
    revealing: state.levelsRevealing.includes(level.id),
  })
}

/** Whether what stands on a storey is seen, not only its shadow. */
export function isLevelInView(
  level: LevelNode,
  nodes: Record<string, AnyNode>,
  state: LevelPresentation,
): boolean {
  const { visible, shadowOnly } = presentedVisibility(level, nodes, state)
  return visible && !shadowOnly
}

/** Reveal bookkeeping only invalidates consumers when a level's rendered visibility changes. */
export function levelVisibilityKey(
  nodes: Record<string, AnyNode>,
  state: LevelPresentation,
): string {
  const levels: string[] = []
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    const { visible, shadowOnly } = presentedVisibility(level, nodes, state)
    if (visible) levels.push(`${level.id}:${shadowOnly ? 'shadow' : 'visible'}`)
  }
  return JSON.stringify(levels.sort())
}

/**
 * Whether a building- or site-hosted transversal item (`shaft`, `structure`, `envelope`)
 * should be hidden under the current level presentation mode.
 *
 * - Stacked / manual with `hideAbove === false` (Preview / full house): always visible.
 * - Exploded: always hidden (multi-storey spans cannot split across exploded floor gaps).
 * - Solo on an occupied floor: hides `envelope` and `structure`; shows `shaft` only on
 *   storeys it traverses. Solo on a roof level also shows `envelope` items reaching that roof.
 * - Stacked / manual with `hideAbove === true` (Edit cutaway on a selected floor):
 *   when levels above the selected floor are hidden, hides `envelope`/`structure` items that
 *   extend above the selected floor's cut plane (`activeTopY`), and hides `shaft` items that
 *   sit entirely above it. When the highest level (e.g. Roof) is selected, nothing above is
 *   hidden, so all transversals remain visible.
 */
function isUnclippedTransversalHidden(
  role: 'shaft' | 'structure' | 'envelope',
  parentId: string | null | undefined,
  localBottomY: number,
  localTopY: number,
  nodes: Record<string, AnyNode | undefined>,
  presentation: {
    levelMode: 'stacked' | 'exploded' | 'solo' | 'manual'
    hideAbove: boolean
    selectedLevelId: string | null
  },
): boolean {
  const { levelMode, hideAbove, selectedLevelId } = presentation
  if (levelMode === 'exploded') return true
  if (levelMode !== 'solo' && !hideAbove) return false
  if (!selectedLevelId) return false

  const activeLevel = nodes[selectedLevelId]
  if (activeLevel?.type !== 'level') return false
  const elev = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(activeLevel.id)
  if (!elev) return false

  const buildingId = activeLevel.parentId
  const activeBuilding = buildingId ? nodes[buildingId] : undefined
  const activeBuildingY =
    activeBuilding?.type === 'building' ? (activeBuilding.position?.[1] ?? 0) : 0

  const itemParent = parentId ? nodes[parentId] : undefined
  const itemParentWorldY = itemParent?.type === 'building' ? (itemParent.position?.[1] ?? 0) : 0
  const parentOffsetY = parentId === buildingId ? 0 : itemParentWorldY - activeBuildingY
  const bottomY = localBottomY + parentOffsetY
  const topY = localTopY + parentOffsetY

  const roofSelected = isRoofLevel(activeLevel)
  const activeTopY = roofSelected ? Number.POSITIVE_INFINITY : elev.baseY + elev.height
  const EPS = 0.05

  if (levelMode === 'solo') {
    if (role === 'shaft') {
      return Math.min(topY, activeTopY) - Math.max(bottomY, elev.baseY) <= EPS
    }
    if (role === 'envelope' && roofSelected) {
      return topY <= elev.baseY + EPS
    }
    return true
  }

  // Stacked / manual with hideAbove: only cut when levels strictly above activeLevel exist.
  let hasLevelAbove = false
  if (buildingId) {
    for (const candidate of Object.values(nodes)) {
      if (
        candidate?.type === 'level' &&
        candidate.parentId === buildingId &&
        candidate.level > activeLevel.level
      ) {
        hasLevelAbove = true
        break
      }
    }
  }
  if (!hasLevelAbove) return false

  if (role === 'shaft') {
    return bottomY >= activeTopY - EPS
  }
  return topY > activeTopY + EPS
}

export function isTransversalHiddenByPresentation(
  item: Pick<ItemNode, 'transversal' | 'parentId' | 'position' | 'scale' | 'asset'>,
  nodes: Record<string, AnyNode | undefined>,
  presentation: {
    levelMode: 'stacked' | 'exploded' | 'solo' | 'manual'
    hideAbove: boolean
    selectedLevelId: string | null
  },
): boolean {
  const kind = item.transversal
  if (!kind) return false
  const itemH = (item.asset?.dimensions?.[1] ?? 0) * (item.scale?.[1] ?? 1)
  return isUnclippedTransversalHidden(
    kind,
    item.parentId,
    item.position[1],
    item.position[1] + itemH,
    nodes,
    presentation,
  )
}

/**
 * How a transversal item presents under the current level mode: whether it draws, and the
 * world-space Y band (`clipBand`) a `ClippingGroup` slices it to so the selected floor's slice
 * of a multi-storey shell, structure or shaft stays visible instead of disappearing whole.
 *
 * - Exploded fallback while no static display is mounted. LevelSystem and capture replace
 *   this coarse loading state with the actual slices after placement.
 * - Stacked / manual without `hideAbove`, or no selected level: whole and unclipped.
 * - Solo: hidden when the item does not overlap the selected storey; otherwise clipped to that
 *   storey's band (open-topped on a roof level).
 * - Stacked / manual with `hideAbove`: items entirely above the cut plane hide, items crossing
 *   it are clipped at the cut plane; nothing is cut when no level sits above the selected one.
 */
export type TransversalPresentation = {
  visible: boolean
  clipBand: { minY: number | null; maxY: number | null } | null
}

const WHOLE: TransversalPresentation = { visible: true, clipBand: null }
const HIDDEN: TransversalPresentation = { visible: false, clipBand: null }

export function resolveTransversalPresentation(
  item:
    | AnyNode
    | (Pick<ItemNode, 'transversal' | 'parentId' | 'position' | 'scale' | 'asset'> & {
        type: string
      }),
  nodes: Record<string, AnyNode | undefined>,
  presentation: {
    levelMode: 'stacked' | 'exploded' | 'solo' | 'manual'
    hideAbove: boolean
    selectedLevelId: string | null
  },
): TransversalPresentation {
  const span = transversalSpanOf(item as AnyNode, nodes as Record<string, AnyNode>)
  if (!span) return WHOLE
  const { levelMode, hideAbove, selectedLevelId } = presentation
  if (levelMode === 'exploded') return span.exploded === 'whole' ? WHOLE : HIDDEN
  if ((levelMode !== 'solo' && !hideAbove) || !selectedLevelId) return WHOLE

  const activeLevel = nodes[selectedLevelId]
  if (activeLevel?.type !== 'level') return WHOLE
  const elev = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(activeLevel.id)
  if (!elev) return WHOLE

  const buildingId = activeLevel.parentId
  const activeBuilding = buildingId ? nodes[buildingId] : undefined
  const activeBuildingY =
    activeBuilding?.type === 'building' ? (activeBuilding.position?.[1] ?? 0) : 0

  const itemParent = item.parentId ? nodes[item.parentId] : undefined
  const itemParentWorldY = itemParent?.type === 'building' ? (itemParent.position?.[1] ?? 0) : 0
  const parentOffsetY = itemParentWorldY - activeBuildingY
  const bottomY = span.bottomY + parentOffsetY
  const topY = span.topY + parentOffsetY

  const roofSelected = isRoofLevel(activeLevel)
  const activeTopY = roofSelected ? Number.POSITIVE_INFINITY : elev.baseY + elev.height
  const EPS = 0.05
  const worldMinY = activeBuildingY + elev.baseY
  const worldMaxY = roofSelected ? null : activeBuildingY + elev.baseY + elev.height

  if (levelMode === 'solo') {
    if (Math.min(topY, activeTopY) - Math.max(bottomY, elev.baseY) <= EPS) return HIDDEN
    return { visible: true, clipBand: { minY: worldMinY, maxY: worldMaxY } }
  }

  let hasLevelAbove = false
  if (buildingId) {
    for (const candidate of Object.values(nodes)) {
      if (
        candidate?.type === 'level' &&
        candidate.parentId === buildingId &&
        candidate.level > activeLevel.level
      ) {
        hasLevelAbove = true
        break
      }
    }
  }
  if (!hasLevelAbove) return WHOLE
  if (bottomY >= activeTopY - EPS) return HIDDEN
  if (topY > activeTopY + EPS) return { visible: true, clipBand: { minY: null, maxY: worldMaxY } }
  return WHOLE
}

function* transversalIds() {
  for (const kind of transversalKinds()) {
    yield* sceneRegistry.byType[kind] ?? []
  }
}

/** Plane constants that leave everything unclipped. */
const TRANSVERSAL_CLIP_OPEN = 1e6

type TransversalClipState = {
  enabled: boolean
  top: number
  bottom: number
  mask: number
}

function transversalClipGroup(obj: Object3D): ClippingGroup | undefined {
  const group = obj.userData.transversalClipGroup as ClippingGroup | undefined
  return group?.isClippingGroup && group.clippingPlanes.length >= 2 ? group : undefined
}

function readClipState(group: ClippingGroup): TransversalClipState {
  return {
    enabled: group.enabled,
    top: group.clippingPlanes[0]!.constant,
    bottom: group.clippingPlanes[1]!.constant,
    mask: group.layers.mask,
  }
}

function writeClipState(group: ClippingGroup, state: TransversalClipState) {
  group.enabled = state.enabled
  group.clippingPlanes[0]!.constant = state.top
  group.clippingPlanes[1]!.constant = state.bottom
  group.layers.mask = state.mask
}

/**
 * Clip state of a transversal `ClippingGroup` for a presentation. Plane 0 is `(0,-1,0)` (keeps
 * `y <= maxY`), plane 1 is `(0,1,0)` (keeps `y >= minY`); the renderer keeps points where
 * `normal·p + constant >= 0`.
 */
function transversalClipState(presentation: TransversalPresentation): TransversalClipState {
  const band = presentation.visible ? presentation.clipBand : null
  const enabled = band !== null && (band.minY !== null || band.maxY !== null)
  return {
    enabled,
    top: band?.maxY ?? TRANSVERSAL_CLIP_OPEN,
    bottom: band?.minY != null ? -band.minY : TRANSVERSAL_CLIP_OPEN,
    mask: enabled ? -1 : 1 << SCENE_LAYER,
  }
}

type SceneNodes = ReturnType<typeof useScene.getState>['nodes']
type Elevations = ReturnType<typeof getLevelElevations>
type Presentation = Parameters<typeof resolveTransversalPresentation>[2]
const plans = new WeakMap<Elevations, Map<string | null, StoreyBands>>()

function buildingPlans(nodes: SceneNodes, elevations: Elevations) {
  const cached = plans.get(elevations)
  if (cached) return cached
  const stacks = new Map<string | null, Storey[]>()
  for (const [id, elevation] of elevations) {
    const node = nodes[id as AnyNodeId]
    if (node?.type !== 'level') continue
    const levels = stacks.get(elevation.buildingId) ?? []
    levels.push({ id, ...elevation, roof: isRoofLevel(node) })
    stacks.set(elevation.buildingId, levels)
  }
  const result = new Map<string | null, StoreyBands>()
  for (const [id, levels] of stacks) {
    const plan = storeyBands(levels)
    if (plan) result.set(id, plan)
  }
  plans.set(elevations, result)
  return result
}

const mountedDisplays = new WeakMap<Object3D, StoreyDisplay>()

// During a nested capture the outer display stays alive but completely outside the graph.
// Export therefore sees exactly the authored topology, even when exporting from exploded.
function suspendDisplay(obj: Object3D) {
  const display = mountedDisplays.get(obj)
  if (!display) return
  mountedDisplays.delete(obj)
  const resume = display.suspend()
  return () => {
    resume()
    mountedDisplays.set(obj, display)
  }
}

export class StoreyPresentation {
  private readonly jobs: StoreyJobs
  private readonly cache: StoreyCache = new WeakMap()
  private readonly active = new Map<Object3D, { id: AnyNodeId; display: StoreyDisplay }>()

  /** Pass null for a deterministic synchronous presentation. Captures always run synchronously. */
  constructor(createWorker?: StoreyWorkerFactory | null) {
    this.jobs = new StoreyJobs(createWorker)
  }

  update(
    nodes: SceneNodes,
    elevations: Elevations,
    state: Presentation,
    revealing: readonly string[],
    capture = false,
  ) {
    const { levelMode, hideAbove, selectedLevelId } = state
    const selected = selectedLevelId ? nodes[selectedLevelId as AnyNodeId] : undefined
    const datum = selected?.type === 'level' ? elevations.get(selected.id) : undefined
    const cut = datum && (levelMode === 'solo' || hideAbove)
    if (levelMode !== 'exploded' && !cut) {
      this.dispose()
      return
    }

    const stacks = buildingPlans(nodes, elevations)
    const poses = new Map<string, StoreyPose>()
    for (const [id, level] of elevations) {
      const current = capture ? undefined : sceneRegistry.nodes.get(id)
      const delta = levelMode === 'exploded' ? level.ordinal * EXPLODED_GAP : 0
      poses.set(id, {
        offset: current ? current.position.y - level.baseY : delta,
        visible: nodes[id as AnyNodeId]?.visible !== false,
        revealing: revealing.includes(id),
      })
    }
    const seen = new Set<Object3D>()
    for (const id of transversalIds()) {
      const item = nodes[id as AnyNodeId]
      if (!item) continue
      const span = transversalSpanOf(item, nodes)
      if (!span?.sliceable) continue
      const root = sceneRegistry.nodes.get(id)
      if (!root || item.visible === false) continue
      const parent = item.parentId ? nodes[item.parentId as AnyNodeId] : undefined
      const buildingId =
        parent?.type === 'building'
          ? parent.id
          : stacks.size === 1
            ? stacks.keys().next().value
            : undefined
      if (buildingId === undefined || (cut && datum.buildingId !== buildingId)) continue
      const plan = stacks.get(buildingId)
      if (!plan) continue
      const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
      const view: StoreyView = {
        plan,
        poses,
        originY:
          parent?.type === 'site' && building?.type === 'building' ? -building.position[1] : 0,
        minY: cut && levelMode === 'solo' ? datum.baseY : -Infinity,
        maxY:
          cut &&
          selected?.type === 'level' &&
          !isRoofLevel(selected) &&
          (levelMode === 'solo' || datum.ordinal < plan.highest)
            ? datum.baseY + datum.height
            : Infinity,
      }
      const display = this.active.get(root)?.display ?? new StoreyDisplay(this.cache)
      // During a cold cut keep the original shell drawable, including in Exploded
      // where the coarse item presentation would otherwise hide the whole root.
      if (!display.update(root, view, capture ? undefined : this.jobs)) continue
      seen.add(root)
      this.active.set(root, { id: id as AnyNodeId, display })
      mountedDisplays.set(root, display)
      root.visible = true
      const clip = transversalClipGroup(root)
      if (clip) {
        // Capture clients also read these world-space bounds. Keep them available
        // without enabling a shader clip on already separated geometry.
        clip.enabled = false
        clip.layers.mask = 1 << SCENE_LAYER
        if (capture) {
          const y = building?.type === 'building' ? building.position[1] : 0
          clip.clippingPlanes[0]!.constant =
            view.maxY === Infinity ? TRANSVERSAL_CLIP_OPEN : y + view.maxY
          clip.clippingPlanes[1]!.constant =
            view.minY === -Infinity ? TRANSVERSAL_CLIP_OPEN : -(y + view.minY)
        }
      }
    }
    this.jobs.finishFrame()
    for (const [obj, entry] of this.active) {
      if (seen.has(obj)) continue
      this.remove(obj, entry.display)
      const node = nodes[entry.id]
      if (!node) continue
      const fallback = resolveTransversalPresentation(node, nodes, state)
      obj.visible = node.visible !== false && fallback.visible
      const clip = transversalClipGroup(obj)
      if (clip) writeClipState(clip, transversalClipState(fallback))
    }
  }

  private remove(root: Object3D, display: StoreyDisplay) {
    if (mountedDisplays.get(root) === display) mountedDisplays.delete(root)
    display.dispose()
    this.active.delete(root)
  }

  dispose() {
    this.jobs.dispose()
    for (const [root, { display }] of this.active) this.remove(root, display)
  }
}

/**
 * Instantly snaps all level Objects3D to their true stacked Y positions
 * (ignores levelMode — always uses stacked, no exploded gap). Presentation
 * hiding is undone with it, but a level the author hid stays hidden: the
 * capture has to match the export, which prunes it.
 *
 * Returns a restore function that reverts each level's Y to what it was
 * before the snap, so lerp animations in LevelSystem can continue undisturbed.
 *
 * Usage:
 *   const restore = snapLevelsToTruePositions()
 *   renderer.render(scene, camera)
 *   restore()
 */
export function snapLevelsToTruePositions({
  readOnly = false,
}: {
  readOnly?: boolean
} = {}): () => void {
  const nodes = useScene.getState().nodes

  type LevelEntry = {
    obj: NonNullable<ReturnType<typeof sceneRegistry.nodes.get>>
    levelId: string
    nodeVisible: boolean
  }

  const entries: LevelEntry[] = []
  sceneRegistry.byType.level!.forEach((levelId) => {
    const obj = sceneRegistry.nodes.get(levelId)
    const level = nodes[levelId as LevelNode['id']] as LevelNode | undefined
    if (obj && level) {
      entries.push({
        levelId,
        obj,
        nodeVisible: level.visible !== false,
      })
    }
  })
  const levelElevations = getLevelElevations(nodes)

  // Snapshot current Y and visibility so we can restore them after the render
  const snapshot = new Map(
    entries.map(({ levelId, obj }) => [levelId, { y: obj.position.y, visible: obj.visible }]),
  )

  // Also restore transversal items hidden by level presentation (solo / exploded / hideAbove)
  // while preserving author-hidden `node.visible === false`.
  const transversalEntries: Array<{
    obj: Object3D
    resume: (() => void) | undefined
    prevVisible: boolean
    nodeVisible: boolean
    clipGroup: ClippingGroup | undefined
    prevClip: TransversalClipState | undefined
  }> = []
  for (const itemId of transversalIds()) {
    const node = nodes[itemId as AnyNodeId]
    if (!node || !transversalSpanOf(node, nodes)) continue
    const obj = sceneRegistry.nodes.get(itemId)
    if (!obj) continue
    const clipGroup = transversalClipGroup(obj)
    transversalEntries.push({
      obj,
      resume: suspendDisplay(obj),
      prevVisible: obj.visible,
      nodeVisible: node.visible !== false,
      clipGroup,
      prevClip: clipGroup ? readClipState(clipGroup) : undefined,
    })
  }

  // Snap to true stacked positions and undo presentation hiding — including
  // the levels kept shadow-caster-only above the selected level.
  const shadowOnly = entries.filter(({ obj }) => shadowOnlyLevels.has(obj))
  for (const { levelId, obj, nodeVisible } of entries) {
    obj.position.y = levelElevations.get(levelId)?.baseY ?? 0
    obj.visible = nodeVisible
  }
  for (const entry of transversalEntries) {
    entry.obj.visible = entry.nodeVisible
    if (entry.clipGroup) writeClipState(entry.clipGroup, transversalClipState(WHOLE))
  }
  const restoreMasks = readOnly ? shadowOnly.map(({ obj }) => temporarilyShowShadowOnly(obj)) : []
  if (!readOnly) for (const { obj } of shadowOnly) clearShadowOnly(obj)

  const restoreState = (sync: boolean) => {
    for (const { levelId, obj } of entries) {
      const saved = snapshot.get(levelId)
      if (saved !== undefined) {
        obj.position.y = saved.y
        obj.visible = saved.visible
      }
    }
    for (const entry of transversalEntries) {
      entry.resume?.()
      entry.obj.visible = entry.prevVisible
      if (entry.clipGroup && entry.prevClip) writeClipState(entry.clipGroup, entry.prevClip)
    }
    if (readOnly) for (const restore of restoreMasks.reverse()) restore()
    else for (const { obj } of shadowOnly) applyShadowOnly(obj)
    if (sync) syncCompiledFrames()
  }

  try {
    syncCompiledFrames()
  } catch (error) {
    restoreState(false)
    try {
      syncCompiledFrames()
    } catch {
      // Preserve the original failure if resynchronization throws again.
    }
    throw error
  }
  return () => restoreState(true)
}

/** The viewer's settled level presentation for one render, without changing saved preferences. */
export function presentLevelsForCapture(presentation: SceneViewPresentation): () => void {
  const nodes = useScene.getState().nodes
  const selected = sceneViewPresentationLevel(nodes, presentation)
  if (
    selected &&
    (!sceneRegistry.nodes.has(selected.id) || !sceneRegistry.byType.level?.has(selected.id))
  )
    throw new Error('The level to capture is not ready in this renderer. Try again.')
  const restores: Array<() => void> = []
  const unwind = (sync: boolean) => {
    for (const restore of restores.reverse()) restore()
    if (sync) syncCompiledFrames()
  }
  // Reserve the LIFO stack slot before any scene mutation or sync callback so a reentrant release
  // of an outer capture during setup marks the outer frame instead of draining underneath us.
  const release = pushCapturePresentation(() => unwind(true))
  try {
    restores.push(snapLevelsToTruePositions({ readOnly: true }))
    for (const levelId of sceneRegistry.byType.level ?? []) {
      const obj = sceneRegistry.nodes.get(levelId)
      const level = nodes[levelId as LevelNode['id']]
      if (!obj || level?.type !== 'level') continue
      obj.position.y = getLevelPresentationY(levelId, nodes, presentation.mode)
      const { visible, shadowOnly } = resolveLevelVisibility({
        levelMode: presentation.mode,
        hideAbove: false,
        hasSelectedLevel: Boolean(selected),
        isSelected: level.id === selected?.id,
        index: level.level,
        selectedIndex: selected?.type === 'level' ? selected.level : undefined,
        nodeVisible: level.visible !== false,
        revealing: false,
      })
      obj.visible = visible
      restores.push(
        level.id === selected?.id
          ? temporarilyShowPresentation(obj)
          : temporarilyShowShadowOnly(obj),
      )
      if (shadowOnly) restores.push(temporarilyHideFromScene(obj, 'shadow-only'))
    }
    const levelPresentation = {
      levelMode: presentation.mode,
      hideAbove: false,
      selectedLevelId: selected?.id ?? null,
    }
    if (presentation.mode !== 'stacked') {
      const slices = new StoreyPresentation()
      slices.update(nodes, getLevelElevations(nodes), levelPresentation, [], true)
      restores.push(() => slices.dispose())
    }
    for (const itemId of transversalIds()) {
      const item = nodes[itemId as AnyNodeId]
      if (!item) continue
      const span = transversalSpanOf(item, nodes)
      if (!span) continue
      const obj = sceneRegistry.nodes.get(itemId)
      if (!obj || mountedDisplays.has(obj)) continue
      const clipGroup = transversalClipGroup(obj)
      if (!clipGroup) {
        if (levelPresentation.levelMode === 'exploded') {
          obj.visible = item.visible !== false && span.exploded === 'whole'
          continue
        }
        if (!span.unclippedRole) continue
        const hidden = isUnclippedTransversalHidden(
          span.unclippedRole,
          item.parentId,
          span.bottomY,
          span.topY,
          nodes,
          levelPresentation,
        )
        obj.visible = item.visible !== false && !hidden
        continue
      }
      const pres = resolveTransversalPresentation(item, nodes, levelPresentation)
      const prevClip = readClipState(clipGroup)
      restores.push(() => writeClipState(clipGroup, prevClip))
      obj.visible = item.visible !== false && pres.visible
      writeClipState(clipGroup, transversalClipState(pres))
    }
    syncCompiledFrames()
  } catch (error) {
    try {
      release()
    } catch {
      // Preserve the original setup failure.
    }
    throw error
  }
  return release
}
