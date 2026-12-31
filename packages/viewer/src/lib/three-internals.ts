import { REVISION } from 'three'

/**
 * Three.js revisions whose private WebGPU/WebGL internals have been audited
 * against our rendering fast paths (`three-internals-contract.test.ts`).
 */
export const SUPPORTED_THREE_REVISIONS: ReadonlySet<string> = new Set(['187', '188'])

const warned = new Set<string>()

/**
 * Gates internal Three.js fast paths to audited revisions without failing silently:
 * logs a one-time warning per feature if an unverified Three.js revision is loaded.
 */
export function isSupportedThreeRevision(feature: string, revision: string = REVISION): boolean {
  if (SUPPORTED_THREE_REVISIONS.has(revision)) return true
  if (!warned.has(feature)) {
    warned.add(feature)
    console.warn(
      `[pascal] Three.js r${revision} is outside SUPPORTED_THREE_REVISIONS (${[...SUPPORTED_THREE_REVISIONS].join(', ')}): "${feature}" fast path disabled until re-verified.`,
    )
  }
  return false
}

export function resetThreeRevisionWarningsForTests(): void {
  warned.clear()
}
