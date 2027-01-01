import { BatchedMesh, type BufferGeometry, type Material, type Matrix4, type Object3D } from 'three'
import { materialCastsShadow } from '../../lib/material-shadow'
import { cellMatrix, type Page, placeInstance } from './page-mesh'
import type { CompilerPrimitive } from './types'

/** What a batched page draws, for readers that draw the same from a buffer of their own. */
export type PageContents = {
  /** By instance, wound for the pose the page was built with. */
  readonly shapes: readonly BufferGeometry[]
  /** Holds a pane, which only sorts right in a draw of its own. */
  readonly glass: boolean
  /** The callback the page was built with. Whatever replaces it is not the compiler's. */
  readonly beforeRender: Object3D['onBeforeRender']
  /** Rises with each write that changes what the page draws. */
  version: number
  /** Instances that show. */
  shown: number
}

const contents = new WeakMap<Object3D, PageContents>()
const touched = new WeakMap<Object3D, number>()

/** Notes that the compiler has just changed what `mesh` draws. */
export function touchDraw(mesh: Object3D): void {
  touched.set(mesh, performance.now())
}

/** How long the compiler has left alone what `mesh` draws, in milliseconds. */
export function stillFor(mesh: Object3D): number {
  return performance.now() - (touched.get(mesh) ?? Number.NEGATIVE_INFINITY)
}

/** Undefined for all but the batched pages of a compiler, whatever `userData` a copy of one has. */
export function pageContents(mesh: Object3D): PageContents | undefined {
  return contents.get(mesh)
}

function track(mesh: BatchedMesh, shapes: PageContents['shapes'], glass: boolean): void {
  let shown = 0
  for (let id = 0; id < shapes.length; id++) if (mesh.getVisibleAt(id)) shown++
  mesh.visible = shown > 0
  contents.set(mesh, { shapes, glass, beforeRender: mesh.onBeforeRender, version: 0, shown })
  touchDraw(mesh)
}

const isPane = ({ part }: CompilerPrimitive) =>
  (part.metadata?.slotId ?? part.materialSlot) === 'glass'

/** Marks a page that was just built. `shapeOf` gives the shape its instance of a part has. */
export function trackPage(
  { mesh, entries }: Page,
  shapeOf: (entry: CompilerPrimitive) => BufferGeometry,
): void {
  if (!(mesh instanceof BatchedMesh)) return
  const parts = [...entries.values()]
  track(mesh, parts.map(shapeOf), parts.some(isPane))
}

/** The page's batch for its alternate material, with nothing in it yet. */
export function createAlternate({ mesh, entries, cell }: Page, material: Material): BatchedMesh {
  const batch = (mesh as BatchedMesh).clone()
  batch.material = material
  batch.castShadow = mesh.castShadow && materialCastsShadow(material)
  for (let id = 0; id < entries.size; id++) batch.setVisibleAt(id, false)
  batch.raycast = () => {}
  const { shapes, glass } = contents.get(mesh)!
  track(batch, shapes, glass)
  cell.group.add(batch)
  return batch
}

/** Shows an instance at `pose`, or hides it. Only a change to what is drawn counts as one. */
function drawInstance(mesh: BatchedMesh, id: number, pose: Matrix4 | null, visible: boolean): void {
  const page = contents.get(mesh)!
  const moved = pose !== null && placeInstance(mesh, id, pose)
  const swapped = mesh.getVisibleAt(id) !== visible
  if (swapped) {
    mesh.setVisibleAt(id, visible)
    page.shown += visible ? 1 : -1
    mesh.visible = page.shown > 0
  }
  if (!swapped && !(moved && visible)) return
  page.version++
  touchDraw(mesh)
}

/** Draws a part in the batch of its own material, in the alternate one, or in neither. */
export function drawBatched(
  page: Page,
  id: number,
  pose: Matrix4,
  shownIn: 'page' | 'alternate' | null,
): void {
  const { mesh, alternate, cell } = page
  drawInstance(mesh as BatchedMesh, id, cellMatrix(cell, pose), shownIn === 'page')
  if (!alternate) return
  alternate.layers.mask = mesh.layers.mask
  const inAlternate = shownIn === 'alternate'
  drawInstance(alternate, id, inAlternate ? cellMatrix(cell, pose) : null, inAlternate)
}
