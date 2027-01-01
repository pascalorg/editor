import {
  identityFieldBreach,
  type NodeWrite,
  terrainWriteRefusal,
} from '@pascal-app/core/agent-operations'
import { AgentRefusal, refuse } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'

/**
 * Refuses an update that would make a node another one, or one of another kind: whatever its kind
 * keeps beside it (a ramp its ground, a roof its gutters) is planned when it is made.
 */
export function refuseIdentityChange(current: AnyNode, data: object, patchIndex?: number) {
  const breach = identityFieldBreach(current, data as Readonly<Record<string, unknown>>)
  if (breach?.code === 'identity_change')
    refuse(breach.code, breach.message, {
      id: current.id,
      ...(patchIndex === undefined ? {} : { patchIndex }),
    })
}

/**
 * Refuses writes that would leave, on a Terrain v1 site, ground or a ramp that only v2 holds: once
 * all are in, and with `eachWrite` after every one of them.
 */
export function refuseGroundWrites(
  nodes: Readonly<Record<string, AnyNode>>,
  writes: readonly NodeWrite[],
  patchIndexOf?: (write: number) => number,
  options?: { eachWrite: boolean },
) {
  const refusal = terrainWriteRefusal(nodes, writes, undefined, options)
  if (!refusal) return
  const { index, ...details } = refusal.details ?? {}
  throw new AgentRefusal(refusal.code, refusal.message, {
    ...details,
    ...(patchIndexOf && { patchIndex: patchIndexOf(typeof index === 'number' ? index : 0) }),
  })
}
