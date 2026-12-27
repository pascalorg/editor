import type { AnyNodeId, FloorplanGeometry, GeometryContext } from '@pascal-app/core'
import { restingNodePlanFrame } from '../shared/resting-surface-plan'
import { sanitizeShelfDimensions } from './dimensions'
import type { ShelfNode } from './schema'

/**
 * 2D floor-plan representation of a shelf. The unit's outer footprint
 * projects to a rectangle of `width × depth` centered on the shelf's
 * position, rotated by its Y angle. For `bookshelf` / `cubby` with
 * columns > 1, vertical column dividers project as thin lines so the
 * grid is legible from above.
 *
 * Brackets / posts / individual boards are intentionally omitted — they
 * stack vertically under the topmost board from a top-down view and
 * adding them clutters the plan without conveying useful information.
 *
 * Its selected handles come from its descriptors, drawn by the plan's
 * handle layer.
 */
export function buildShelfFloorplan(node: ShelfNode, ctx?: GeometryContext): FloorplanGeometry {
  const shelf = sanitizeShelfDimensions(node)
  const parent = shelf.parentId ? ctx?.resolve(shelf.parentId as AnyNodeId) : undefined
  const hostedFrame =
    ctx && parent?.type === 'procedural-item' && parent.attachments[shelf.id] !== undefined
      ? restingNodePlanFrame(shelf, ctx.resolve)
      : null
  const [px, , pz] = hostedFrame?.position ?? shelf.position
  const ry = hostedFrame
    ? Math.atan2(hostedFrame.axes[2][0], hostedFrame.axes[2][2])
    : (shelf.rotation[1] ?? 0)
  // Floor-plan plots at `-ry` so SVG's CW-with-y-down `rotate` direction
  // ends up visually matching Three.js Y-rotation (CCW from a top-down
  // view) — same `rotation` value rotates the same way in both views.
  // Stair already does this; column / shelf / roof-segment now do too.
  const planRy = -ry
  const halfW = shelf.width / 2
  const halfD = shelf.depth / 2

  // Floor-plan fill: a single neutral fill regardless of `material`.
  // 2D doesn't render the actual paint material — surfaces in plan view
  // read as outline + tone, not photoreal texture.
  const footprintChildren: FloorplanGeometry[] = [
    {
      kind: 'rect',
      x: -halfW,
      y: -halfD,
      width: shelf.width,
      height: shelf.depth,
      fill: '#d6d3d1',
      stroke: '#1f2937',
      strokeWidth: 0.015,
      opacity: 0.9,
    },
  ]

  // Show column dividers for grid-style shelves so the cubby / bookshelf
  // grid is visible from above.
  if ((shelf.style === 'bookshelf' || shelf.style === 'cubby') && shelf.columns > 1) {
    const innerWidth = shelf.width - 2 * shelf.thickness
    const colStep = innerWidth / shelf.columns
    for (let c = 1; c < shelf.columns; c++) {
      const x = -innerWidth / 2 + c * colStep
      footprintChildren.push({
        kind: 'line',
        x1: x,
        y1: -halfD + shelf.thickness,
        x2: x,
        y2: halfD - shelf.thickness,
        stroke: '#1f2937',
        strokeWidth: 0.012,
        opacity: 0.7,
      })
    }
  }

  return {
    kind: 'group',
    transform: { translate: [px, pz], rotate: planRy },
    children: footprintChildren,
  }
}
