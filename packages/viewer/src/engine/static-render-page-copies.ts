import { type BatchedMesh, type Material, Matrix4, type Object3D } from 'three'
import { hasWideUvSpan } from '../lib/materials/anti-tiling'
import { type PageContents, stillFor } from './compiler/page-contents'
import { classifyMaterial, getAttrSpecs, type MergeBucket } from './static-render-merge'
import { nativeDrawCount } from './static-render-mesh-classify'
import { MODEL_SWAP_HOLD_MS } from './static-render-rebake-queue'
import { type DynamicSource, isIntact } from './static-render-transversal'
import { COLOR_LAYERS, type DisabledClip } from './static-render-types'

export const COMPILED_STOREY = 'compiled-storey:'

/** Whether the compiler has left `mesh` alone for as long as a storey waits between two rebakes. */
export function holdsStill(mesh: Object3D): boolean {
  return stillFor(mesh) >= MODEL_SWAP_HOLD_MS
}

/** Everything `page` draws, one source for each instance that shows, or null when it stays native. */
export function bucketOfPage(
  mesh: BatchedMesh,
  page: PageContents,
  clipped: boolean,
): MergeBucket | null {
  const material = mesh.material as Material
  if (Array.isArray(material) || classifyMaterial(material, false) !== 'ok') return null
  if (page.glass || page.shown === 0 || nativeDrawCount(mesh)) return null
  if ((mesh as { _colorsTexture?: unknown })._colorsTexture) return null
  const attrs = getAttrSpecs(page.shapes[0]!)
  if (!attrs) return null
  // The shapes are wound for their instance already, and Three turns them by the page alone.
  const detNegative = mesh.matrixWorld.determinant() < 0
  const sources: MergeBucket['sources'] = []
  for (const [id, geometry] of page.shapes.entries()) {
    if (!mesh.getVisibleAt(id)) continue
    const matrix = mesh.getMatrixAt(id, new Matrix4()).premultiply(mesh.matrixWorld)
    const count = geometry.index?.count ?? geometry.attributes.position!.count
    sources.push({
      geometry,
      start: 0,
      count,
      fullGeometry: true,
      matrix,
      detNegative,
      sourceMesh: mesh,
      spanned: mesh.geometry,
    })
  }
  return {
    material,
    castShadow: mesh.castShadow,
    receiveShadow: mesh.receiveShadow,
    layerMask: mesh.layers.mask,
    renderOrder: mesh.renderOrder,
    attrs,
    gate: null,
    transversalRoot: null,
    clipped,
    interiorHeld: false,
    wideUv: hasWideUvSpan(mesh.geometry, material),
    sources,
  }
}

/** The pages as the last round of copies saw them, whether it copied them or not. */
export type SeenPages = WeakMap<Object3D, DynamicSource>

/** Whether another round of copies could take `mesh`, which draws itself, or tell why not. */
export function awaitsRound(mesh: Object3D, seen: SeenPages): boolean {
  if ((mesh.layers.mask & COLOR_LAYERS) === 0) return false
  const last = seen.get(mesh)
  return !last || !isIntact(last)
}

/** Whether a section cuts what `root` draws. A copy ignores the planes of its source. */
export function isCut(root: Object3D): boolean {
  const { isClippingGroup, enabled, clippingPlanes } = root as DisabledClip
  return Boolean(isClippingGroup && enabled && clippingPlanes?.length)
}

const posed = new WeakMap<Object3D, Matrix4>()

/**
 * Poses what the compiler draws, before any copy is compared with it. Whoever reads a storey poses
 * that group alone, which spends the flag its pages would have followed.
 */
export function poseCompiled(root: Object3D, published: boolean): void {
  if (published || root.matrixWorldNeedsUpdate) root.updateWorldMatrix(true, true)
  for (const child of root.children) {
    if (child.name === 'compiled-root') poseCompiled(child, false)
    if (!child.name.startsWith(COMPILED_STOREY)) continue
    child.updateWorldMatrix(true, false)
    const last = posed.get(child)
    if (last?.equals(child.matrixWorld)) continue
    child.updateWorldMatrix(false, true, true)
    posed.set(child, child.matrixWorld.clone())
  }
}
