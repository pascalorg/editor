import { sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { SCENE_LAYER } from '../../../lib/layers'
import { opaqueShadowState } from '../../../lib/material-shadow'
import { heldReasons } from '../../../lib/scene-visibility'
import { CEILING_CAP_MESH } from '../../ceiling/ceiling-recipe'
import { compiledPlane } from '../compiled-surfaces'
import type { FloorRegion } from './packed-floor-detail'
import { coversRectangle, EDGE_GUARD, type FloorPlate } from './plate-coverage'

export type FloorOccluders = Map<FloorPlate, number | undefined>
export const FLOOR_OCCLUSION_BAND_M = 8

// A batched slab's source stays available for picking. A detached or
// hidden replacement cannot be used as evidence that the depth pass saw it.
function surfaceDrawn(mesh: THREE.Mesh, level: THREE.Object3D, id: string) {
  if (mesh.layers.isEnabled(SCENE_LAYER)) return true
  const holds = heldReasons(mesh)
  if (holds?.size !== 1 || !holds.has('batched')) return false
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  return materials.every((material) =>
    level.children.some(
      (page) =>
        page.userData.nodeBatch &&
        page.visible &&
        page.layers.isEnabled(SCENE_LAYER) &&
        page instanceof THREE.Mesh &&
        page.material === material &&
        page.geometry.drawRange.count > 0 &&
        page.userData.templateNodeIds?.includes(id),
    ),
  )
}

export function opaqueFloorMaterial(material: THREE.Material) {
  const m = material as THREE.MeshPhysicalMaterial
  return (
    material?.visible &&
    material.depthWrite &&
    material.depthTest &&
    material.colorWrite &&
    material.depthFunc === THREE.LessEqualDepth &&
    material.side !== THREE.BackSide &&
    !material.stencilWrite &&
    !m.wireframe &&
    !material.polygonOffset &&
    !material.alphaToCoverage &&
    (material.blending === THREE.NormalBlending || material.blending === THREE.NoBlending) &&
    !material.userData.isOpeningGlass &&
    !material.userData.isGlass &&
    !m.transmission &&
    !('transmissionNode' in material && material.transmissionNode) &&
    !('backdropNode' in material && material.backdropNode) &&
    opaqueShadowState(material) !== null
  )
}

// A room label alone cannot certify a depth blocker. Only a mounted solid
// underside or an explicit opaque ceiling cap can cover the projected prop.
export function opaquePlane(plate: FloorPlate, isOpaque = opaqueFloorMaterial): number | undefined {
  const root = sceneRegistry.nodes.get(plate.id)
  if (root instanceof CompilerStandIn) return compiledPlane(plate, root, isOpaque)
  if (
    !root?.visible ||
    !root.parent ||
    root.parent !== sceneRegistry.nodes.get(plate.parentId!) ||
    root.position.x !== 0 ||
    root.position.z !== 0 ||
    root.quaternion.w !== 1 ||
    root.scale.x !== 1 ||
    root.scale.z !== 1 ||
    root.scale.y !== 1
  )
    return
  if (
    plate.type === 'slab' &&
    root.position.y !== 0 &&
    root.position.y !== plate.elevation &&
    root.position.y !== plate.elevation - plate.thickness / 2
  )
    return
  const surface = plate.type === 'slab' ? root : root.getObjectByName(CEILING_CAP_MESH)
  if (
    !surface?.visible ||
    (surface !== root &&
      (surface.parent !== root ||
        surface.position.x ||
        surface.position.z ||
        surface.quaternion.w !== 1 ||
        surface.scale.x !== 1 ||
        surface.scale.z !== 1))
  )
    return
  let opaque = true
  let drawn = false
  surface.traverseVisible((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh) return
    const palette = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    drawn = true
    opaque &&=
      surfaceDrawn(mesh, root.parent!, plate.id) &&
      !mesh.geometry.userData.placeholder &&
      mesh.geometry.drawRange.count > 0 &&
      mesh.geometry.getAttribute('position')?.count >= 3 &&
      palette.every(isOpaque)
  })
  if (!drawn || !opaque) return
  return plate.type === 'slab'
    ? plate.elevation - plate.thickness
    : root.position.y + surface.position.y
}

type EyeProof = {
  plate: FloorPlate
  height: number
  bounds: THREE.Box3
  center: THREE.Vector3
  covered: boolean
}

class FloorProjection {
  world = new THREE.Matrix4()
  inverse = new THREE.Matrix4()
  eye = new THREE.Vector3()
  center = new THREE.Vector3()
  proofs = new WeakMap<THREE.Box3, EyeProof>()

  update(camera: THREE.Camera, world: THREE.Matrix4) {
    if (!world.equals(this.world)) {
      if (!world.determinant()) return false
      this.world.copy(world)
      this.inverse.copy(world).invert()
    }
    const { x, y, z } = this.eye
      .setFromMatrixPosition(camera.matrixWorld)
      .applyMatrix4(this.inverse)
    this.center.set(
      Math.floor(x * 2) / 2 + 0.25,
      Math.floor(y * 2) / 2 + 0.25,
      Math.floor(z * 2) / 2 + 0.25,
    )
    return true
  }
}
const floorProjections = new WeakMap<THREE.Matrix4, FloorProjection>()

// Project all eight corners from the eye onto the physical storey's blocker.
// Testing the padded hull (including its edges and interior) preserves voids.
export function behindFloor(
  camera: THREE.Camera,
  floorWorld: THREE.Matrix4,
  box: THREE.Box3,
  plates: readonly FloorPlate[] | undefined,
  planes: FloorOccluders,
  ceilingTops: boolean,
  regions?: readonly FloorRegion[],
): boolean {
  if (!plates?.length || box.isEmpty()) return false
  let projection = floorProjections.get(floorWorld)
  if (!projection) {
    projection = new FloorProjection()
    floorProjections.set(floorWorld, projection)
  }
  if (!projection.update(camera, floorWorld)) return false
  if (!regions) return projectedBehindPlate(projection, box, plates, planes, ceilingTops)
  for (const region of regions) {
    if (projectedBehindPlate(projection, region.bounds, plates, planes, ceilingTops)) continue
    // A diagonal suite or an L-shaped plate can exclude empty space in
    // the room box. Only then pay for a projection per placement.
    if (region.parts.length === 1) return false
    for (const part of region.parts)
      if (!projectedBehindPlate(projection, part, plates, planes, ceilingTops)) return false
  }
  return true
}

function projectedBehindPlate(
  projection: FloorProjection,
  box: THREE.Box3,
  plates: readonly FloorPlate[],
  planes: FloorOccluders,
  ceilingTops: boolean,
) {
  const { y } = projection.eye
  for (const plate of plates) {
    const above = plate.type === 'ceiling'
    if (
      above ? !ceilingTops || y <= box.max.y : y >= box.min.y || box.min.y < plate.elevation - 0.05
    )
      continue
    if (!planes.has(plate)) planes.set(plate, opaquePlane(plate))
    const height = planes.get(plate)
    if (
      height === undefined ||
      (above ? height >= y - 0.1 || height <= box.max.y : height <= y + 0.1 || height >= box.min.y)
    )
      continue
    const { proofs, center } = projection
    let proof = proofs.get(box)
    if (
      proof &&
      proof.plate === plate &&
      proof.height === height &&
      proof.center.equals(center) &&
      proof.bounds.equals(box)
    ) {
      if (proof.covered) return true
      continue
    }
    const d = above ? center.y - box.max.y : box.min.y - center.y
    if (d > 0.25 && Math.abs(center.y - height) > 0.25) {
      // For a corner C, t=(height-Y)/(Cy-Y), the exact change in its
      // projected X is (1-t)*(D*dx + (X-Cx)*dy)/(D-dy), D=Cy-Y.
      // Bound both axes for every eye in the half-metre cube. A successful
      // expanded hull or a failed common inner hull certifies the whole cube.
      const span = Math.max(
        Math.abs(box.min.x - center.x),
        Math.abs(box.max.x - center.x),
        Math.abs(box.min.z - center.z),
        Math.abs(box.max.z - center.z),
      )
      const far = (height - center.y) / ((above ? box.min.y : box.max.y) - center.y)
      const margin = (0.25 * (1 - far) * (d + span)) / (d - 0.25) + EDGE_GUARD
      const result = projectedCoverage(plate, box, center, height, margin)
      if (result !== undefined) {
        if (!proof) {
          proof = { plate, height, bounds: box.clone(), center: center.clone(), covered: result }
          proofs.set(box, proof)
        } else {
          proof.plate = plate
          proof.height = height
          proof.bounds.copy(box)
          proof.center.copy(center)
          proof.covered = result
        }
        if (result) return true
        continue
      }
    }
    if (projectedCoverage(plate, box, projection.eye, height, 0)) return true
  }
  return false
}

function projectedCoverage(
  plate: FloorPlate,
  box: THREE.Box3,
  eye: THREE.Vector3,
  height: number,
  margin: number,
) {
  const { x, y, z } = eye
  const near = (height - y) / (box.min.y - y)
  const far = (height - y) / (box.max.y - y)
  const minX = x + Math.min((box.min.x - x) * near, (box.min.x - x) * far) - 0.05
  const maxX = x + Math.max((box.max.x - x) * near, (box.max.x - x) * far) + 0.05
  const minZ = z + Math.min((box.min.z - z) * near, (box.min.z - z) * far) - 0.05
  const maxZ = z + Math.max((box.max.z - z) * near, (box.max.z - z) * far) + 0.05
  if (coversRectangle(plate, minX - margin, minZ - margin, maxX + margin, maxZ + margin))
    return true
  if (
    !margin ||
    (minX + margin < maxX - margin &&
      minZ + margin < maxZ - margin &&
      !coversRectangle(plate, minX + margin, minZ + margin, maxX - margin, maxZ - margin))
  )
    return false
  return undefined
}

// The culling proof must not depend on a surface with omitted triangles,
// e.g. a partially uploaded plate or a missing material group.
export function completeRoomSurface(mesh: THREE.Mesh) {
  const { geometry, material } = mesh
  const count = (geometry.index ?? geometry.attributes.position)?.count
  if (!count || geometry.drawRange.start !== 0 || !(geometry.drawRange.count >= count)) return false
  if (!Array.isArray(material)) return true
  let cursor = 0
  for (const group of geometry.groups) {
    if (group.start !== cursor || !material[group.materialIndex ?? 0]) return false
    cursor += group.count
  }
  return cursor === count
}
