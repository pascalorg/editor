import { getRunSpanGroups } from '../lib/cabinet-spans'
import type { Vec3 } from '../procedural-items/recipe'
import type { Frame } from '../procedural-items/spatial'
import { hasNativeTrait } from '../schema/element-base-kinds'
import type { RoofNode } from '../schema/nodes/roof'
import type { RoofSegmentNode } from '../schema/nodes/roof-segment'
import type { AnyNode } from '../schema/types'
import type { SurfaceGet } from './surface-charts'

export const dot = (a: Vec3, b: Vec3) => a.reduce((sum, value, i) => sum + value * b[i]!, 0)
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
export const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v)
  return v.map((n) => n / length) as Vec3
}
export const subtract = (a: Vec3, b: Vec3): Vec3 => a.map((n, i) => n - b[i]!) as Vec3

export function relativeSurfaceFrame(surface: Frame, parent: Frame): Frame {
  return {
    position: parent.axes.map((axis) =>
      dot(subtract(surface.position, parent.position), axis),
    ) as Vec3,
    axes: surface.axes.map((axis) => parent.axes.map((p) => dot(axis, p)) as Vec3) as Frame['axes'],
  }
}

/** Countertop identities and heights share the renderer's contiguous module spans. */
export function countertopSurfaces(node: Extract<AnyNode, { type: 'cabinet' }>, get: SurfaceGet) {
  if (!node.withCountertop || node.countertopThickness <= 0) return []
  const modules = node.children.map(get).filter((child) => child?.type === 'cabinet-module')
  const groups = getRunSpanGroups(modules, { runTier: node.runTier })
  return groups
    .filter(({ span }) => span.hasCountertop)
    .flatMap(({ span, modules }, index) => {
      const minX = span.minX - node.countertopOverhang
      const maxX = span.maxX + node.countertopOverhang
      const minZ = span.minZ - (node.barLedge?.edge === 'back' ? 0 : node.countertopBackOverhang)
      const maxZ = span.maxZ + node.countertopOverhang
      const tops = modules.map((module) => ({
        feature: `countertop:${module.id}`,
        height: span.topY + node.countertopThickness,
        minX,
        maxX,
        minZ,
        maxZ,
      }))
      const bar = node.barLedge
      if (
        bar &&
        (bar.edge === 'back' ||
          (bar.edge === 'left' && index === 0) ||
          (bar.edge === 'right' && index === groups.length - 1))
      ) {
        const edgeZ = span.minZ - (node.withFinishedBack ? node.boardThickness : 0)
        tops.push({
          feature: `bar:${bar.edge}:${modules[0]!.id}`,
          height: bar.height,
          minX:
            bar.edge === 'left' ? span.minX - bar.depth : bar.edge === 'right' ? span.maxX : minX,
          maxX:
            bar.edge === 'right' ? span.maxX + bar.depth : bar.edge === 'left' ? span.minX : maxX,
          minZ: bar.edge === 'back' ? edgeZ - bar.depth : minZ,
          maxZ: bar.edge === 'back' ? edgeZ : maxZ,
        })
      }
      return tops
    })
}

export function surfaceParentHeight(node: AnyNode | undefined): number | undefined {
  return node?.type === 'level' ? node.height : 2.5
}

/** Only a curb on another roof contributes a support reference. */
export function roofCurb(roof: RoofNode) {
  return roof.support?.kind === 'roof' ? roof.support : undefined
}

export function roofSurfaceMembers(
  node: Extract<AnyNode, { type: 'roof' }>,
  get: SurfaceGet,
): RoofSegmentNode[] {
  return node.children.map(get).filter((child) => hasNativeTrait(child, 'roofSurface'))
}
