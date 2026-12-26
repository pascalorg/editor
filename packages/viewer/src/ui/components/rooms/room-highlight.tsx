'use client'

import type { OpenedFloor } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { type ReactNode, useEffect, useMemo, useRef } from 'react'
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  type Group,
  type Object3D,
  Path,
  Shape,
  ShapeGeometry,
  Vector2,
} from 'three'
import { LineBasicNodeMaterial, MeshBasicNodeMaterial } from 'three/webgpu'
import { SectionGroup } from '../../../components/viewer/section-group'
import { OVERLAY_LAYER } from '../../../lib/layers'
import { getRoomAssembly, type RoomAssemblyHeights } from '../../lib/room-assembly-overlay'
import type { RoomSelectionRecord } from '../../lib/room-selection'

const noRaycast = () => {}
const outlineMaterial = new LineBasicNodeMaterial({
  color: '#818cf8',
  depthTest: false,
  depthWrite: false,
})
const fillMaterial = (opacity: number) =>
  new MeshBasicNodeMaterial({
    color: '#818cf8',
    depthTest: false,
    depthWrite: false,
    opacity,
    side: DoubleSide,
    transparent: true,
  })
const floorMaterial = fillMaterial(0.18)
// Walls and the ceiling stack over the floor when seen from above.
const surfaceMaterial = fillMaterial(0.1)

const openedMaterial = fillMaterial(0.4)
openedMaterial.color.set('#f59e0b')

function positions(array: Float32Array) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(array, 3))
  return geometry
}

/** Drawn over the scene in the coordinates of a level, wherever its object stands. */
function OnLevel({
  levelObject,
  children,
}: {
  levelObject: () => Object3D | undefined
  children: ReactNode
}) {
  const ref = useRef<Group>(null)
  useFrame(() => {
    const level = levelObject()
    if (!ref.current) return
    ref.current.visible = !!level
    if (level) {
      level.updateWorldMatrix(true, false)
      ref.current.matrix.copy(level.matrixWorld)
      ref.current.matrixWorldNeedsUpdate = true
    }
  })
  return (
    <SectionGroup>
      <group matrixAutoUpdate={false} ref={ref}>
        {children}
      </group>
    </SectionGroup>
  )
}

/** The floor a room in hand would open, in the colour of a floor opening on the plan. */
export function OpenedFloorMesh({
  opened,
  levelObject,
}: {
  opened: OpenedFloor
  levelObject: () => Object3D | undefined
}) {
  const geometry = useMemo(() => {
    const flat = new ShapeGeometry(
      opened.cut.map(({ outer, holes }) => {
        const points = (ring: readonly (readonly [number, number])[]) =>
          ring.map(([x, z]) => new Vector2(x, z))
        const shape = new Shape(points(outer))
        shape.holes = holes.map((hole) => new Path(points(hole)))
        return shape
      }),
    )
    return flat.rotateX(Math.PI / 2).translate(0, opened.elevation, 0)
  }, [opened])
  useEffect(() => () => geometry.dispose(), [geometry])
  return (
    <OnLevel levelObject={levelObject}>
      <mesh
        geometry={geometry}
        layers={OVERLAY_LAYER}
        material={openedMaterial}
        raycast={noRaycast}
        renderOrder={102}
      />
    </OnLevel>
  )
}

/** A room's floor, wall faces and outline in the highlight colour, riding its level's object. */
export function RoomAssemblyMesh({
  room,
  heights,
  levelObject,
}: {
  room: RoomSelectionRecord
  heights: RoomAssemblyHeights
  levelObject: () => Object3D | undefined
}) {
  const assembly = useMemo(() => getRoomAssembly(room.geometry, heights), [room, heights])
  const geometry = useMemo(
    () => ({
      floor: positions(assembly.floor),
      surfaces: positions(assembly.surfaces),
      outline: positions(assembly.outline),
    }),
    [assembly],
  )
  useEffect(
    () => () => {
      geometry.floor.dispose()
      geometry.surfaces.dispose()
      geometry.outline.dispose()
    },
    [geometry],
  )
  return (
    <OnLevel levelObject={levelObject}>
      <mesh
        geometry={geometry.floor}
        layers={OVERLAY_LAYER}
        material={floorMaterial}
        raycast={noRaycast}
        renderOrder={100}
      />
      <mesh
        geometry={geometry.surfaces}
        layers={OVERLAY_LAYER}
        material={surfaceMaterial}
        raycast={noRaycast}
        renderOrder={100}
      />
      <lineSegments
        geometry={geometry.outline}
        layers={OVERLAY_LAYER}
        material={outlineMaterial}
        raycast={noRaycast}
        renderOrder={101}
      />
    </OnLevel>
  )
}
