import { AgentRefusal } from '../agent-tools/refusal'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import type { AnyNode, LevelNode } from '../schema'
import { isDerivedNode } from '../store/derived-node-guard'
import { writesOf } from './apply-changes'
import { levelIdOf, levelsOf } from './scene-queries'
import { stageWrites } from './staged-writes'
import type { AgentOperation, NodeWrite, SceneChanges, SceneNodes } from './types'

// A linked level shows its prototype's content; a node of its own is drawn nowhere and read by no
// tool, until a detach copies the prototype's nodes in beside it. So nothing is written onto one. A
// link that no longer resolves shows nothing else and cannot be detached: that level stays writable.

/** The level a node hosted on `hostId` stands on, `hostId` itself included. */
const levelAt = (nodes: SceneNodes, hostId: string | null | undefined): LevelNode | undefined =>
  nodes[levelIdOf(nodes, hostId ?? '') ?? ''] as LevelNode | undefined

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
  const level = levelAt(nodes, hostId)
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
 * they all have, or moves one there; or they have a level that holds content of its own show
 * another's, by linking it, or by mending any link of the chain it follows or the level that chain
 * ends on. A write that detaches the level lets the others in. Null when they may, which reads only
 * the written nodes' hosts, and every level when a level is made, moved, linked or given children.
 */
export function linkedWriteRefusal(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
): AgentRefusal | null {
  const { nodes: after, created, fields } = stageWrites(nodes, writes)
  const hosted = [...fields].flatMap(([id, set]) => (set.has('parentId') ? [id] : []))
  for (const id of new Set([...created, ...hosted])) {
    const node = after[id]
    if (!node) continue
    const placed = created.has(id) || created.has(node.parentId ?? '')
    if (!placed && node.parentId === nodes[id]?.parentId) continue
    const level = levelAt(after, node.parentId)
    if (level && showsPrototype(after, level))
      return linkedRefusal(level, `the ${node.type} ${id}`, { id })
  }
  const listed = [...fields].flatMap(([id, set]) => (set.has('children') ? [id] : []))
  const links = [...fields.values()].some((set) => set.has('instanceOf'))
  if (!links && ![...created, ...hosted, ...listed].some((id) => levelIdOf(after, id) === id))
    return null
  const lists = new Set([...created, ...listed])
  const deleted = new Set(writes.flatMap((write) => (write.op === 'delete' ? [write.id] : [])))
  for (const level of levelsOf(after)) {
    if (!showsPrototype(after, level)) continue
    const before = nodes[level.id] as LevelNode | undefined
    const held = before ? ownContentOf(nodes, before).map((child) => child.id) : []
    // What it hid already is verify_scene's to flag: only what these writes would hide counts.
    const hidden = new Set(before && showsPrototype(nodes, before) ? held : [])
    // A level's written `children` are its children, whichever host each one names: a level deleted
    // and made again holds every node its new list names, and only those.
    const kept = [
      ...(deleted.has(level.id) ? [] : held.filter((id) => after[id]?.parentId === level.id)),
      ...(lists.has(level.id) ? (level.children ?? []) : []),
    ].filter((id) => !hidden.has(id) && after[id] && !isDerivedNode(after[id]))
    const nodeIds = [...new Set(kept)]
    if (nodeIds.length)
      return new AgentRefusal(
        'linked_level_own_content',
        `${level.name || level.id} (${level.id}) holds ${nodeIds.length} node${nodeIds.length === 1 ? '' : 's'} of its own, which this would hide by having it show ${level.instanceOf!.prototypeLevelId}. Delete or move them first, or make the linked floor with duplicate_level (mode: "linked"). Nothing was changed.`,
        { levelId: level.id, id: level.id, nodeIds },
      )
  }
  return null
}

/** Throws {@link linkedWriteRefusal} of an operation's changes. */
export function refuseLinkedLevelChanges(nodes: SceneNodes, changes: SceneChanges | undefined) {
  const refusal = changes && linkedWriteRefusal(nodes, writesOf(changes))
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
