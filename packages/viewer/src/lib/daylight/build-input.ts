import {
  type BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  type InstancedMesh,
  type Material,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  Raycaster,
  Sphere,
  Vector3,
} from 'three'
import type { RoomSceneInput } from './rooms'

/** Copy only the ray inputs. No live geometry, transforms, materials or photometry survive prepare. */
export function snapshotRoomInput(input: RoomSceneInput) {
  const geometries = new Map<BufferGeometry, BufferGeometry>()
  const materials = new Map<Material, Material>()
  const objects = new Map<Object3D, Object3D>()
  const boundsMaterial = new MeshBasicMaterial()
  const copyMaterial = (source: Material) => {
    if (!source) return source
    let copy = materials.get(source)
    if (!copy) {
      copy = new MeshBasicMaterial({ side: source.side })
      materials.set(source, copy)
    }
    return copy
  }
  const copyGeometry = (source: BufferGeometry) => {
    let copy = geometries.get(source)
    if (!copy) {
      copy = new BufferGeometry()
      const position = source.getAttribute('position')
      if (position) {
        if ('isInterleavedBufferAttribute' in position) {
          const data = new Float32Array(position.count * 3)
          for (let i = 0; i < position.count; i++) {
            data[i * 3] = position.getX(i)
            data[i * 3 + 1] = position.getY(i)
            data[i * 3 + 2] = position.getZ(i)
          }
          copy.setAttribute('position', new BufferAttribute(data, 3))
        } else copy.setAttribute('position', position.clone())
      }
      if (source.index) copy.setIndex(source.index.clone())
      copy.groups = source.groups.map((group) => ({ ...group }))
      copy.setDrawRange(source.drawRange.start, source.drawRange.count)
      geometries.set(source, copy)
    }
    return copy
  }
  // Openings are only queried for bounds, never triangles. A two-point geometry is sufficient.
  const boxGeometry = (geometry: BufferGeometry) => {
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    const box = geometry.boundingBox
    const copy = new BufferGeometry()
    if (box && !box.isEmpty()) {
      copy.setAttribute(
        'position',
        new BufferAttribute(new Float32Array([...box.min.toArray(), ...box.max.toArray()]), 3),
      )
      copy.boundingBox = box.clone()
    }
    return copy
  }
  const copyRoot = (root: Object3D, opening = false, door = false): Object3D => {
    const cached = objects.get(root)
    if (cached) return cached
    root.updateWorldMatrix(true, true)
    const doorBox = new Box3()
    const inverse = root.matrixWorld.clone().invert()
    const visit = (source: Object3D, world: boolean): Object3D | null => {
      const mesh = source as Mesh
      let copy: Object3D
      if (mesh.isMesh && mesh.geometry && (!opening || mesh.userData.slotId === 'glass')) {
        const material = Array.isArray(mesh.material)
          ? mesh.material.map(copyMaterial)
          : copyMaterial(mesh.material)
        const geometry =
          opening && !(mesh as BatchedMesh).isBatchedMesh
            ? boxGeometry(mesh.geometry)
            : copyGeometry(mesh.geometry)
        if ((mesh as BatchedMesh).isBatchedMesh || (mesh as InstancedMesh).isInstancedMesh) {
          copy = new Object3D()
          const batch = mesh as BatchedMesh
          const instanced = mesh as InstancedMesh
          const batchGeometries = new Map<number, BufferGeometry>()
          const count = batch.isBatchedMesh ? batch.maxInstanceCount : instanced.count
          for (let i = 0; i < count; i++) {
            if (batch.isBatchedMesh) {
              // Three exposes no active-id iterator; deleted/unallocated ids reject visibility reads.
              try {
                if (!batch.getVisibleAt(i)) continue
              } catch {
                continue
              }
            }
            let instanceGeometry = geometry
            if (batch.isBatchedMesh) {
              const id = batch.getGeometryIdAt(i)
              const range = batch.getGeometryRangeAt(id)
              if (!range) continue
              let part = batchGeometries.get(id)
              if (!part) {
                part = new BufferGeometry()
                part.setAttribute('position', geometry.getAttribute('position'))
                part.setIndex(geometry.index)
                part.setDrawRange(range.start, range.count)
                // Limit bounds to this geometry, not the whole batch's vertex storage.
                const box = new Box3(),
                  point = new Vector3()
                const position = geometry.getAttribute('position')
                for (let k = range.vertexStart; k < range.vertexStart + range.vertexCount; k++)
                  box.expandByPoint(point.fromBufferAttribute(position, k))
                part.boundingBox = box
                part.boundingSphere = box.getBoundingSphere(new Sphere())
                batchGeometries.set(id, part)
              }
              instanceGeometry = part
            }
            const instance = new Mesh(instanceGeometry, material)
            instance.userData = { slotId: source.userData.slotId }
            instance.layers.mask = source.layers.mask
            instance.matrixAutoUpdate = false
            if (batch.isBatchedMesh) batch.getMatrixAt(i, instance.matrix)
            else instanced.getMatrixAt(i, instance.matrix)
            copy.add(instance)
          }
        } else copy = new Mesh(geometry, material)
      } else copy = new Object3D()
      copy.name = source.name
      copy.matrixAutoUpdate = false
      copy.matrix.copy(world ? source.matrixWorld : source.matrix)
      copy.userData = { slotId: source.userData.slotId }
      copy.layers.mask = source.layers.mask
      if (opening && door && mesh.isMesh && mesh.geometry && mesh.userData.slotId !== 'glass') {
        const instances = mesh as InstancedMesh | BatchedMesh
        const boundsOwner = 'boundingBox' in instances ? instances : mesh.geometry
        if (!boundsOwner.boundingBox) boundsOwner.computeBoundingBox()
        if (boundsOwner.boundingBox)
          doorBox.union(
            boundsOwner.boundingBox
              .clone()
              .applyMatrix4(inverse.clone().multiply(source.matrixWorld)),
          )
      }
      for (const child of source.children)
        if (child.visible) {
          const childCopy = visit(child, false)
          if (childCopy) copy.add(childCopy)
        }
      if (opening && !world && !(copy as Mesh).isMesh && !copy.children.length) return null
      return copy
    }
    const copy = visit(root, true)!
    if (!doorBox.isEmpty()) {
      const geometry = new BufferGeometry()
      geometry.setAttribute(
        'position',
        new BufferAttribute(
          new Float32Array([...doorBox.min.toArray(), ...doorBox.max.toArray()]),
          3,
        ),
      )
      geometry.boundingBox = doorBox
      copy.add(new Mesh(geometry, boundsMaterial))
    }
    copy.updateMatrixWorld(true)
    objects.set(root, copy)
    return copy
  }
  const ray = new Raycaster()
  input.configureRaycaster?.(ray)
  const rayMask = ray.layers.mask
  const snapshot: RoomSceneInput = {
    ...input,
    configureRaycaster: (raycaster) => {
      raycaster.layers.mask = rayMask
    },
    bounds: input.bounds.clone(),
    levels: input.levels.map((level) => ({ ...level })),
    zones: input.zones.map((zone) => ({
      ...zone,
      polygon: zone.polygon.map(([x, z]) => [x, z]),
      holes: zone.holes?.map((ring) => ring.map(([x, z]) => [x, z])),
    })),
    walls: input.walls.map((wall) => ({ ...wall, object: copyRoot(wall.object) })),
    covers: input.covers.map((cover) => ({ ...cover, object: copyRoot(cover.object) })),
    openings: input.openings.map((opening) => ({
      ...opening,
      object: copyRoot(opening.object, true, opening.kind === 'door'),
    })),
    lamps: input.lamps.map((lamp) => ({
      ...lamp,
      position: lamp.position.clone(),
      color: lamp.color.clone(),
      spot: lamp.spot ? { ...lamp.spot, direction: lamp.spot.direction.clone() } : undefined,
    })),
  }
  return {
    input: snapshot,
    dispose() {
      const disposed = new Set<BufferGeometry>()
      for (const root of objects.values())
        root.traverse((object) => {
          const geometry = (object as Mesh).geometry
          if (geometry && !disposed.has(geometry)) {
            geometry.dispose()
            disposed.add(geometry)
          }
        })
      for (const geometry of geometries.values()) if (!disposed.has(geometry)) geometry.dispose()
      for (const material of materials.values()) material.dispose()
      boundsMaterial.dispose()
    },
  }
}
