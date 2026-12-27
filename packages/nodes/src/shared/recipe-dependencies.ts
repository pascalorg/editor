import type { AnyNode, AnyNodeId, GeometryContext } from '@pascal-app/core'
import { isElementNode, isGeneralElement, isNativeWall } from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { hangerSceneNodes, planRunHangers } from './run-hanger-recipe'

export type RecipeDependencies = {
  hangers?: {
    center: [number, number, number]
    anchor: [number, number, number]
    direction: [number, number, number]
  }[]
  nodes?: Record<string, JsonValue>
  children?: string[]
  siblings?: string[]
  parentId?: string | null
}

/** Slice only inputs needed by a recipe before sending work across the buffer boundary. */
export function resolveRecipeDependencies(
  node: AnyNode,
  ctx?: Partial<GeometryContext>,
): RecipeDependencies {
  if (isGeneralElement(node)) {
    const nodes: Record<string, JsonValue> = {}
    const addType = (id?: AnyNodeId) => {
      if (!id || nodes[id]) return
      const type = ctx?.resolve?.<AnyNode>(id)
      if (type?.type !== 'element-type') return
      nodes[id] = type as unknown as JsonValue
      for (const part of type.parts ?? []) addType(part.typeId)
    }
    addType(node.typeId)
    for (const child of ctx?.hosted?.(node.id) ?? ctx?.children ?? []) {
      if (!isElementNode(child) || child.hostedBy?.hostId !== node.id) continue
      nodes[child.id] = child as unknown as JsonValue
      addType(child.typeId)
    }
    return { nodes }
  }
  if (node.type === 'pipe-segment' || node.type === 'duct-segment') {
    return {
      hangers: node.autoHangers
        ? planRunHangers(node, hangerSceneNodes(ctx)).map(({ center, anchor, direction }) => ({
            center: center.toArray(),
            anchor: anchor.toArray(),
            direction: direction.toArray(),
          }))
        : [],
    }
  }
  if (node.type !== 'cabinet' && node.type !== 'cabinet-module') return {}
  const nodes: Record<string, JsonValue> = {}
  const add = (value: AnyNode | undefined | null) => {
    if (value) nodes[value.id] = value as unknown as JsonValue
  }
  add(node)
  for (const child of ctx?.children ?? []) add(child)
  for (const sibling of ctx?.siblings ?? []) {
    add(sibling)
    for (const id of 'children' in sibling ? sibling.children : [])
      add(ctx?.resolve?.<AnyNode>(id as AnyNodeId))
  }
  let parent = ctx?.parent
  while (parent) {
    add(parent)
    if (parent.type === 'level') {
      for (const id of parent.children) {
        const child = ctx?.resolve?.<AnyNode>(id as AnyNodeId)
        if (isNativeWall(child)) add(child)
      }
      break
    }
    parent = parent.parentId ? ctx?.resolve?.<AnyNode>(parent.parentId as AnyNodeId) : undefined
  }
  return {
    nodes,
    children: ctx?.children?.map((child) => child.id) ?? [],
    siblings: ctx?.siblings?.map((sibling) => sibling.id) ?? [],
    parentId: ctx?.parent?.id ?? null,
  }
}

export function recipeContext(node: AnyNode, deps: RecipeDependencies): GeometryContext {
  const nodes = (deps.nodes ?? {}) as unknown as Record<AnyNodeId, AnyNode>
  return {
    resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
    parent: deps.parentId ? (nodes[deps.parentId as AnyNodeId] ?? null) : null,
    children: (deps.children ?? []).flatMap((id) =>
      nodes[id as AnyNodeId] ? [nodes[id as AnyNodeId]!] : [],
    ),
    siblings: (deps.siblings ?? []).flatMap((id) =>
      nodes[id as AnyNodeId] ? [nodes[id as AnyNodeId]!] : [],
    ),
  }
}
