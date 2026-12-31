import { BatchedMesh, InstancedMesh, type Matrix4, Mesh } from 'three'
import { materialCastsShadow } from '../../lib/material-shadow'
import type { CompiledBounds } from './compiled-bounds'
import type { CompiledParts } from './compiled-parts'
import { createAlternate, drawBatched, touchDraw } from './page-contents'
import { cellMatrix, drawBounds, placeInstance, swapInstances, syncPageBounds } from './page-mesh'
import type { ShapeCache } from './shape-cache'
import type { ShownParts } from './shown-parts'
import type { CompilerSlot } from './types'

type PreviewMesh = {
  mesh?: Mesh
  indices?: Uint16Array | Uint32Array
  start?: number
}

/** Draws each part where it now shows: in its page, in the alternate batch, or in a mesh of its own. */
export class SlotDraws {
  readonly previewMeshes = new Map<string, PreviewMesh>()
  constructor(
    private readonly parts: CompiledParts,
    private readonly shown: ShownParts,
    private readonly shapes: ShapeCache,
    private readonly bounds: CompiledBounds,
  ) {}

  refreshSlot(key: string, refreshProxy = true, deferBounds = false): void {
    const slot = this.parts.identity.slots.get(key)
    if (!slot) return
    const { primitive: entry } = slot
    const page = this.parts.pages.get(slot.pageId)!
    page.drawn = undefined
    this.bounds.staleDrawn(entry.storeyId)
    const pose = this.shown.pose(entry)
    const material =
      this.shown.inspectionMaterials.get(entry.nodeId) ??
      this.shown.resolveSlotMaterial(key, entry.material)
    const mask = this.shown.mask(entry)
    const visible =
      entry.part.visible !== false && this.shown.nodeVisibility.get(entry.nodeId)?.visible !== false
    const instanced = page.mesh instanceof BatchedMesh || page.mesh instanceof InstancedMesh
    const alternate = entry.alternateMaterial === material && page.mesh instanceof BatchedMesh
    const draw = this.shown.drawPreviews.get(key)
    const split = !!(
      draw ||
      this.shown.partMotions.has(key) ||
      ((page.ranges || (instanced && entry.part.mutable)) &&
        (this.shown.previews.has(key) ||
          this.shown.presentation.has(entry.nodeId) ||
          this.shown.lifts?.has(entry.nodeId))) ||
      // The slot holds a shape wound for the side it was built on.
      (instanced && pose.determinant() < 0 !== entry.matrix.determinant() < 0) ||
      (!alternate && material !== entry.material) ||
      mask !== page.mesh.layers.mask ||
      !visible
    )
    let preview = this.previewMeshes.get(key)
    if (!split && preview) {
      if (preview.indices && preview.start !== undefined) {
        const index = page.mesh.geometry.index!
        index.array.set(preview.indices, preview.start)
        index.addUpdateRange(preview.start, preview.indices.length)
        index.needsUpdate = true
      }
      this.removePreviewMesh(key)
      page.splitCount--
      preview = undefined
    }
    // A slot can leave its shared page without needing a replacement draw.
    // Keep just the index range for hidden geometry, including while painted.
    if (split && !preview) {
      preview = {}
      if (page.ranges) {
        const range = page.ranges.get(key)!
        const index = page.mesh.geometry.index!
        preview.indices = index.array.slice(range.start, range.start + range.count) as
          | Uint16Array
          | Uint32Array
        preview.start = range.start
        index.array.fill(0, range.start, range.start + range.count)
        index.addUpdateRange(range.start, range.count)
        index.needsUpdate = true
      }
      this.previewMeshes.set(key, preview)
      page.splitCount++
    }
    if (!(page.mesh instanceof BatchedMesh)) page.mesh.visible = page.splitCount < page.entries.size
    if (preview && visible && mask !== 0) {
      const { geometry } = this.shapes.shape(entry)
      if (!preview.mesh) {
        const mesh = new Mesh(geometry, material)
        // Not an instance: it is drawn by the programs its page was drawn by.
        mesh.matrixAutoUpdate = false
        mesh.frustumCulled = true
        mesh.raycast = () => {}
        mesh.userData = {
          nodeIds: [entry.nodeId],
          subIds: [entry.address],
          compilerPage: true,
          pascalExport: 'strip',
        }
        page.cell.group.add(mesh)
        preview.mesh = mesh
      }
      preview.mesh.geometry = draw?.geometry ?? geometry
      preview.mesh.material = draw?.material ?? material
      preview.mesh.layers.mask = mask
      preview.mesh.castShadow =
        (entry.part.castShadow ?? false) &&
        (materialCastsShadow(material) ||
          (material.userData.wallTranslucent === true && materialCastsShadow(entry.material)))
      if (draw?.castShadow !== undefined) preview.mesh.castShadow = draw.castShadow
      // Slot edits report shadow changes explicitly, including changes between two overrides.
      preview.mesh.userData.shadowNeutral = true
      preview.mesh.receiveShadow = page.mesh.receiveShadow
      preview.mesh.renderOrder = page.mesh.renderOrder
      preview.mesh.matrix.copy(cellMatrix(page.cell, pose))
      preview.mesh.matrixWorldNeedsUpdate = true
      preview.mesh.updateWorldMatrix(true, false)
      touchDraw(preview.mesh)
    } else if (preview?.mesh) {
      preview.mesh.removeFromParent()
      delete preview.mesh
    }
    if (page.mesh instanceof InstancedMesh)
      this.placeSlot(page.mesh, slot, cellMatrix(page.cell, pose), !split && visible)
    else if (page.mesh instanceof BatchedMesh) {
      if (alternate && !page.alternate) {
        page.alternate = createAlternate(page, material)
        this.parts.pageGeneration++
      }
      const shownIn = split || !visible ? null : alternate ? 'alternate' : 'page'
      drawBatched(page, slot.instanceId, pose, shownIn)
    } else if (!page.ranges) {
      page.mesh.matrix.copy(cellMatrix(page.cell, pose))
      page.mesh.matrixWorldNeedsUpdate = true
      page.mesh.updateWorldMatrix(true, false)
    }
    // A bulk lift recomputes each affected page and cell once.
    if (!deferBounds) {
      page.bounds.union(drawBounds(entry, pose))
      page.cell.bounds.union(page.bounds)
      syncPageBounds(page)
    }
    if (refreshProxy && slot.proxy) this.parts.proxy(slot)
  }

  /** An instanced page draws its first slots only: one that hides trades places with the last drawn. */
  private placeSlot(mesh: InstancedMesh, slot: CompilerSlot, next: Matrix4, visible: boolean) {
    const id = slot.instanceId
    if (visible !== id < mesh.count) {
      const boundary = visible ? mesh.count++ : --mesh.count
      if (boundary !== id) {
        const other = this.parts.identity.fromGpu(slot.pageId, boundary)!
        swapInstances(mesh, id, boundary)
        // Remove both old GPU mappings before publishing either new one.
        this.parts.identity.delete(slot.primitive.key)
        this.parts.identity.delete(other.primitive.key)
        slot.instanceId = boundary
        other.instanceId = id
        this.parts.identity.set(slot.primitive.key, slot)
        this.parts.identity.set(other.primitive.key, other)
      }
      mesh.instanceMatrix.needsUpdate = true
    }
    if (visible) placeInstance(mesh, slot.instanceId, next)
  }

  removePreviewMesh(key: string): void {
    const preview = this.previewMeshes.get(key)
    if (!preview) return
    preview.mesh?.removeFromParent()
    this.previewMeshes.delete(key)
  }
}
