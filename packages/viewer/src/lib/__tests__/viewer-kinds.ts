import { elementBaseKind, nodeRegistry } from '@pascal-app/core'
import type { ViewerContribution } from '../viewer-contribution'

/**
 * Registers made-up kinds that say this to the viewer, and none beside them. Returns what puts the
 * registry back. Nothing here is a shipped kind: those are tested where they are, in `nodes`.
 */
export function onlyKinds(
  kinds: Record<string, ViewerContribution>,
  capabilities: Record<string, object> = {},
): () => void {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const [kind, viewer] of Object.entries(kinds)) {
    const base = elementBaseKind(kind)
    nodeRegistry._register({
      kind,
      schemaVersion: base?.version ?? 1,
      ...(base && { elementBase: true }),
      capabilities: capabilities[kind] ?? {},
      extensions: { 'pascal:viewer': viewer },
    } as never)
  }
  return restore
}
