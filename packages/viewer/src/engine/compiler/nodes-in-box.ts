import { Box3, Matrix4 } from 'three'
import { copyBounds } from './compiled-bounds'
import type { RenderCompiler } from './render-compiler'

const local = new Matrix4()
const bounds = new Box3()

/**
 * The nodes that `RenderCompiler.pick` can meet in a box of the world, as it poses them now: many rays
 * in one place are then spared the rest of the scene. `among` narrows an earlier answer. Undefined
 * where the compiler has no cells to read, as one that only stands for it in a test: any may be there.
 */
export function nodesInBox(
  compiler: RenderCompiler,
  box: Box3,
  among?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  if (!compiler.cells) return undefined
  const found = new Set<string>()
  compiler.root.updateWorldMatrix(true, false, true)
  for (const storey of compiler.storeys.values()) storey.updateWorldMatrix(false, false, true)
  for (const cell of compiler.cells.values()) {
    const { matrixWorld } = cell.group.parent!
    if (!bounds.copy(cell.bounds).applyMatrix4(matrixWorld).intersectsBox(box)) continue
    for (const pageId of cell.pages) {
      const page = compiler.pages.get(pageId)!
      if (!bounds.copy(page.bounds).applyMatrix4(matrixWorld).intersectsBox(box)) continue
      for (const entry of page.entries.values()) {
        if (found.has(entry.nodeId) || among?.has(entry.nodeId) === false) continue
        local.multiplyMatrices(matrixWorld, compiler.shown.pose(entry))
        // The opening that the pointer finds reaches past the parts that are drawn in it.
        if (entry.pickVolume || copyBounds(bounds, entry.part, local).intersectsBox(box))
          found.add(entry.nodeId)
      }
    }
  }
  return found
}
