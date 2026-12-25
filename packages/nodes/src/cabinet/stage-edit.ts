import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  editRecord,
  nodeRegistry,
  queryNodes,
  type SceneApi,
} from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>

export type StagedEdit = {
  /** The scene as the edit leaves it. */
  nodes: Record<AnyNodeId, AnyNode>
  create: { node: AnyNode; parentId?: AnyNodeId }[]
  /** The fields that differ, and only those. */
  update: { id: AnyNodeId; data: Partial<AnyNode> }[]
  delete: AnyNodeId[]
}

/**
 * Runs an edit written against `SceneApi` on a view of the scene and returns what it changed, so
 * several writes become one plan: previewed, checked and committed as a whole, or not at all.
 */
export function stageSceneEdit(before: Nodes, apply: (scene: SceneApi) => void): StagedEdit {
  const nodes = editRecord(before as Record<string, AnyNode>) as Record<AnyNodeId, AnyNode>
  const touched = new Set<AnyNodeId>()
  const write = (id: AnyNodeId, node: AnyNode) => {
    touched.add(id)
    nodes[id] = node
  }
  const updateNode = (id: AnyNodeId, data: Partial<AnyNode>) => {
    if (nodes[id]) write(id, { ...nodes[id], ...data } as AnyNode)
  }
  const remove = (id: AnyNodeId, pending: Set<AnyNodeId>) => {
    const node = nodes[id]
    if (!node) return
    pending.add(id)
    const patches =
      nodeRegistry
        .get(node.type)
        ?.parametrics?.onDelete?.(node as never, nodes, pending, pending) ?? []
    for (const patch of patches) if (!pending.has(patch.id)) updateNode(patch.id, patch.data)
    for (const child of queryNodes(nodes, { parentId: id })) remove(child.id as AnyNodeId, pending)
    const parent = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
    if (parent && 'children' in parent)
      updateNode(
        parent.id as AnyNodeId,
        {
          children: (parent.children as string[]).filter((child) => child !== id),
        } as Partial<AnyNode>,
      )
    touched.add(id)
    delete nodes[id]
  }
  const createNode = (node: AnyNode, parentId?: AnyNodeId) => {
    write(
      node.id as AnyNodeId,
      parentId && node.type !== 'element-type' ? ({ ...node, parentId } as AnyNode) : node,
    )
    const parent = parentId ? nodes[parentId] : undefined
    if (parent && 'children' in parent && !(parent.children as string[]).includes(node.id))
      updateNode(
        parent.id as AnyNodeId,
        {
          children: [...parent.children, node.id],
        } as Partial<AnyNode>,
      )
  }
  apply(
    createSceneApi({
      getState: () => ({
        nodes,
        rootNodeIds: [],
        dirtyNodes: new Set<AnyNodeId>(),
        updateNode,
        deleteNode: (id: AnyNodeId) => remove(id, new Set()),
        createNode,
        createNodes: (ops) => {
          for (const op of ops) createNode(op.node, op.parentId ?? undefined)
        },
        markDirty() {},
      }),
      temporal: { getState: () => ({ pause() {}, resume() {} }) },
    }),
  )
  const edit: StagedEdit = { nodes, create: [], update: [], delete: [] }
  for (const id of touched) {
    const was = before[id] as Record<string, unknown> | undefined
    const now = nodes[id] as (AnyNode & Record<string, unknown>) | undefined
    if (!was) {
      if (now)
        edit.create.push({
          node: now,
          ...(now.parentId ? { parentId: now.parentId as AnyNodeId } : {}),
        })
    } else if (!now) edit.delete.push(id)
    else {
      const data = Object.fromEntries(
        [...new Set([...Object.keys(was), ...Object.keys(now)])]
          .filter((key) => JSON.stringify(was[key]) !== JSON.stringify(now[key]))
          .map((key) => [key, now[key]]),
      ) as Partial<AnyNode>
      if (Object.keys(data).length) edit.update.push({ id, data })
    }
  }
  return edit
}

/** Writes a staged edit in one undoable step. */
export function commitStagedEdit(sceneApi: SceneApi, edit: StagedEdit): void {
  sceneApi.applyChanges!({ create: edit.create, update: edit.update, delete: edit.delete })
  for (const { id } of edit.update) sceneApi.markDirty(id)
}
