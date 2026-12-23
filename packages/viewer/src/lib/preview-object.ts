'use client'

import { type DependencyList, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Color, type Material, type Mesh, type Object3D } from 'three'
import { disposeObject3DResources } from './dispose-object3d'
import { registerMaterialCacheCleanup } from './materials'

/**
 * Clones a material for private preview ownership and strips the cache marker
 * that Three.js copies via `userData`, so `disposeObject3DResources` disposes
 * the clone instead of leaking it.
 */
export function cloneOwnedMaterial<T extends Material>(material: T): T {
  const copy = material.clone()
  delete copy.userData.__pascalCachedMaterial
  return copy
}

export interface TranslucentPreviewOptions {
  opacity: number
  depthWrite?: boolean
  layer?: number
  disableRaycast?: boolean
  tintColor?: string
}

/**
 * Converts a built Object3D subtree into a translucent preview without mutating
 * cached materials in place. Replaces each unique material with a private clone
 * and disposes any uncached original material that was replaced.
 */
export function prepareTranslucentPreview(
  root: Object3D,
  options: TranslucentPreviewOptions,
): void {
  const { opacity, depthWrite, layer, disableRaycast = true, tintColor } = options
  const clones = new Map<Material, Material>()
  const cloneForPreview = (material: Material): Material => {
    let copy = clones.get(material)
    if (!copy) {
      copy = cloneOwnedMaterial(material)
      copy.transparent = true
      copy.opacity = opacity
      // The cut-off is compared after opacity, so it fades too; otherwise leaves and
      // other cutouts fall under it and vanish from the preview.
      if (material.alphaTest > 0 && material.opacity > 0)
        copy.alphaTest = (material.alphaTest * opacity) / material.opacity
      if (depthWrite !== undefined) copy.depthWrite = depthWrite
      if (tintColor && 'color' in copy && copy.color instanceof Color) {
        copy.color.set(tintColor)
      }
      clones.set(material, copy)
    }
    return copy
  }

  root.traverse((child) => {
    if (layer !== undefined) child.layers.set(layer)
    if (disableRaycast) child.raycast = () => {}
    const mesh = child as Mesh
    if (!mesh.isMesh || !mesh.material) return
    mesh.material = Array.isArray(mesh.material)
      ? mesh.material.map(cloneForPreview)
      : cloneForPreview(mesh.material)
  })

  for (const original of clones.keys()) {
    if (!original.userData?.__pascalCachedMaterial) original.dispose()
  }
}

/**
 * Builds and owns a preview Object3D outside `useMemo` so React StrictMode
 * remounts never render a disposed object, unmount releases every shared
 * geometry-cache lease, and `clearMaterialCache` refreshes any held materials.
 */
export function usePreviewObject3D<T extends Object3D>(
  build: () => T | null,
  deps: DependencyList,
): T | null {
  const [materialVersion, setMaterialVersion] = useState(0)
  const [object, setObject] = useState<T | null>(null)
  const buildRef = useRef(build)
  buildRef.current = build

  useEffect(() => registerMaterialCacheCleanup(() => setMaterialVersion((v) => v + 1)), [])

  useLayoutEffect(() => {
    const built = buildRef.current()
    setObject(built)
    return () => {
      if (built) disposeObject3DResources(built)
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass explicit deps for build
  }, [...deps, materialVersion])

  return object
}
