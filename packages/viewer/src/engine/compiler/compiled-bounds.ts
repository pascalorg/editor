import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { Box3, Matrix4, Vector3 } from 'three'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import type { CompiledParts } from './compiled-parts'
import { type Cell, type DrawnBounds, drawBounds, type Page, syncPageBounds } from './page-mesh'
import type { ShownParts } from './shown-parts'
import type { CompilerPrimitive } from './types'

const scratch = new Vector3()
const local = new Matrix4()
const partBounds = new Box3()
const turned = new Matrix4()

export function copyBounds(out: Box3, part: PlainMeshPart, matrix: Matrix4) {
  const [x, y, z, x1, y1, z1] = part.bounds
  out.min.set(x, y, z)
  out.max.set(x1, y1, z1)
  return out.applyMatrix4(matrix)
}

/** The boxes of pages, cells, storeys and nodes, as their parts are shown. */
export class CompiledBounds {
  readonly storeyBounds = new Map<string, Box3>()
  readonly storeyDrawn = new Map<string, DrawnBounds & { turn: Matrix4; fresh: boolean }>()

  constructor(
    private readonly parts: CompiledParts,
    private readonly storeyPages: ReadonlyMap<string, ReadonlySet<Page>>,
    private readonly shown: ShownParts,
  ) {}

  refitPage(page: Page, cell = true) {
    page.bounds.makeEmpty()
    for (const entry of page.entries.values())
      page.bounds.union(drawBounds(entry, this.shown.pose(entry)))
    syncPageBounds(page)
    if (cell) this.refitCell(page.cell)
  }

  refitCell({ bounds, pages }: Cell) {
    bounds.makeEmpty()
    for (const id of pages) bounds.union(this.parts.pages.get(id)!.bounds)
  }

  /** Page bounds are in storey space, including live preview poses. */
  expandWorldBounds(target: Box3): void {
    const world = new Box3()
    this.parts.root.updateWorldMatrix(true, false, true)
    for (const [id, pages] of this.storeyPages) {
      const storey = this.parts.storeys.get(id)!
      storey.updateWorldMatrix(false, false, true)
      let cached = this.storeyBounds.get(id)
      if (!cached) {
        cached = new Box3()
        for (const page of pages) {
          this.parts.stats.boundsPages++
          cached.union(page.bounds)
        }
        this.storeyBounds.set(id, cached)
      }
      target.union(world.copy(cached).applyMatrix4(storey.matrixWorld))
    }
  }

  staleBounds(storeyId: string) {
    this.storeyBounds.delete(storeyId)
    this.staleDrawn(storeyId)
  }

  staleDrawn(storeyId: string) {
    const drawn = this.storeyDrawn.get(storeyId)
    if (drawn) drawn.fresh = false
  }

  /** Union the box of one part, as `frame` puts it, with every part or with what shows of them. */
  private expandPart(entry: CompilerPrimitive, frame: Matrix4, all?: Box3, shown?: Box3) {
    this.parts.stats.boundsParts++
    copyBounds(partBounds, entry.part, local.multiplyMatrices(frame, this.shown.pose(entry)))
    all?.union(partBounds)
    const node = this.shown.nodeVisibility.get(entry.nodeId)
    if (
      shown &&
      entry.part.visible !== false &&
      !entry.pickOnly &&
      !entry.part.metadata?.shadowOnly &&
      node?.visible !== false &&
      ((node?.mask ?? 1 << SCENE_LAYER) & ~(1 << SHADOW_ONLY_LAYER)) !== 0
    )
      shown.union(partBounds)
  }

  private storeyShows(id: string) {
    const mask = this.shown.storeyVisibility.get(id)?.mask ?? 1 << SCENE_LAYER
    return !!this.parts.storeys.get(id)?.visible && (mask & ~(1 << SHADOW_ONLY_LAYER)) !== 0
  }

  /**
   * What is drawn on a storey, in the world. Kept until geometry, a pose or a visibility on it
   * changes, and then only the pages that changed are read again. Moving a storey costs nothing.
   */
  expandStoreyBounds(id: string, target: Box3, shownOnly = false): void {
    const pages = this.storeyPages.get(id)
    const storey = this.parts.storeys.get(id)
    if (!(pages && storey) || (shownOnly && !this.storeyShows(id))) return
    this.parts.root.updateWorldMatrix(true, false, true)
    storey.updateWorldMatrix(false, false, true)
    turned.copy(storey.matrixWorld).setPosition(0, 0, 0)
    let drawn = this.storeyDrawn.get(id)
    if (!drawn?.turn.equals(turned)) {
      drawn = { all: new Box3(), shown: new Box3(), turn: turned.clone(), fresh: false }
      this.storeyDrawn.set(id, drawn)
      for (const page of pages) page.drawn = undefined
    }
    if (!drawn.fresh) {
      drawn.all.makeEmpty()
      drawn.shown.makeEmpty()
      for (const page of pages) {
        if (!page.drawn) {
          page.drawn = { all: new Box3(), shown: new Box3() }
          for (const entry of page.entries.values())
            this.expandPart(entry, drawn.turn, page.drawn.all, page.drawn.shown)
        }
        drawn.all.union(page.drawn.all)
        drawn.shown.union(page.drawn.shown)
      }
      drawn.fresh = true
    }
    const box = shownOnly ? drawn.shown : drawn.all
    if (!box.isEmpty())
      target.union(
        partBounds.copy(box).translate(scratch.setFromMatrixPosition(storey.matrixWorld)),
      )
  }

  /** The parts of one node, in the world. */
  expandNodeBounds(nodeId: string, target: Box3, shownOnly = false): void {
    this.parts.root.updateWorldMatrix(true, false, true)
    for (const key of this.parts.identity.nodes.get(nodeId) ?? []) {
      const entry = this.parts.identity.slots.get(key)!.primitive
      if (shownOnly && !this.storeyShows(entry.storeyId)) continue
      const storey = this.parts.storeys.get(entry.storeyId)!
      storey.updateWorldMatrix(false, false, true)
      this.expandPart(
        entry,
        storey.matrixWorld,
        shownOnly ? undefined : target,
        shownOnly ? target : undefined,
      )
    }
  }
}
