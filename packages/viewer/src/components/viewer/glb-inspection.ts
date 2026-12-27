import { type AnyNode, findLevelAncestorId } from '@pascal-app/core'
import { Group, type Material, type Mesh, type Object3D } from 'three'
import { markExteriorMaterial } from '../../lib/exterior-material'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import { bindSurfaceDepth, markSurfaceFinish } from '../../lib/surface-depth'

/** glTF paint deduplication can collapse exterior and interior uses of the
 * same paint. Recover the original slot semantics from the matched graph.
 * Never mark the shared glTF material, or descend into a separately tagged
 * fixture. All changes belong to this mount, including the clay-mode backup. */
export function applyBakedSurfaceRoles(
  objects: ReadonlyMap<string, Object3D>,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const variants = new Map<string, Material>()
  const restore: Array<() => void> = []
  for (const [id, root] of objects) {
    const node = nodes[id]
    if (!node) continue
    // The same cap can be a plain accessory or an authored item. Interior
    // light volumes must not cut a dark stripe across a continuous hip.
    const bim = node.metadata?.bim as
      | { group?: string; category?: string; sourceId?: string }
      | undefined
    const exterior =
      (node.type === 'roof-segment' && !!node.fittedSurface) ||
      (bim?.group === 'Roof' && bim.category === 'roof-junction' && bim.sourceId === 'roof-caps')
    const slots =
      'shapeSource' in node && node.shapeSource?.kind === 'mesh'
        ? node.shapeSource.plainGeometry.materialSlots
        : undefined
    const slot = slots?.length === 1 ? slots[0] : undefined
    const role = slot?.mutable ? undefined : slot?.variant
    const rank =
      role === 'surface-inlay' || role === 'inspection-tile'
        ? 2
        : role === 'surface-finish' ||
            role === 'inspection-carpet' ||
            role === 'inspection-hardwood'
          ? 1
          : 0
    if (!exterior && !rank) continue
    const visit = (object: Object3D) => {
      if (object !== root && object.userData.pascalId) return
      const mesh = object as Mesh
      if (mesh.isMesh && !mesh.userData.glbBatch && !Array.isArray(mesh.material)) {
        const previous = mesh.material
        const backup = mesh.userData.__bakedMaterial as Material | undefined
        const source = backup ?? previous
        const key = `${source.uuid}:${exterior}:${rank}`
        let variant = variants.get(key)
        if (!variant) {
          variant = source.clone()
          if (exterior) markExteriorMaterial(variant)
          if (rank && variant.depthWrite && !variant.transparent) markSurfaceFinish(variant, rank)
          variants.set(key, variant)
        }
        const draw = mesh.onBeforeRender
        // A cached scene may already be in clay mode. Swap the texture slot
        // independently of the active look, which can change during this mount.
        if (previous === source) mesh.material = variant
        mesh.userData.__bakedMaterial = variant
        if (rank) bindSurfaceDepth(mesh, variant)
        restore.push(() => {
          if (mesh.material === variant) mesh.material = source
          mesh.onBeforeRender = draw
          if (backup || mesh.material !== source) mesh.userData.__bakedMaterial = source
          else delete mesh.userData.__bakedMaterial
        })
      }
      for (const child of object.children) visit(child)
    }
    visit(root)
  }
  return () => {
    for (const reset of restore) reset()
    for (const material of variants.values()) material.dispose()
  }
}

/** Compiled mesh pages can export tagged parts in scene coordinates beside
 * the building. Recover their floor from the matching graph before batching.
 * A shared inverse rest transform preserves authored coordinates and tracks,
 * even when mounting a cached model whose floors are already separated. */
export function attachBakedLevelParts(
  root: Object3D,
  levels: readonly { id: string; node: Object3D; baseY: number }[],
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const floors = new Map(levels.map((level) => [level.id, level]))
  const resets: Array<() => void> = []
  // GLTFExporter may wrap the scene in one or more anonymous containers.
  // Never pull a hosted item out of an existing tagged assembly.
  const visit = (parent: Object3D) => {
    const frames = new Map<string, Group>()
    const original = [...parent.children]
    for (const part of original) {
      if (!part.userData.pascalId) {
        if (part.children.length) visit(part)
        continue
      }
      const source = nodes[part.userData.pascalId]
      if (!source || source.type === 'level' || !source.parentId) continue
      const id = findLevelAncestorId(source.id, nodes)
      if (!id) continue
      const floor = floors.get(id)
      if (!floor?.node.parent) continue
      let frame = frames.get(id)
      if (!frame) {
        const level = floor.node
        parent.updateWorldMatrix(true, false)
        level.updateWorldMatrix(true, false)
        frame = new Group()
        frame.matrixAutoUpdate = false
        frame.matrixWorldNeedsUpdate = true
        frame.matrix.copy(level.matrix).setPosition(level.position.x, floor.baseY, level.position.z)
        frame.matrix
          .premultiply(floor.node.parent.matrixWorld)
          .invert()
          .multiply(parent.matrixWorld)
        level.add(frame)
        frames.set(id, frame)
      }
      frame.add(part)
    }
    if (!frames.size) return
    for (const frame of frames.values()) frame.updateWorldMatrix(true, true)
    resets.push(() => {
      for (const frame of frames.values()) {
        for (const part of [...frame.children]) parent.add(part)
        frame.removeFromParent()
      }
      const order = new Map(original.map((part, index) => [part, index]))
      parent.children.sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity))
    })
  }
  visit(root)
  return () => {
    for (const reset of resets) reset()
  }
}

// Baked inspection levels have a fixed set of descendants between merges.
// Only skip a repeated *clear* in an unfocused view. Keep reapplying while
// hidden (new meshes inherit it), and after a selection, rebuild or remount.
export function createBakedLevelShadowSync() {
  const cleared = new WeakMap<Object3D, number>()
  return (level: Object3D, shadowOnly: boolean, stable: boolean, revision = 0) => {
    if (shadowOnly || !stable) cleared.delete(level)
    else if (cleared.get(level) === revision) return
    else cleared.set(level, revision)
    if (shadowOnly) applyShadowOnly(level)
    else clearShadowOnly(level)
  }
}
