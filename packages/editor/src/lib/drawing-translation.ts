import type { AnyNode } from '@pascal-app/core'

/** Outline-defined nodes translate their authored points; no mesh transform is read. */
export function translateDrawing(node: AnyNode, dx: number, dz: number): Partial<AnyNode> {
  const source = node as Record<string, unknown>
  const point = (p: number[]) =>
    p.length === 2 ? [p[0]! + dx, p[1]! + dz] : [p[0]! + dx, p[1], p[2]! + dz]
  const patch: Record<string, unknown> = {}
  for (const field of ['start', 'end', 'center', 'position'])
    if (Array.isArray(source[field])) patch[field] = point(source[field] as number[])
  for (const field of ['polygon', 'path', 'outline'])
    if (Array.isArray(source[field])) patch[field] = (source[field] as number[][]).map(point)
  if (Array.isArray(source.holes))
    patch.holes = (source.holes as number[][][]).map((ring) => ring.map(point))
  return patch as Partial<AnyNode>
}
