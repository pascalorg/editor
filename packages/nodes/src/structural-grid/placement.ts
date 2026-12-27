import { type AnyNode, queryNodes, type StructuralGridNode } from '@pascal-app/core'

type PlanPoint = [number, number]
type StructuralGridLabelFamily = 'numeric' | 'alphabetic'
export function structuralGridLabelFamily(
  start: PlanPoint,
  end: PlanPoint,
): StructuralGridLabelFamily {
  return Math.abs(end[1] - start[1]) >= Math.abs(end[0] - start[0]) ? 'numeric' : 'alphabetic'
}

export function alphabeticGridLabel(index: number): string {
  let value = Math.max(0, Math.floor(index))
  let label = ''
  do {
    label = String.fromCharCode(65 + (value % 26)) + label
    value = Math.floor(value / 26) - 1
  } while (value >= 0)
  return label
}

export function nextStructuralGridLabel(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
  start: PlanPoint,
  end: PlanPoint,
): string {
  const family = structuralGridLabelFamily(start, end)
  const used = new Set(
    queryNodes<StructuralGridNode>(nodes, { type: 'structural-grid', parentId: levelId })
      .filter((node) => structuralGridLabelFamily(node.start, node.end) === family)
      .map((node) => node.label.toUpperCase()),
  )

  for (let index = 0; ; index += 1) {
    const candidate = family === 'numeric' ? String(index + 1) : alphabeticGridLabel(index)
    if (!used.has(candidate)) return candidate
  }
}
