import {
  type AnyNode,
  type AnyNodeId,
  type HandleEditPlan,
  type NodePatch,
  nodeRegistry,
} from '@pascal-app/core'
import { nodeWith } from './node-with'

type Edit = Pick<HandleEditPlan, 'changes'> & Partial<HandleEditPlan>
type Nodes = Readonly<Record<string, AnyNode>>

const createdBy = ({ changes, rooms = [] }: Edit) => [
  ...(changes.create ?? []).map(({ node }) => node),
  ...rooms.flatMap((patch: NodePatch) => (patch.op === 'create' ? [patch.node] : [])),
]

// Links, and the names of rooms and children, are stored in an order the ids decide.
function plain(value: unknown, key: string, named: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return named.get(value) ?? value
  if (!value || typeof value !== 'object') return value
  if (!Array.isArray(value))
    return Object.fromEntries(
      Object.entries(value).map(([k, entry]) => [k, plain(entry, k, named)]),
    )
  const entries = value.map((entry) => plain(entry, '', named))
  return key === 'links' || typeof entries[0] === 'string'
    ? entries.map((entry) => JSON.stringify(entry)).sort()
    : entries
}

/**
 * The whole of an edit as one string: every node it makes, changes and does away with, on every
 * storey, and what a person is told of it. The same for two edits that leave the scene alike,
 * whatever ids they would mint. A release writes only the edit that was last shown.
 */
export function editKey(edit: Edit, nodes: Nodes): string {
  const { changes, rooms = [], reason = null, notice = null, refused = false } = edit
  // Named by what it is: rooms come in an order the minted ids decide.
  const unnamed = new Map(createdBy(edit).map(({ id }) => [id as string, 'new']))
  const looks = (node: AnyNode) => JSON.stringify(plain(node, '', unnamed))
  const minted = new Map(
    createdBy(edit)
      .map((node) => ({ id: node.id as string, look: looks(node) }))
      .sort((a, b) => (a.look < b.look ? -1 : a.look > b.look ? 1 : 0))
      .map(({ id }, index) => [id, `new:${index}`]),
  )
  const gone = [
    ...(changes.delete ?? []),
    ...rooms.flatMap((patch) => (patch.op === 'delete' ? [patch.id] : [])),
  ].map((id) => nodes[id])
  const text = (value: unknown) => JSON.stringify(plain(value, '', minted))
  const { create = [], update = [], ...rest } = changes
  return text([
    create,
    update.map(text).sort(),
    rest,
    rooms.map(text).sort(),
    gone,
    reason,
    notice,
    refused,
  ])
}

/**
 * An edit as the views draw it. What goes from a wall there onto one the edit adds is drawn on
 * that one, as an addition: its own drawing can only stand on the wall it is on now.
 */
export function drawnEdit(
  { changes, writes, drafts }: HandleEditPlan,
  nodes: Nodes,
): Pick<HandleEditPlan, 'writes' | 'drafts'> {
  const added = new Set<string | null>(drafts.map(({ id }) => id))
  const carried = new Map<AnyNodeId, AnyNode>()
  for (const { id, data } of changes.update)
    if (nodes[id] && data.parentId && added.has(data.parentId))
      carried.set(id, nodeWith(nodes[id], data))
  // An invisible wall is no wall the edit builds, so it is in none of its drafts.
  const lines = changes.create.flatMap(({ node }) =>
    nodeRegistry.forNode(node)?.capabilities.boundsRooms === 'line' && !added.has(node.id)
      ? [node]
      : [],
  )
  if (!carried.size && !lines.length) return { writes, drafts }
  return {
    writes: [
      ...writes.filter(([id]) => !carried.has(id)),
      ...[...carried.keys()].map((id) => [id, { visible: false }] as const),
    ],
    drafts: [...drafts, ...lines, ...carried.values()],
  }
}
