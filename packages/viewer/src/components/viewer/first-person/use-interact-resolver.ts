import {
  type AnyNodeId,
  DOOR_SWING_OPEN_ANGLE,
  isNativeDoor,
  isNativeElevator,
  isNativeWindow,
  isOperableWindowType,
  isOperationDoorType,
  resolveElevatorLevels,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  operablePartFor,
  operableParts,
  type ProceduralItemNode,
} from '@pascal-app/core/procedural-items'
import { useCallback, useRef } from 'react'
import {
  Box3,
  type Camera,
  Matrix4,
  Mesh,
  type Object3D,
  Ray,
  Raycaster,
  Vector2,
  Vector3,
} from 'three'
import { setSurfaceRaycastLayers } from '../../../lib/layers'
import { isEffectivelyVisible } from './collider-nodes'
import { isFirstPersonElevatorColliderEligible } from './elevator-colliders'
import { doorwayAhead, isInsideElevatorCab, landingAction } from './elevator-walkable'
import {
  DOOR_INTERACTION_DISTANCE,
  type FirstPersonInteractableTarget,
  resolveElevatorButtonTarget,
  selectedInteractableItem,
  targetHits,
  targetWithinRay,
} from './interact-targets'
import { hasNativeLeaf, mechanismTargetIds, nativeOpeningIds } from './mechanism-targets'
import type { NearbyKind, NearbyMechanisms } from './nearby-mechanisms'

const DOOR_LEAF_INTERACTION_DEPTH = 0.08
const centerScreenPoint = new Vector2(0, 0)
/** Keeps the ray of the last look: what stands in its way is tested with it. */
export const doorInteractionRaycaster = new Raycaster()
setSurfaceRaycastLayers(doorInteractionRaycaster.layers)
doorInteractionRaycaster.firstHitOnly = true
const proceduralInteractionRaycaster = new Raycaster()
setSurfaceRaycastLayers(proceduralInteractionRaycaster.layers)
const doorLeafBox = new Box3()
const doorLeafInverseMatrix = new Matrix4()
const doorLeafLocalHit = new Vector3()
const doorLeafLocalRay = new Ray()
const doorPoseStep = new Matrix4()
const interactiveRecipes = new WeakMap<ProceduralItemNode['recipe'], boolean>()
const doorLeafMatrix = new Matrix4()
const doorLeafWorldHit = new Vector3()
const doorOpeningBox = new Box3()
const doorOpeningInverseMatrix = new Matrix4()
const doorOpeningLocalHit = new Vector3()
const doorOpeningLocalRay = new Ray()
const doorOpeningMatrix = new Matrix4()
const doorOpeningWorldHit = new Vector3()
const elevatorInteractionRaycaster = new Raycaster()
const elevatorLocalEyePosition = new Vector3()
const elevatorGaze = new Vector3()
const elevatorToLocal = new Matrix4()
const windowInteractionRaycaster = new Raycaster()
setSurfaceRaycastLayers(windowInteractionRaycaster.layers)

/** What the middle of the view rests on within a distance, of all that a walker can operate. */
export function useInteractResolver(camera: Camera, nearby: NearbyMechanisms) {
  const interactionIds = useCallback(
    (kind: NearbyKind, distance: number) => {
      // The local set has a generous margin for movement. A registry edit or
      // external pose can precede its refresh later in the same frame.
      return distance <= DOOR_INTERACTION_DISTANCE &&
        nearby.revision === sceneRegistry.revision &&
        nearby.position.distanceToSquared(camera.position) < 4
        ? nearby.ids[kind]
        : sceneRegistry.byType[kind]!
    },
    [camera, nearby],
  )
  const resolveInteractableDoorId = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      const nodes = useScene.getState().nodes
      doorInteractionRaycaster.far = distance
      doorInteractionRaycaster.setFromCamera(centerScreenPoint, camera)

      let closestDoorId: AnyNodeId | null = null
      let closestDistance = distance

      for (const doorId of interactionIds('door', distance)) {
        const node = nodes[doorId as AnyNodeId]
        if (!isNativeDoor(node)) continue
        if (node.openingKind === 'opening') continue
        if (!hasNativeLeaf(node)) continue
        if (node.segments.every((segment) => segment.type === 'empty')) continue

        const object = sceneRegistry.nodes.get(doorId)
        if (!object || !targetWithinRay(object, node, doorInteractionRaycaster)) continue

        const placementHit = targetHits(doorInteractionRaycaster, object)[0]
        if (placementHit && placementHit.distance < closestDistance) {
          closestDoorId = doorId as AnyNodeId
          closestDistance = placementHit.distance
        }

        const leafW = node.width - 2 * node.frameThickness
        const leafH = node.height - node.frameThickness
        if (leafW <= 0 || leafH <= 0) continue

        const leafCenterY = -node.frameThickness / 2

        if (isOperationDoorType(node.doorType)) {
          doorOpeningMatrix
            .copy(object.matrixWorld)
            .multiply(doorPoseStep.makeTranslation(0, leafCenterY, 0))
          doorOpeningInverseMatrix.copy(doorOpeningMatrix).invert()
          doorOpeningBox.min.set(-leafW / 2, -leafH / 2, -DOOR_LEAF_INTERACTION_DEPTH / 2)
          doorOpeningBox.max.set(leafW / 2, leafH / 2, DOOR_LEAF_INTERACTION_DEPTH / 2)
          doorOpeningLocalRay
            .copy(doorInteractionRaycaster.ray)
            .applyMatrix4(doorOpeningInverseMatrix)

          const localOpeningHit = doorOpeningLocalRay.intersectBox(
            doorOpeningBox,
            doorOpeningLocalHit,
          )
          if (!localOpeningHit) continue

          doorOpeningWorldHit.copy(localOpeningHit).applyMatrix4(doorOpeningMatrix)
          const openingHitDistance = doorOpeningWorldHit.distanceTo(
            doorInteractionRaycaster.ray.origin,
          )

          if (openingHitDistance <= distance && openingHitDistance < closestDistance) {
            closestDoorId = doorId as AnyNodeId
            closestDistance = openingHitDistance
          }
          continue
        }

        const hingeX = node.hingesSide === 'right' ? leafW / 2 : -leafW / 2
        const swingDirectionSign = node.swingDirection === 'inward' ? 1 : -1
        const hingeDirectionSign = node.hingesSide === 'right' ? 1 : -1
        const currentSwingAngle =
          useInteractive.getState().doors[doorId as AnyNodeId]?.swingAngle ?? node.swingAngle ?? 0
        const clampedSwingAngle = Math.max(0, Math.min(DOOR_SWING_OPEN_ANGLE, currentSwingAngle))
        const leafSwingRotation = clampedSwingAngle * swingDirectionSign * hingeDirectionSign

        doorLeafMatrix
          .copy(object.matrixWorld)
          .multiply(doorPoseStep.makeTranslation(hingeX, 0, 0))
          .multiply(doorPoseStep.makeRotationY(leafSwingRotation))
          .multiply(doorPoseStep.makeTranslation(-hingeX, leafCenterY, 0))
        doorLeafInverseMatrix.copy(doorLeafMatrix).invert()
        doorLeafBox.min.set(-leafW / 2, -leafH / 2, -DOOR_LEAF_INTERACTION_DEPTH / 2)
        doorLeafBox.max.set(leafW / 2, leafH / 2, DOOR_LEAF_INTERACTION_DEPTH / 2)
        doorLeafLocalRay.copy(doorInteractionRaycaster.ray).applyMatrix4(doorLeafInverseMatrix)

        const localHit = doorLeafLocalRay.intersectBox(doorLeafBox, doorLeafLocalHit)
        if (!localHit) continue

        doorLeafWorldHit.copy(localHit).applyMatrix4(doorLeafMatrix)
        const hitDistance = doorLeafWorldHit.distanceTo(doorInteractionRaycaster.ray.origin)

        if (hitDistance <= distance && hitDistance < closestDistance) {
          closestDoorId = doorId as AnyNodeId
          closestDistance = hitDistance
        }
      }

      return closestDoorId ? { id: closestDoorId, type: 'door', distance: closestDistance } : null
    },
    [camera, interactionIds],
  )

  const resolveInteractableWindowId = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      const nodes = useScene.getState().nodes
      windowInteractionRaycaster.far = distance
      windowInteractionRaycaster.setFromCamera(centerScreenPoint, camera)

      let closestWindowId: AnyNodeId | null = null
      let closestDistance = distance

      for (const windowId of interactionIds('window', distance)) {
        const node = nodes[windowId as AnyNodeId]
        if (!isNativeWindow(node)) continue
        if (node.openingKind === 'opening') continue
        if (!hasNativeLeaf(node)) continue
        if (!isOperableWindowType(node.windowType)) continue

        const object = sceneRegistry.nodes.get(windowId)
        if (!object || !targetWithinRay(object, node, windowInteractionRaycaster)) continue

        const hit = targetHits(windowInteractionRaycaster, object)[0]
        if (!(hit && hit.distance < closestDistance)) continue

        closestWindowId = windowId as AnyNodeId
        closestDistance = hit.distance
      }

      return closestWindowId
        ? { id: closestWindowId, type: 'window', distance: closestDistance }
        : null
    },
    [camera, interactionIds],
  )

  const resolveInteractableElevatorTarget = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      const nodes = useScene.getState().nodes
      elevatorInteractionRaycaster.far = distance
      elevatorInteractionRaycaster.setFromCamera(centerScreenPoint, camera)

      let closestTarget: FirstPersonInteractableTarget | null = null
      let closestDistance = distance

      for (const elevatorId of interactionIds('elevator', distance)) {
        const typedElevatorId = elevatorId as AnyNodeId
        if (!isFirstPersonElevatorColliderEligible(typedElevatorId, nodes)) continue
        const node = nodes[typedElevatorId]
        const object = sceneRegistry.nodes.get(typedElevatorId)
        if (
          !isNativeElevator(node) ||
          !object ||
          !targetWithinRay(object, node, elevatorInteractionRaycaster)
        ) {
          continue
        }

        const runtime = useInteractive.getState().elevators[typedElevatorId]
        object.worldToLocal(elevatorLocalEyePosition.copy(camera.position))
        const canUseCabButtons =
          runtime && isInsideElevatorCab(node, runtime, elevatorLocalEyePosition)

        const { entries } = resolveElevatorLevels(node, nodes)
        let enabledCount = 0
        for (const entry of entries) {
          if (!node.disabledLevelIds.includes(entry.id) && ++enabledCount >= 2) break
        }
        const chooseFloor = enabledCount >= 2
        // In the cab the menu is at hand wherever the walker looks.
        const base = { id: typedElevatorId, type: 'elevator' } as const
        if (canUseCabButtons && chooseFloor) {
          closestTarget = { ...base, action: 'choose-floor', buttonKind: 'cab', distance: 0 }
          closestDistance = distance
        }
        const landing =
          chooseFloor && !canUseCabButtons
            ? landingAction(node, entries, runtime, elevatorLocalEyePosition)
            : null
        if (landing) {
          elevatorGaze
            .copy(elevatorInteractionRaycaster.ray.direction)
            .transformDirection(elevatorToLocal.copy(object.matrixWorld).invert())
          const ahead = doorwayAhead(node, entries, elevatorLocalEyePosition, elevatorGaze)
          if (ahead !== null && ahead <= closestDistance) {
            closestTarget = { ...base, ...landing, buttonKind: 'landing', distance: ahead }
            closestDistance = ahead
          }
        }
        for (const hit of targetHits(elevatorInteractionRaycaster, object)) {
          if (hit.distance > closestDistance) break
          if (!isEffectivelyVisible(hit.object) || hit.object.userData.type === 'ELEVATOR_COLLIDER')
            continue
          if (hit.object instanceof Mesh) {
            const material = Array.isArray(hit.object.material)
              ? hit.object.material[hit.face?.materialIndex ?? 0]
              : hit.object.material
            if (material?.visible === false) continue
          }
          const target = resolveElevatorButtonTarget(hit.object)
          if (target) {
            if (
              target.elevatorId !== elevatorId ||
              (target.buttonKind === 'cab' && !canUseCabButtons)
            )
              continue
            if (
              target.action === 'request-level' &&
              (!target.levelId ||
                nodes[target.levelId]?.type !== 'level' ||
                (chooseFloor &&
                  (!entries.some((entry) => entry.id === target.levelId) ||
                    node.disabledLevelIds.includes(target.levelId))))
            )
              continue
          } else if (!chooseFloor) continue

          if (target?.buttonKind === 'cab' && chooseFloor) {
            const action = target.action === 'open-door' ? 'open-door' : 'ride'
            const { levelId } = target
            closestTarget = { ...base, action, buttonKind: 'cab', levelId, distance: hit.distance }
          } else if (canUseCabButtons && chooseFloor) break
          else if (chooseFloor) {
            closestTarget = landing && {
              ...base,
              ...landing,
              buttonKind: 'landing',
              distance: hit.distance,
            }
          } else
            closestTarget = target && {
              ...base,
              action: target.action,
              buttonKind: target.buttonKind,
              levelId: target.levelId,
              distance: hit.distance,
            }
          closestDistance = hit.distance
          break
        }
      }

      return closestTarget
    },
    [camera, interactionIds],
  )

  const targets = useRef({
    nodes: useScene.getState().nodes,
    revision: -1,
    procedural: [] as AnyNodeId[],
    items: [] as AnyNodeId[],
    mechanisms: [] as AnyNodeId[],
  })
  const resolveInteractableTarget = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      camera.updateWorldMatrix(true, false)
      const elevatorTarget = resolveInteractableElevatorTarget(distance)
      if (elevatorTarget && elevatorTarget.distance! <= DOOR_INTERACTION_DISTANCE)
        return elevatorTarget

      const door = resolveInteractableDoorId(distance)
      if (door && door.distance! <= DOOR_INTERACTION_DISTANCE) return door

      const window = resolveInteractableWindowId(distance)
      if (window && window.distance! <= DOOR_INTERACTION_DISTANCE) return window

      proceduralInteractionRaycaster.setFromCamera(centerScreenPoint, camera)
      proceduralInteractionRaycaster.far = distance
      let closest = elevatorTarget
      if (door && (!closest || door.distance! < closest.distance!)) closest = door
      if (window && (!closest || window.distance! < closest.distance!)) closest = window
      let closestDistance = closest?.distance ?? distance
      const nodes = useScene.getState().nodes
      const cache = targets.current
      if (cache.nodes !== nodes || cache.revision !== sceneRegistry.revision) {
        cache.nodes = nodes
        cache.revision = sceneRegistry.revision
        cache.procedural.length = cache.items.length = 0
        const covered = new Set<string>(nativeOpeningIds())
        for (const rawId of sceneRegistry.byType['procedural-item'] ?? []) {
          covered.add(rawId)
          const id = rawId as AnyNodeId
          const node = nodes[id]
          if (node?.type !== 'procedural-item') continue
          const { recipe } = node as ProceduralItemNode
          let operable = interactiveRecipes.get(recipe)
          if (operable === undefined) {
            operable = operableParts(recipe).length > 0 || recipe.parts.some((part) => part.light)
            interactiveRecipes.set(recipe, operable)
          }
          if (operable) cache.procedural.push(id)
        }
        for (const rawId of sceneRegistry.byType.item ?? []) {
          covered.add(rawId)
          const id = rawId as AnyNodeId
          const node = nodes[id]
          if (
            node?.type === 'item' &&
            node.asset.interactive?.controls.some((control) => control.kind === 'toggle')
          )
            cache.items.push(id)
        }
        cache.mechanisms = mechanismTargetIds(covered)
      }
      for (const id of cache.procedural) {
        const node = nodes[id]
        if (node?.type !== 'procedural-item') continue
        const procedural = node as ProceduralItemNode
        const object = sceneRegistry.nodes.get(id)
        if (!object || !targetWithinRay(object, node, proceduralInteractionRaycaster)) continue
        for (const hit of targetHits(proceduralInteractionRaycaster, object)) {
          if (hit.distance >= closestDistance) break
          // Skip what is not drawn: a joint tree's inactive rest or joint meshes.
          let drawn = true
          for (let at: Object3D | null = hit.object; at && at !== object; at = at.parent)
            if (!at.visible) drawn = false
          if (!drawn) continue
          let ancestor: Object3D | null = hit.object
          while (ancestor && ancestor !== object && !ancestor.userData.proceduralMotion)
            ancestor = ancestor.parent
          let motion = ancestor?.userData.proceduralMotion as
            | { nodeId?: string; partId?: string; kind?: 'hinge' | 'slide' | 'spin' }
            | undefined
          // An idle joint tree draws one merged mesh per slot; its face ranges name the part.
          const ranges = hit.object.userData.proceduralRanges as
            | { end: number; partId: string }[]
            | undefined
          if (!motion && ranges && hit.faceIndex != null) {
            const face = hit.faceIndex
            const partId = ranges.find((range) => face < range.end)?.partId
            const part = partId ? operablePartFor(procedural.recipe, partId) : undefined
            if (part) motion = { nodeId: id, partId: part.id, kind: part.kind }
          }
          closest =
            motion?.nodeId === id && motion.partId
              ? { id, partId: motion.partId, kind: motion.kind, type: 'procedural' }
              : { id, type: 'procedural' }
          closest.distance = hit.distance
          closestDistance = hit.distance
          break
        }
      }
      for (const id of cache.items) {
        const node = nodes[id]
        if (!node) continue
        const object = sceneRegistry.nodes.get(id)
        if (!object || !targetWithinRay(object, node, proceduralInteractionRaycaster)) continue
        const hit = targetHits(proceduralInteractionRaycaster, object)[0]
        if (hit && hit.distance < closestDistance) {
          closest = { id, type: 'item' }
          closest.distance = hit.distance
          closestDistance = hit.distance
        }
      }
      for (const id of cache.mechanisms) {
        const object = sceneRegistry.nodes.get(id)
        const node = nodes[id]
        if (!object || !node || !targetWithinRay(object, node, proceduralInteractionRaycaster))
          continue
        const hit = targetHits(proceduralInteractionRaycaster, object)[0]
        if (hit && hit.distance < closestDistance) {
          closest = { id, type: 'mechanism' }
          closest.distance = hit.distance
          closestDistance = hit.distance
        }
      }
      if (!closest && distance === DOOR_INTERACTION_DISTANCE) return selectedInteractableItem()
      if (closest) return closest

      return null
    },
    [
      camera,
      resolveInteractableDoorId,
      resolveInteractableElevatorTarget,
      resolveInteractableWindowId,
    ],
  )
  return resolveInteractableTarget
}
