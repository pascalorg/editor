import {
  type AnyNodeId,
  type RoofSegmentNode,
  type RoofSegmentTrim,
  useLiveNodeOverrides,
} from '@pascal-app/core'
import { useEffect, useMemo } from 'react'
import * as THREE from 'three'
import { Matrix4 } from 'three'
import { clipGeometryByHostSegmentTrim, segmentTrimKey } from './segment-trim-clip'

/**
 * Clip a roof accessory's geometry by its host segment's trim, so the part of
 * the accessory standing in a trimmed-away region is sliced off exactly like
 * the roof shell.
 *
 * `geometry` is in accessory-local space; `localToSegment` maps it into the
 * segment-local frame the trim cut prisms live in (compose the same
 * `node.position` + inner-group quaternion the renderer mounts the mesh with).
 * The function bakes that transform, runs `clipGeometryBySegmentTrim`, then
 * strips the transform back off so the returned geometry is still
 * accessory-local and drops straight into the renderer's existing mesh.
 *
 * Returns the input geometry untouched when the segment is missing or has no
 * trim — zero cost for the overwhelmingly common case. The derived (clipped)
 * geometry is owned by the hook and disposed on change / unmount; the input
 * geometry is never consumed (we clip a clone), so the caller keeps owning it.
 */
export function useSegmentTrimClippedGeometry(
  geometry: THREE.BufferGeometry | null,
  segment: RoofSegmentNode | undefined,
  localToSegment: THREE.Matrix4,
): THREE.BufferGeometry | null {
  // Subscribe to the segment's live trim override so the accessory re-slices
  // in lockstep with the trim handle drag (the editor publishes the in-flight
  // trim to `useLiveNodeOverrides`; the store only updates on commit). Without
  // this the accessory would only re-clip once the drag is released.
  const liveTrim = useLiveNodeOverrides((s) =>
    segment ? (s.get(segment.id as AnyNodeId)?.trim as RoofSegmentTrim | undefined) : undefined,
  )
  const effectiveSegment = useMemo(
    () => (segment && liveTrim ? { ...segment, trim: liveTrim } : segment),
    [segment, liveTrim],
  )

  const trimKey = segmentTrimKey(effectiveSegment)
  // Matrix identity isn't stable across renders; key on its elements.
  const matrixKey = localToSegment.elements.join(',')

  const clipped = useMemo(() => {
    void trimKey
    void matrixKey
    if (!geometry || !effectiveSegment) return null
    return clipGeometryByHostSegmentTrim(geometry, effectiveSegment, localToSegment)
  }, [geometry, localToSegment, effectiveSegment, trimKey, matrixKey])

  useEffect(() => {
    return () => {
      clipped?.dispose()
    }
  }, [clipped])

  // No trim (or no input) → render the original geometry unchanged.
  return clipped ?? geometry
}

const _trimMeshLocal = new THREE.Matrix4()
const _trimMeshPos = new THREE.Vector3()
const _trimMeshQuat = new THREE.Quaternion()
const _trimMeshEuler = new THREE.Euler()
const _trimMeshScale = new THREE.Vector3(1, 1, 1)

/**
 * A `<mesh>` whose geometry is sliced by the host roof segment's trim, for
 * accessory sub-parts that live deeper than the registered group (skylight
 * glass panes, dormer window glass / frame / sill). Pass the matrix that maps
 * the part's own parent frame into the segment-local frame (`parentToSegment`)
 * plus the part's local `position` / `rotation`; the component composes the
 * full mesh→segment transform, clips, and renders the result at the same local
 * pose. When the segment has no trim the original geometry renders unchanged.
 *
 * `geometry` is owned by the caller (built once and reused); the clipped
 * derivative is owned by the hook and disposed on change / unmount.
 */
export function TrimClippedMesh({
  geometry,
  segment,
  parentToSegment,
  position = [0, 0, 0],
  rotation = [0, 0, 0],
  material,
  name,
  castShadow,
  receiveShadow,
}: {
  geometry: THREE.BufferGeometry
  segment: RoofSegmentNode | undefined
  parentToSegment: THREE.Matrix4
  position?: [number, number, number]
  rotation?: [number, number, number]
  material: THREE.Material | THREE.Material[]
  name?: string
  castShadow?: boolean
  receiveShadow?: boolean
}) {
  // mesh→segment = parentToSegment · T(position) · R(rotation). Keyed in the
  // hook on the matrix elements, so a moving/animated pane re-clips correctly.
  const localToSegment = useMemo(() => {
    _trimMeshEuler.set(rotation[0], rotation[1], rotation[2])
    _trimMeshQuat.setFromEuler(_trimMeshEuler)
    _trimMeshPos.set(position[0], position[1], position[2])
    _trimMeshLocal.compose(_trimMeshPos, _trimMeshQuat, _trimMeshScale)
    return new Matrix4().multiplyMatrices(parentToSegment, _trimMeshLocal)
  }, [
    parentToSegment,
    position[0],
    position[1],
    position[2],
    rotation[0],
    rotation[1],
    rotation[2],
  ])

  const clipped = useSegmentTrimClippedGeometry(geometry, segment, localToSegment)

  return (
    <mesh
      castShadow={castShadow}
      geometry={clipped ?? geometry}
      material={material}
      name={name}
      position={position}
      receiveShadow={receiveShadow}
      rotation={rotation}
    />
  )
}
