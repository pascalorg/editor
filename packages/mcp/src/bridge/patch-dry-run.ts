import { type AnyNode, type AnyNodeId, SceneMaterial } from '@pascal-app/core/schema'
import { parseRegisteredNode } from './parse-registered-node'
import type { Patch } from './scene-bridge'
import { refuseIdentityChange } from './write-guards'

/** Validates every operation of a patch in order, writing nothing; throws at the first that fails. */
export function dryRunPatches(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  patches: readonly Patch[],
  descendantsOf: (id: AnyNodeId) => AnyNodeId[],
): { parsedCreateNodes: Map<number, AnyNode>; materialUpserts: Map<string, SceneMaterial> } {
  // Track synthesized state as we dry-run so later ops can reference
  // earlier-created ids and reflect earlier-deleted ids. Existence is read
  // id by id: enumerating the scene would read every node of a detached one.
  const simCreated = new Map<string, AnyNode>()
  const simDeleted = new Set<AnyNodeId>()
  const simAvailable = (id: string) =>
    simCreated.has(id) || (!simDeleted.has(id as AnyNodeId) && nodes[id as AnyNodeId] !== undefined)
  // Parsed create nodes keyed by patch index — so the apply phase can use the
  // Zod-normalised copy (which has a generated id if the caller omitted one)
  // instead of the unparsed input.
  const parsedCreateNodes = new Map<number, AnyNode>()
  const materialUpserts = new Map<string, SceneMaterial>()

  for (let i = 0; i < patches.length; i++) {
    const p = patches[i]
    if (!p) throw new Error(`invalid patch: patches[${i}] is undefined`)
    if (p.op === 'upsert_material') {
      const parsed = SceneMaterial.safeParse(p.material)
      if (!parsed.success)
        throw new Error(
          `invalid patch: patches[${i}] material failed schema: ${parsed.error.message}`,
        )
      materialUpserts.set(parsed.data.id, parsed.data)
    } else if (p.op === 'create') {
      const res = parseRegisteredNode(
        p.parentId ? { ...p.node, parentId: p.parentId } : p.node,
        (id) => simCreated.get(id) ?? nodes[id as AnyNodeId],
      )
      if (!res.success) {
        throw new Error(
          `invalid patch: patches[${i}] create node failed schema: ${res.error.message}`,
        )
      }
      if (p.parentId !== undefined && !simAvailable(p.parentId)) {
        throw new Error(`invalid patch: patches[${i}] create parentId "${p.parentId}" not found`)
      }
      parsedCreateNodes.set(i, res.data)
      simCreated.set(res.data.id, res.data)
    } else if (p.op === 'update') {
      if (!simAvailable(p.id) || simDeleted.has(p.id)) {
        throw new Error(`invalid patch: patches[${i}] update id "${p.id}" not found`)
      }
      if (!p.data || typeof p.data !== 'object') {
        throw new Error(`invalid patch: patches[${i}] update data is not an object`)
      }
      refuseIdentityChange(simCreated.get(p.id) ?? nodes[p.id]!, p.data, i)
    } else if (p.op === 'delete') {
      if (!simAvailable(p.id) || simDeleted.has(p.id)) {
        throw new Error(`invalid patch: patches[${i}] delete id "${p.id}" not found`)
      }
      if (p.cascade === false) {
        // Only inspect the current store state — we don't simulate
        // descendant additions during dry-run, because that would require
        // building a full shadow tree. This matches the semantics of the
        // single-op deleteNode guard.
        const desc = descendantsOf(p.id)
        if (desc.length > 1) {
          throw new Error(
            `invalid patch: patches[${i}] delete "${p.id}" has descendants; pass cascade: true`,
          )
        }
      }
      simCreated.delete(p.id)
      simDeleted.add(p.id)
    } else {
      throw new Error(`invalid patch: patches[${i}] unknown op`)
    }
  }
  return { parsedCreateNodes, materialUpserts }
}
