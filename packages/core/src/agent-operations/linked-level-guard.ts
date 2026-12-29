import { AgentRefusal } from '../agent-tools/refusal'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import type { AnyNode, LevelNode } from '../schema'
import { isDerivedNode } from '../store/derived-node-guard'
import { levelsOf } from './scene-queries'
import type { AgentOperation, NodeWrite, SceneChanges, SceneNodes } from './types'

// A linked level shows its prototype's content; a node of its own is drawn nowhere and read by no
// tool, until a detach copies the prototype's nodes in beside it. So nothing is written onto one. A
// link that no longer resolves shows nothing else and cannot be detached: that level stays writable.

type Host = (id: string) => AnyNode | undefined

const asLevel = (node: AnyNode | undefined) => (node?.type === 'level' ? node : undefined)

/** The level a node hosted on `hostId` stands on, `hostId` itself included. */
function levelAt(hostId: string | null | undefined, nodeOf: Host): LevelNode | undefined {
  const seen = new Set<string>()
  for (let id = hostId; id && !seen.has(id); ) {
    seen.add(id)
    const node = nodeOf(id)
    const level = asLevel(node)
    if (level) return level
    id = node?.parentId
  }
  return undefined
}

/** Whether a level shows another one's content in place of its own. */
export const showsPrototype = (nodes: SceneNodes, level: LevelNode): boolean =>
  Boolean(level.instanceOf && resolveLinkedLevelPrototype(nodes, level))

function linkedRefusal(level: LevelNode, what: string, details: Record<string, unknown> = {}) {
  const { prototypeLevelId } = level.instanceOf!
  return new AgentRefusal(
    'level_is_linked',
    `${level.name || level.id} (${level.id}) is a linked instance of ${prototypeLevelId}: it shows that level's content, and ${what} of its own would stay hidden until a detach doubles it. Detach it first with detach_level_instance({ levelId: "${level.id}" }), or edit the prototype level ${prototypeLevelId} instead. Nothing was changed.`,
    { levelId: level.id, prototypeLevelId, ...details },
  )
}

/** Why nothing may be placed on `hostId`, a linked level or a node standing on one, or null. */
export function linkedHostRefusal(
  nodes: SceneNodes,
  hostId: string | null | undefined,
  what = 'content',
): AgentRefusal | null {
  const level = levelAt(hostId, (id) => nodes[id])
  return level && showsPrototype(nodes, level) ? linkedRefusal(level, what) : null
}

/** {@link linkedHostRefusal}, thrown. */
export function refuseLinkedHost(
  nodes: SceneNodes,
  hostId: string | null | undefined,
  what?: string,
) {
  const refusal = linkedHostRefusal(nodes, hostId, what)
  if (refusal) throw refusal
}

/** Nodes a linked level holds of its own, the floors and ceilings its host derives left out. */
export const ownContentOf = (nodes: SceneNodes, level: LevelNode): AnyNode[] =>
  level.children.flatMap((id) => {
    const node = nodes[id]
    return node && !isDerivedNode(node) ? [node] : []
  })

/** What each linked level hides of its own, levels that hide nothing left out. */
export const hiddenContent = (nodes: SceneNodes) =>
  levelsOf(nodes).flatMap((level) => {
    const own = showsPrototype(nodes, level) ? ownContentOf(nodes, level) : []
    return own.length ? [{ level, own }] : []
  })

export const hidesOwnContent = (nodes: SceneNodes): boolean => hiddenContent(nodes).length > 0

/**
 * Why these writes, in their order, may not land: one creates a node on a level that is linked once
 * they all have, or moves one there, or has a level that keeps content of its own show another's:
 * by linking it, or by bringing its missing prototype back. A write that detaches the level lets the
 * others in. Null when they may, which reads only the written nodes' hosts, and every level when one
 * is created.
 */
export function linkedWriteRefusal(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
): AgentRefusal | null {
  const written = new Map<string, AnyNode | undefined>()
  const nodeOf: Host = (id) => (written.has(id) ? written.get(id) : nodes[id])
  const placed = new Set<string>()
  for (const write of writes) {
    if (write.op === 'create') {
      const { node, parentId } = write
      written.set(node.id, parentId ? ({ ...node, parentId } as AnyNode) : node)
      placed.add(node.id)
    } else if (write.op === 'delete') written.set(write.id, undefined)
    else {
      const node = nodeOf(write.id)
      if (!node) continue
      written.set(write.id, { ...node, ...write.data } as AnyNode)
      if (nodeOf(write.id)!.parentId !== node.parentId) placed.add(write.id)
    }
  }
  const showsAnother = (level: LevelNode) =>
    Boolean(level.instanceOf) &&
    showsPrototype({ ...nodes, ...Object.fromEntries(written) } as SceneNodes, level)
  for (const id of placed) {
    const node = nodeOf(id)
    const level = levelAt(node?.parentId, nodeOf)
    if (node && level && showsAnother(level))
      return linkedRefusal(level, `the ${node.type} ${id}`, { id })
  }
  const bringsLevel = [...written].some(([id, node]) => asLevel(node) && !nodes[id])
  for (const id of bringsLevel ? levelsOf(nodes).map((level) => level.id) : written.keys()) {
    const before = asLevel(nodes[id])
    const level = asLevel(nodeOf(id))
    if (!before || !level || !showsAnother(level) || showsPrototype(nodes, before)) continue
    const kept = ownContentOf(nodes, before).filter((child) => nodeOf(child.id)?.parentId === id)
    if (kept.length)
      return new AgentRefusal(
        'linked_level_own_content',
        `${level.name || id} (${id}) holds ${kept.length} node${kept.length === 1 ? '' : 's'} of its own, which a linked instance would hide. Delete or move them first, or make the linked floor with duplicate_level (mode: "linked"). Nothing was changed.`,
        { levelId: id, id, nodeIds: kept.map((child) => child.id) },
      )
  }
  return null
}

const asWrites = ({ update, create, delete: deleted }: SceneChanges): NodeWrite[] => [
  ...(update ?? []).map(({ id, data }) => ({ op: 'update' as const, id, data })),
  ...(create ?? []).map(({ node, parentId }) => ({ op: 'create' as const, node, parentId })),
  ...(deleted ?? []).map((id) => ({ op: 'delete' as const, id })),
]

/** Throws {@link linkedWriteRefusal} of an operation's changes. */
export function refuseLinkedLevelChanges(nodes: SceneNodes, changes: SceneChanges | undefined) {
  const refusal = changes && linkedWriteRefusal(nodes, asWrites(changes))
  if (refusal) throw refusal
}

/**
 * Operations by tool name, each refused where its changes would put content on a linked level. The
 * ones named in `asTheyAre` are left as they are.
 */
export const keepingLinkedLevels = <Operations extends Record<string, AgentOperation<never>>>(
  operations: Operations,
  asTheyAre: readonly (keyof Operations)[],
): Operations =>
  Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      asTheyAre.includes(name)
        ? operation
        : (((nodes, input, context) => {
            const outcome = operation(nodes, input, context)
            refuseLinkedLevelChanges(nodes, outcome.changes)
            return outcome
          }) satisfies AgentOperation<never>),
    ]),
  ) as Operations
