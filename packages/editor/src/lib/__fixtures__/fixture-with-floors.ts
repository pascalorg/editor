import type { AnyNode,AnyNodeId } from '@pascal-app/core'
import { normalizeScene } from '@pascal-app/core/scene-migrations'

// These are old rendering crops. Upgrade just the recorded nodes, leaving
// unrecorded siblings and ancestors out of the camera tests.
export function fixtureWithFloors(source: Record<string, { type: string; parentId?:string|null }>) {
  const rootNodeIds=Object.keys(source).filter(id=>!source[source[id]!.parentId??''])
  return normalizeScene({nodes:structuredClone(source),rootNodeIds},{storedGraph:'projection'}).scene.nodes as Record<AnyNodeId,AnyNode>
}
