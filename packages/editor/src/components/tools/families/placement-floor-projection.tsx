'use client'

import { type Ref, useEffect, useImperativeHandle, useMemo } from 'react'
import { BufferGeometry, Float32BufferAttribute, LineSegments } from 'three'
import { LineBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../../lib/constants'

/**
 * Floor "shadow" projection for an elevated placement preview.
 *
 * Previews can sit elevated above the floor, so over open ground (and on a wall)
 * it's hard to read where the window actually is in plan. This draws its
 * projection on the floor: a small footprint segment directly below the window
 * (its plan extent along the wall) plus a DASHED vertical line dropping from the
 * window centre to that footprint — like a shadow tether. Placement aid only;
 * never shown on a committed window.
 *
 * Rendered in WORLD space (the tool positions the ghost in world space too), so
 * it's mounted as a sibling of the ghost — NOT inside the ghost's rotated/offset
 * group. `centerY` is the window centre's world Y; `floorY` is the level floor.
 */

const FOOTPRINT_COLOR = 0x38_bd_f8
const DROP_COLOR = 0x38_bd_f8

const footprintMaterial = new LineBasicNodeMaterial({
  color: FOOTPRINT_COLOR,
  transparent: true,
  opacity: 0.85,
  depthWrite: false,
})
const dropMaterial = new LineBasicNodeMaterial({
  color: DROP_COLOR,
  transparent: true,
  opacity: 0.6,
  depthWrite: false,
})

// Dash geometry for the vertical drop: alternating on/off segments so it reads
// as a dashed tether without a dashed-line material (unavailable in three/webgpu).
const DASH = 0.12
const GAP = 0.08

// Room for a 50 m tether; the dash count follows the height each update.
const MAX_DASHES = 256

/** Where the projection sits: the ghost centre in world space and the level floor under it. */
export type FloorProjectionPose = {
  centerX: number
  centerZ: number
  centerY: number
  floorY: number
  width: number
  rotationY: number
}

export type FloorProjectionHandle = { update(pose: FloorProjectionPose): void }

function projectionLine(material: LineBasicNodeMaterial, vertices: number) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(new Float32Array(vertices * 3), 3))
  geometry.setDrawRange(0, 0)
  const line = new LineSegments(geometry, material)
  line.frustumCulled = false
  line.layers.set(EDITOR_LAYER)
  line.renderOrder = 1000
  line.raycast = () => {}
  return line
}

/**
 * The lines are built once and rewritten in place as the ghost moves (`ref.update`), so a
 * cursor-rate preview neither re-renders this component nor allocates GPU buffers.
 */
export function PlacementFloorProjection({ ref }: { ref?: Ref<FloorProjectionHandle> }) {
  const lines = useMemo(
    () => ({
      footprint: projectionLine(footprintMaterial, 2),
      drop: projectionLine(dropMaterial, MAX_DASHES * 2),
    }),
    [],
  )

  useImperativeHandle(
    ref,
    () => ({
      update({ centerX, centerZ, centerY, floorY, width, rotationY }) {
        // Footprint: a short segment of length `width` along the window's wall axis,
        // centred under the window on the floor. The window faces `rotationY` about Y
        // (its width runs along the wall), so the along-wall direction is
        // (cos, -sin) in XZ.
        const half = width / 2
        const dirX = Math.cos(rotationY)
        const dirZ = -Math.sin(rotationY)
        const footprint = lines.footprint.geometry
        const position = footprint.getAttribute('position') as Float32BufferAttribute
        position.setXYZ(0, centerX - dirX * half, floorY + 0.002, centerZ - dirZ * half)
        position.setXYZ(1, centerX + dirX * half, floorY + 0.002, centerZ + dirZ * half)
        position.needsUpdate = true
        footprint.setDrawRange(0, 2)

        // Dashed vertical tether from the window centre down to the footprint.
        const drop = lines.drop.geometry
        const dashes = drop.getAttribute('position') as Float32BufferAttribute
        const span = Math.max(centerY - floorY, 0)
        let count = 0
        for (let y = floorY; y < floorY + span && count < MAX_DASHES * 2; y += DASH + GAP) {
          dashes.setXYZ(count++, centerX, y, centerZ)
          dashes.setXYZ(count++, centerX, Math.min(y + DASH, floorY + span), centerZ)
        }
        dashes.needsUpdate = true
        drop.setDrawRange(0, count)
      },
    }),
    [lines],
  )

  useEffect(
    () => () => {
      lines.footprint.geometry.dispose()
      lines.drop.geometry.dispose()
    },
    [lines],
  )

  return (
    <>
      <primitive object={lines.footprint} />
      <primitive object={lines.drop} />
    </>
  )
}
