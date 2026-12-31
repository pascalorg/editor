import { type AnyNode, type HandleEditPlan, type NodePatch, nodeRegistry } from '@pascal-app/core'
import { isCompiledNode } from '@pascal-app/viewer'
import { nodeWith } from './node-with'

type Edit = Pick<HandleEditPlan, 'changes'> & Partial<HandleEditPlan>
type Nodes = Readonly<Record<string, AnyNode>>

/** The first frame draws the notice. By the next it has stood through a paint. */
export function dragNotice() {
  let text: string | null | undefined
  let frame: number | undefined
  return {
    show(next?: string | null) {
      if (next === text) return
      if (frame !== undefined) cancelAnimationFrame(frame)
      text = next
      frame = undefined
      if (text)
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            frame = undefined
          })
        })
    },
    get unseen() {
      return frame === undefined ? null : text
    },
  }
}

const createdBy = ({ changes, rooms = [] }: Edit) => [
  ...(changes.create ?? []).map(({ node }) => node),
  ...rooms.flatMap((patch: NodePatch) => (patch.op === 'create' ? [patch.node] : [])),
]

// Links, and the names of rooms and children, are stored in an order the ids decide, and a save
// gives the fields of a record back in its own.
function plain(value: unknown, key: string, named: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return named.get(value) ?? value
  if (!value || typeof value !== 'object') return value
  if (!Array.isArray(value))
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, entry]) => [k, plain(entry, k, named)]),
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
 * An edit as the views draw it. What goes onto a wall the edit adds is shown on that one, as long
 * as the scene draws that wall before it is written; else it is drafted on its draft.
 */
export function drawnEdit(
  { changes, writes, drafts }: HandleEditPlan,
  nodes: Nodes,
): Pick<HandleEditPlan, 'writes' | 'drafts'> {
  const added = new Map(drafts.map((node) => [node.id as string, node]))
  const carried = changes.update.filter(
    ({ id, data }) => nodes[id] && data.parentId && added.has(data.parentId),
  )
  // An invisible wall is no wall the edit builds, so it is in none of its drafts.
  const lines = changes.create.flatMap(({ node }) =>
    nodeRegistry.forNode(node)?.capabilities.boundsRooms === 'line' && !added.has(node.id)
      ? [node]
      : [],
  )
  if (!carried.length && !lines.length) return { writes, drafts }
  const ids = new Set<string>(carried.map(({ id }) => id))
  const ghosts = carried.filter(({ data }) => !isCompiledNode(added.get(data.parentId!)!))
  return {
    writes: [
      ...writes.filter(([id]) => !ids.has(id)),
      ...carried.map((entry) =>
        ghosts.includes(entry)
          ? ([entry.id, { visible: false }] as const)
          : ([entry.id, entry.data as Partial<AnyNode>] as const),
      ),
    ],
    drafts: [...drafts, ...lines, ...ghosts.map(({ id, data }) => nodeWith(nodes[id]!, data))],
  }
}
