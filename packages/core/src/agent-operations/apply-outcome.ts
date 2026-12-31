import { writesOf } from './apply-changes'
import { linkedWriteRefusal } from './linked-level-guard'
import { madeEntries, type SessionKeep } from './scene-checkpoint'
import { guardTransversalHosts, type TransversalPolicy } from './transversal-host'
import type { AgentOperationOutcome, SceneChanges, SceneNodes } from './types'

/** What a surface lends an operation's outcome: its scene, its writes and its reconciler. */
export type AgentHostRuntime = {
  getNodes: () => SceneNodes
  applyChanges: (changes: SceneChanges) => void
  /** Derive construction from the scene as it now is: rooms, auto ceilings, floor plates. */
  reconcile: () => void
  /**
   * Runs the writes of one call as one step, and takes them all back when it throws. A host that
   * leaves it out frames the call itself, in a step that does the same.
   */
  atomically?: <T>(work: () => T) => T
  /**
   * Keeps what the agent's session should remember: the checkpoint an operation took and the nodes
   * a write created. The host stores it where its sessions live, never in the scene.
   */
  keep?: (keep: SessionKeep) => void
}

/**
 * Applies an operation's outcome through a host and returns the answer: its changes, then for an
 * outcome that reads derived construction, the reconcile, its follow-up changes and a second
 * reconcile. The host frames the call as one undo step.
 *
 * Whatever operation it comes from, a plugin's included, what it writes is held to the placement
 * tools' rules under `policy`, the turn's context: no content on a linked level, and on a building
 * or a site only the transversals it permits. Each stage is checked before it is written, the
 * follow-up with all that came before it, and a refused follow-up takes the first changes back.
 */
export function applyAgentOutcome(
  outcome: AgentOperationOutcome,
  runtime: AgentHostRuntime,
  policy: TransversalPolicy = {},
): Record<string, unknown> {
  const written: SceneChanges[] = []
  const apply = (changes: SceneChanges) => {
    written.push(changes)
    const nodes = runtime.getNodes()
    const writes = written.flatMap(writesOf)
    const refusal = linkedWriteRefusal(nodes, writes)
    if (refusal) throw refusal
    guardTransversalHosts(nodes, writes, policy)
    runtime.applyChanges(changes)
  }
  const atomically = runtime.atomically ?? ((work) => work())
  const result = atomically(() => {
    if (outcome.changes) apply(outcome.changes)
    if (!outcome.afterReconcile) return outcome.result
    runtime.reconcile()
    const settled = outcome.afterReconcile(runtime.getNodes())
    if (settled.changes) {
      apply(settled.changes)
      runtime.reconcile()
    }
    return settled.result
  })
  if (runtime.keep) {
    const made = madeEntries(runtime.getNodes(), written)
    if (
      outcome.keep?.checkpoint ||
      outcome.keep?.designBrief !== undefined ||
      outcome.keep?.viewed !== undefined ||
      made.length
    )
      runtime.keep({ ...outcome.keep, ...(made.length ? { made } : {}) })
  }
  return result
}
