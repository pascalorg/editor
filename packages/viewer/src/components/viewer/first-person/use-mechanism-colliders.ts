import { type DoorNode, emitter, useInteractive, type WindowNode } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { type RefObject, useEffect, useRef, useState } from 'react'
import type { Mesh, Vector3 } from 'three'
import type { BVHEcctrlApi } from '../bvh-ecctrl'
import type { useViewerEngine } from '../viewer-island'
import { createDoorWindowColliders } from './door-window-colliders'
import { createElevatorColliders } from './elevator-colliders'
import type { ElevatorColliderMesh } from './elevator-walkable'
import type { NearbyMechanisms } from './nearby-mechanisms'

type Mechanisms = {
  active: boolean
  engine: ReturnType<typeof useViewerEngine>
  nearby: NearbyMechanisms
  body: RefObject<BVHEcctrlApi | null>
  /** Where the walker is, or will be. */
  focus: () => Vector3
}

/** Doors, windows and elevators block the walker with meshes of their own, which follow them. */
export function useMechanismColliders({ active, engine, nearby, body, focus }: Mechanisms) {
  const [openingMeshes, setOpeningMeshes] = useState<Mesh[]>([])
  const [elevatorMeshes, setElevatorMeshes] = useState<ElevatorColliderMesh[]>([])
  const engineRef = useRef(engine)
  engineRef.current = engine
  const [colliders] = useState(() => {
    const wake = () => body.current?.wake()
    const openings = createDoorWindowColliders(
      nearby,
      (id) => !!engineRef.current?.documentCompiler?.isPending(id),
      setOpeningMeshes,
      wake,
    )
    const elevators = createElevatorColliders(nearby, setElevatorMeshes, wake)
    return {
      openings,
      elevators,
      /** They are all looked at again at the end of the frame. */
      dirty: false,
      /** Who is around at this place from now on. */
      moveTo(position: Vector3) {
        nearby.refresh(position)
        colliders.dirty = true
      },
      clear() {
        colliders.dirty = false
        openings.clear()
        elevators.clear()
      },
    }
  })
  const { openings, elevators } = colliders

  useEffect(() => {
    if (!active) return
    const settledDoor = ({ doorId }: { doorId: DoorNode['id'] }) => openings.syncDoor(doorId)
    const settledWindow = ({ windowId }: { windowId: WindowNode['id'] }) =>
      openings.settleWindow(windowId)
    emitter.on('door:animation-completed', settledDoor)
    emitter.on('window:animation-completed', settledWindow)
    return () => {
      emitter.off('door:animation-completed', settledDoor)
      emitter.off('window:animation-completed', settledWindow)
    }
  }, [active, openings])

  useFrame(() => {
    if (!active) return
    for (const id in useInteractive.getState().doorAnimations)
      openings.syncDoor(id as DoorNode['id'])
    elevators.sync()
  }, -1)

  useFrame(openings.takeSettledWindows, 3.5)

  // Once the builds that the walls and the openings asked for have settled.
  useFrame(() => {
    if (!active) return
    const position = focus()
    if (colliders.dirty || nearby.isStale(position)) {
      if (nearby.refresh(position)) colliders.dirty = true
    }
    if (!colliders.dirty) {
      if (!(openings.hasDrifted() || elevators.hasDrifted())) {
        elevators.settle()
        return
      }
    }
    colliders.dirty = false
    const openingsChanged = openings.reconcile()
    const elevatorsChanged = elevators.reconcile()
    if (openingsChanged || elevatorsChanged || nearby.ids.door.size > 0) body.current?.wake()
  }, 3.6)

  return { colliders, openingMeshes, elevatorMeshes }
}

export type MechanismColliders = ReturnType<typeof useMechanismColliders>['colliders']
