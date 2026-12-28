import {
  type AnyNode,
  EXPLODED_GAP,
  getLevelElevations,
  type LevelNode,
  queryNodes,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  type SceneViewPresentation,
  sceneViewPresentationLevel,
} from '@pascal-app/core/agent-operations'
import type { Object3D } from 'three'
import { syncCompiledFrames } from '../../lib/compiled-frame-sync'
import {
  temporarilyHideFromScene,
  temporarilyShowPresentation,
  temporarilyShowShadowOnly,
} from '../../lib/scene-visibility'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import type useViewer from '../../store/use-viewer'
import { shadowOnlyLevels } from './shadow-only-levels'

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

  // Snap to true stacked positions and undo presentation hiding — including
  // the levels kept shadow-caster-only above the selected level.
  const shadowOnly = entries.filter(({ obj }) => shadowOnlyLevels.has(obj))
  for (const { levelId, obj, nodeVisible } of entries) {
    obj.position.y = levelElevations.get(levelId)?.baseY ?? 0
    obj.visible = nodeVisible
  }
  const restoreMasks = readOnly ? shadowOnly.map(({ obj }) => temporarilyShowShadowOnly(obj)) : []
  if (!readOnly) for (const { obj } of shadowOnly) clearShadowOnly(obj)

  syncCompiledFrames()
  return () => {
    for (const { levelId, obj } of entries) {
      const saved = snapshot.get(levelId)
      if (saved !== undefined) {
        obj.position.y = saved.y
        obj.visible = saved.visible
      }
    }
    if (readOnly) for (const restore of restoreMasks.reverse()) restore()
    else for (const { obj } of shadowOnly) applyShadowOnly(obj)
    syncCompiledFrames()
  }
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
  const restores = [snapLevelsToTruePositions({ readOnly: true })]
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
      level.id === selected?.id ? temporarilyShowPresentation(obj) : temporarilyShowShadowOnly(obj),
    )
    if (shadowOnly) restores.push(temporarilyHideFromScene(obj, 'shadow-only'))
  }
  syncCompiledFrames()
  return () => {
    for (const restore of restores.reverse()) restore()
    syncCompiledFrames()
  }
}
