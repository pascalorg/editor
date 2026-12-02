import type { BufferGeometry, InstancedMesh, Material, Object3D, SkinnedMesh, Texture } from 'three'

import { forEachObject } from './walk'

type Drawn = Object3D & { geometry?: BufferGeometry; material?: Material | Material[] }

const list = (material: Material | Material[] | undefined) =>
  material ? (Array.isArray(material) ? material : [material]) : []

/**
 * Frees a robot's GPU resources, each once however often it is reached: geometries, materials, the
 * textures those materials hold and the images they decoded (an image shared by textures, a
 * glTF's clones, is closed once), an instanced mesh's instance buffers and a skinned mesh's
 * skeleton, on meshes, lines and points alike. What an object owns is what `materialsOf` says (its
 * own `material` by default), so a caller keeps materials it does not own, such as the viewer's
 * shared ones, out of it. Every image a robot's tree holds is its own: robots read no image from
 * outside their files, and a glTF's images come from its own bytes.
 */
export function createRobotDisposer() {
  const released = new WeakSet<object>()
  const release = (resource: { dispose(): void }) => {
    if (released.has(resource)) return
    released.add(resource)
    resource.dispose()
  }
  const closed = new WeakSet<object>()
  const close = (image: unknown) => {
    if (typeof ImageBitmap === 'undefined' || !(image instanceof ImageBitmap)) return
    if (closed.has(image)) return
    closed.add(image)
    image.close()
  }
  const material = (owned: Material) => {
    if (released.has(owned)) return
    for (const value of Object.values(owned)) {
      const texture = value as Texture | null
      if (!texture?.isTexture || released.has(texture)) continue
      release(texture)
      close(texture.image)
    }
    release(owned)
  }
  return {
    material,
    object(
      root: Object3D,
      materialsOf: (object: Drawn) => Material | Material[] | undefined = (object) =>
        object.material,
    ) {
      forEachObject(root, (child) => {
        const drawn = child as Drawn
        if (drawn.geometry) release(drawn.geometry)
        for (const owned of list(materialsOf(drawn))) material(owned)
        if ((child as InstancedMesh).isInstancedMesh) release(child as InstancedMesh)
        const { skeleton } = child as SkinnedMesh
        if ((child as SkinnedMesh).isSkinnedMesh && skeleton) release(skeleton)
      })
    },
  }
}
