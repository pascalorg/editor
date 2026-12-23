import {
  type GeometryContext,
  type GroundRead,
  type HedgeNode,
  resolveSiteGround,
} from '@pascal-app/core'
import { siteContextNodes } from '../shared/site-context'

/**
 * Whether a hedge would come out the same, without building it. A hedge is made from its own fields
 * and what the ground answers where it asks, and nothing else, so a build records each question
 * it put to the ground and the answer. A later edit to the Site (a wall moved, a chair placed, a
 * slab drawn well away) dirties every hedge on it; asking the same questions again, a few hundred
 * height reads, says whether any hedge stands differently. One that does not keeps its meshes.
 */
type Probe = {
  inputs: string
  /** x, z of each read, in order. */
  at: number[]
  /** What each read answered: a height, or for a region read its name. */
  answers: (number | string)[]
  /** Which reads were region reads; the rest are heights. */
  regions: boolean[]
  hasRegions: boolean
  key: string | undefined
}

const probes = new Map<string, Probe>()
const pending = new Map<string, { inputs: string; key: string }>()
let fresh = 0

/** The hedge's own fields that shape it: everything but its name and notes. */
function inputsOf(node: HedgeNode): string {
  const {
    name: _name,
    metadata: _metadata,
    ...rest
  } = node as HedgeNode & {
    name?: unknown
    metadata?: unknown
  }
  return JSON.stringify(rest)
}

/** The ground a hedge's build stands on, from the context the geometry system hands it. */
export function hedgeGround(node: HedgeNode, ctx?: Partial<GeometryContext>): GroundRead {
  return resolveSiteGround(node.parentId, siteContextNodes(node, ctx))
}

/** A ground that notes each read a build makes of it, for `recordHedgeBuild`. */
export function recordingGround(ground: GroundRead) {
  const probe: Omit<Probe, 'inputs' | 'key'> = {
    at: [],
    answers: [],
    regions: [],
    hasRegions: !!ground.regionAt,
  }
  const read: GroundRead = {
    heightAt: (x, z) => {
      const height = ground.heightAt(x, z)
      probe.at.push(x, z)
      probe.answers.push(height)
      probe.regions.push(false)
      return height
    },
  }
  const regionAt = ground.regionAt
  if (regionAt)
    read.regionAt = (x, z) => {
      const region = regionAt(x, z)
      probe.at.push(x, z)
      probe.answers.push(region)
      probe.regions.push(true)
      return region
    }
  return { read, probe }
}

/** Keeps what a hedge's build read, under the key the geometry system asked for it with. */
export function recordHedgeBuild(
  node: HedgeNode,
  probe: ReturnType<typeof recordingGround>['probe'],
) {
  const inputs = inputsOf(node)
  const asked = pending.get(node.id)
  pending.delete(node.id)
  probes.set(node.id, { ...probe, inputs, key: asked?.inputs === inputs ? asked.key : undefined })
}

function sameAnswers(probe: Probe, ground: GroundRead): boolean {
  if (!!ground.regionAt !== probe.hasRegions) return false
  for (let k = 0; k < probe.answers.length; k++) {
    const [x, z] = [probe.at[k * 2] as number, probe.at[k * 2 + 1] as number]
    const answer = probe.regions[k] ? ground.regionAt?.(x, z) : ground.heightAt(x, z)
    if (!Object.is(answer, probe.answers[k])) return false
  }
  return true
}

/**
 * `def.geometryKey` for a hedge: the key it was last built under while its fields and the ground's
 * answers are unchanged, so the geometry system keeps its meshes; a new key otherwise.
 */
export function hedgeGeometryKey(node: HedgeNode, ctx?: Partial<GeometryContext>): string {
  const inputs = inputsOf(node)
  const probe = probes.get(node.id)
  // Kept for the build that may still follow (the system's appearance changed, say), so the key
  // carries over to its record.
  if (probe?.key && probe.inputs === inputs && sameAnswers(probe, hedgeGround(node, ctx))) {
    pending.set(node.id, { inputs, key: probe.key })
    return probe.key
  }
  const key = `${node.id}#${++fresh}`
  pending.set(node.id, { inputs, key })
  return key
}

/** Forgets a hedge's reads (tests). */
export function clearHedgeProbes() {
  probes.clear()
  pending.clear()
}
