import { type AnyNode, type LevelNode, sceneRoles } from '@pascal-app/core'

// The inspection importer can place a roof on its own level. It is not
// another occupied storey. An open IFC floor plate exposes its services in situ.
export function assemblyLayout(nodes: readonly AnyNode[]) {
  const floors = nodes.filter(
    (n): n is LevelNode =>
      n.type === 'level' && n.visible !== false && !/^roof$/i.test(n.name ?? ''),
  )
  const singleLevel = floors.length === 1
  const fittedStorey =
    singleLevel &&
    !nodes.some(sceneRoles.roof.node) &&
    nodes.some(
      (n) =>
        n.visible !== false &&
        (n.metadata?.bim as { kind?: string } | undefined)?.kind === 'IfcSlab',
    )
  return { floors, singleLevel, fittedStorey }
}

// Relative separation in world metres. Keep nested members of a run together.
export function serviceLift(layer: string) {
  switch (layer) {
    case 'Plumbing':
    case 'Pipework':
      return 3
    case 'Electrical':
      return 6
    case 'Fire protection':
      return 9
    case 'HVAC':
      return 12
    default:
      return 0
  }
}

export function reducedMotion() {
  return (
    typeof window !== 'undefined' &&
    !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  )
}

// A demand frame after a long idle can include the entire idle interval.
// Keep a linear playhead so changing direction retraces the same eased path.
export function stepExplosion(
  progress: number,
  expanded: boolean,
  delta: number,
  reduced: boolean,
) {
  if (reduced) return expanded ? 1 : 0
  const step = Math.min(0.08, Math.max(0, delta)) / 0.9
  return expanded ? Math.min(1, progress + step) : Math.max(0, progress - step)
}

export function easedLift(t: number) {
  return t * t * (3 - 2 * t)
}
