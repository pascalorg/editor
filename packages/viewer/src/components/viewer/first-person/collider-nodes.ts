import {
  type AnyNode,
  type AnyNodeId,
  isNativeDoor,
  isNativeElevator,
  isNativeWindow,
  isOperableWindowType,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { Object3D } from 'three'
import { heldReasons } from '../../../lib/scene-visibility'
import { installedContribution, isKindInstalled } from '../../../lib/viewer-contribution'
import useViewer from '../../../store/use-viewer'
import { isLeftBehind, nodeOfRootObject } from './registered-roots'

export type SceneNodes = ReturnType<typeof useScene.getState>['nodes']

const COLLIDER_NODE_CATEGORIES = new Set(['structure', 'furnish'])
const STATIC_GROUND_AND_CONTAINER_TYPES = new Set<AnyNode['type']>(['site', 'level', 'building'])

// Picking still needs render visibility. Walk support must outlive the camera's culling window.
export function isEffectivelyVisible(object: Object3D) {
  let current: Object3D | null = object
  while (current) {
    if (!current.visible) return false
    current = current.parent
  }
  return true
}

/** Compiled roots can be detached from their scene parents, so follow the document graph.
 * A linked copy inherits authored parts below the prototype, but owns its level presentation. */
export function isColliderVisible(node: AnyNode, nodes: SceneNodes, prototypeId?: string) {
  let current: AnyNode | undefined = node
  for (let depth = 0; current && depth < 16; depth++) {
    if (current.id === prototypeId) return true
    // A hidden Site hides its own ground. What stands on it is drawn, and as solid as before.
    if (current.visible === false && (current === node || current.type !== 'site')) return false
    const root = sceneRegistry.nodes.get(current.id)
    if (root?.parent?.name === 'segments-wrapper') return false // uncut roof editing geometry
    if (!prototypeId) {
      const reasons = root && heldReasons(root)
      // Interior culling puts shadow casters on the same layer as cutaways.
      // Only the explicit presentation settings below can exclude a whole floor.
      if ((current === node && reasons?.has('isolated')) || reasons?.has('room-isolated'))
        return false
      if (current.type === 'level') {
        const { levelMode, selection, hideLevelsAboveSelection, levelsRevealing } =
          useViewer.getState()
        const selected = selection.levelId && nodes[selection.levelId]
        if (selected && selected.type === 'level' && !levelsRevealing.includes(current.id)) {
          if (levelMode === 'solo' && current.id !== selected.id) return false
          if (hideLevelsAboveSelection && current.level > selected.level) return false
        }
      }
    }
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return !current
}

/**
 * Doors, elevators and windows that move have colliders of their own, outside the static ones. One
 * drawn from a shape of its own has no leaf to move: it stands with the rest.
 */
export function hasDedicatedCollider(node: AnyNode) {
  if (isNativeDoor(node) || isNativeElevator(node)) return true
  if (!isNativeWindow(node)) return false
  return (
    isOperableWindowType(node.windowType) ||
    (!!node.shutters && node.shutters !== 'none') ||
    (!!node.rollerShutter && node.rollerShutter !== 'none')
  )
}

/**
 * Whether the meshes of a node stay out of the solid that it hangs on, and are none of their own: it
 * is hidden, has colliders elsewhere, or is what is left of a plugin that the scene no longer has.
 */
export function isApartFromHost(node: AnyNode) {
  return node.visible === false || hasDedicatedCollider(node) || !isKindInstalled(node.type)
}

/** The same for an object below that solid: it is, or was, the root of a node of its own. */
export function isApartObject(object: Object3D) {
  const id = nodeOfRootObject(object)
  if (id === undefined) return false
  if (isLeftBehind(object)) return true
  const node = useScene.getState().nodes[id as AnyNodeId]
  return !node || isApartFromHost(node)
}

export function isGenericColliderNode(node: AnyNode) {
  if (node.visible === false || !isKindInstalled(node.type)) return false
  if (hasDedicatedCollider(node)) return false
  const ground = installedContribution(node)?.siteGround
  if (ground) return ground !== 'heights'
  const def = nodeRegistry.forNode(node)
  // Ceilings are a transparent mount surface for fixtures (lights, fans), not a
  // walkable or blocking structure — the walkthrough player must pass through
  // them rather than be held up as if standing on a floor slab.
  if (def?.surfaceRole === 'ceiling') return false
  return COLLIDER_NODE_CATEGORIES.has(def?.category ?? '')
}

export function affectsFirstPersonColliderWorld(node: AnyNode): boolean {
  return (
    STATIC_GROUND_AND_CONTAINER_TYPES.has(node.type) ||
    !!installedContribution(node)?.siteGround ||
    hasDedicatedCollider(node) ||
    isGenericColliderNode(node)
  )
}
