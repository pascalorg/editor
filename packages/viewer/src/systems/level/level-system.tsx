import { getLevelElevations, type LevelNode, sceneRegistry } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import type { Object3D } from 'three'
import { liveFrameNodes } from '../../lib/element-group-transform'
import { getLayoutRevision, isLayoutObserved } from '../../lib/layer-pass'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import useViewer from '../../store/use-viewer'
import { easedLift, reducedMotion, stepExplosion } from '../../ui/lib/assembly-motion'
import { heldLevelY } from './level-hold'
import {
  EXPLODED_GAP,
  resolveLevelVisibility,
  StoreyPresentation,
  slideLevelY,
} from './level-utils'
import { bumpManagedLinkedProxy, managedLinkedProxyVersions } from './linked-proxy-versions'
import { shadowOnlyLevels } from './shadow-only-levels'

const placed = new WeakSet<object>()
/** Layout revision right after a level was last made shadow-only (see layer-pass.ts). */
const shadowOnlyAt = new WeakMap<object, number>()
let cachedNodesRef: unknown
let cachedLevelElevations: ReturnType<typeof getLevelElevations> = new Map()

function readLevelElevations(nodes: Parameters<typeof getLevelElevations>[0]) {
  if (cachedNodesRef !== nodes) {
    cachedNodesRef = nodes
    cachedLevelElevations = getLevelElevations(nodes)
  }
  return cachedLevelElevations
}

function bumpChildManagedProxies(level: Object3D) {
  for (const child of level.children) {
    if (managedLinkedProxyVersions.has(child)) bumpManagedLinkedProxy(child)
  }
}

function sceneRoot(object: Object3D): Object3D {
  let root = object
  while (root.parent) root = root.parent
  return root
}

export const LevelSystem = () => {
  const storeys = useMemo(() => new StoreyPresentation(), [])
  useEffect(() => () => storeys.dispose(), [storeys])
  const progress = useRef<number | null>(null)
  const reduce = useRef(false)
  useFrame(({ invalidate }, delta) => {
    const nodes = liveFrameNodes()
    const {
      levelMode,
      walkthroughMode,
      hideLevelsAboveSelection: hideAbove,
      selection,
      levelsRevealing,
    } = useViewer.getState()
    const selectedLevel = selection.levelId

    const levelElevations = readLevelElevations(nodes)
    type LevelEntry = {
      levelId: string
      index: number
      obj: NonNullable<ReturnType<typeof sceneRegistry.nodes.get>>
    }
    const entries: LevelEntry[] = []
    sceneRegistry.byType.level!.forEach((levelId) => {
      const obj = sceneRegistry.nodes.get(levelId)
      const level = nodes[levelId as LevelNode['id']] as LevelNode | undefined
      if (obj && level) {
        entries.push({
          levelId,
          index: level.level,
          obj,
        })
      }
    })

    // A level that has just mounted (a restored floor, a new storey) cuts every level to its height
    // together: sliding them from where they were would run the floor and the levels above through
    // each other.
    const appeared = entries.some(({ obj }) => !placed.has(obj))
    const exploded = levelMode === 'exploded'
    const goal = exploded ? 1 : 0
    const from = progress.current ?? goal
    const moving = !appeared && levelMode !== 'solo' && from !== goal
    if (moving && (from === 0 || from === 1)) reduce.current = reducedMotion()
    const t = moving ? stepExplosion(from, exploded, delta, reduce.current) : goal
    progress.current = t
    if (t !== goal) invalidate()
    const selectedIndex = selectedLevel
      ? entries.find((e) => e.levelId === selectedLevel)?.index
      : undefined
    for (const { levelId, index, obj } of entries) {
      const level = nodes[levelId as LevelNode['id']] as LevelNode | undefined
      const baseY = levelElevations.get(levelId)?.baseY ?? 0
      const explodedExtra = easedLift(t) * index * EXPLODED_GAP
      const targetY = baseY + explodedExtra

      const held = heldLevelY(levelId)
      if (held !== undefined) obj.position.y = held
      else if (appeared || moving || Math.abs(obj.position.y - targetY) < 1e-4)
        obj.position.y = targetY
      else obj.position.y = slideLevelY(obj.position.y, targetY, delta)
      placed.add(obj)

      const { visible, shadowOnly } = resolveLevelVisibility({
        levelMode,
        hideAbove,
        hasSelectedLevel: Boolean(selectedLevel),
        isSelected: level?.id === selectedLevel,
        index,
        selectedIndex,
        nodeVisible: level?.visible !== false,
        revealing: levelsRevealing.includes(levelId),
      })
      if (shadowOnly) {
        // Re-applied so meshes rebuilt while hidden are hidden too — a rebuild inserts children
        // or writes masks, which moves the observed layout revision; without either the level
        // is as it was left.
        const observed = isLayoutObserved(sceneRoot(obj))
        if (!observed || shadowOnlyAt.get(obj) !== getLayoutRevision()) {
          applyShadowOnly(obj)
          bumpChildManagedProxies(obj)
          if (observed) shadowOnlyAt.set(obj, getLayoutRevision())
        }
        shadowOnlyLevels.add(obj)
      } else if (shadowOnlyLevels.has(obj)) {
        clearShadowOnly(obj)
        shadowOnlyLevels.delete(obj)
        bumpChildManagedProxies(obj)
        shadowOnlyAt.delete(obj)
      }
      // A presentation-only change keeps visible=true. Only the layer owner changes.
      if (obj.visible !== visible) obj.visible = visible
    }
    if (walkthroughMode) storeys.dispose()
    else
      storeys.update(
        nodes,
        levelElevations,
        { levelMode, hideAbove, selectedLevelId: selectedLevel },
        levelsRevealing,
      )
  }, 5) // Using a lower priority so it runs after transforms from other systems have settled
  return null
}
