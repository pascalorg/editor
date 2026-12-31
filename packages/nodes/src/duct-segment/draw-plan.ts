import {
  type AnyNode,
  type DuctFittingNode,
  DuctSegmentNode,
  linkPorts,
  nodeRegistry,
  portDistributionRole,
  portsCoincide,
  TUNING,
} from '@pascal-app/core'
import type { RunPoint, ScenePort } from '@pascal-app/editor/distribution'
import { Euler, Vector3 } from 'three'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import {
  type DuctProfile as DraftProfile,
  planCrossAtRunBody,
  planElbowAtPort,
  planElbowRealign,
  planTeeAtRunBody,
} from '../shared/auto-fitting'
import { createDuctRunEndCap } from '../shared/automatic-run-end-cap'
import { ductProfilesMatch, planDuctAdapter } from '../shared/duct-adapter'
import { isPortKind, linkedScenePorts } from '../shared/linked-port'
import { DUCT_PORT_SYSTEMS, runSectionHalfSizeM } from '../shared/port-systems'
import {
  alongCollar,
  attachment,
  finishRun,
  junctions,
  type RunInput,
  type RunPlan,
  refusal,
  runCaps,
  runRecipe,
  trimBend,
} from '../shared/run-leg'
import { resolveDuctContinuationSeed } from './continuation'
import { ductSegmentRenderDefinition } from './definition.render'
import { rectSectionAxes, rollToContinueAcrossElbow } from './profile'

const DUCT_WALL_STANDOFF_M = 0.01

export function fixedDuctCollar(owner: AnyNode | undefined) {
  if (!owner) return false
  const role = portDistributionRole(owner) ?? nodeRegistry.forNode(owner)?.distributionRole
  return role !== 'run' && role !== 'fitting'
}

/**
 * Cross-section roll for a new rect run leaving `port` along `newDir`,
 * so its profile stays continuous with whatever it joined: a turn
 * re-derives the roll through the (future) elbow, a straight
 * continuation inherits the source's roll as-is. Sources: a rect run's
 * open end, or a rect fitting's open collar (continuity then comes from
 * the leg on the far side of the junction and the rect run mated
 * there). Null when the port doesn't carry a rect orientation. Shared
 * by the ghost preview and the commit so what you see is what lands.
 */
function continuityRollFrom(
  port: ScenePort | null,
  newDir: Vector3,
  nodes: Readonly<Record<string, AnyNode>>,
): number | null {
  if (!port) return null
  const owner = nodes[port.nodeId]
  if (isPortKind(owner, 'duct-fitting') && ['reducer', 'transition'].includes(owner.fittingType)) {
    const width = new Vector3(0, 0, 1).applyEuler(new Euler(...owner.rotation))
    const basis = rectSectionAxes(newDir)
    return Math.atan2(width.dot(basis.height), width.dot(basis.width))
  }
  let srcDir: Vector3 | null = null
  let srcRoll = 0
  if (fixedDuctCollar(owner) && port.shape && port.shape !== 'round') {
    // The collar mesh is built at the canonical `rectSectionAxes(dir, 0)`
    // basis, so it reads as a source run pointing out along the port with
    // roll 0 — the new leg rolls to continue that across its turn.
    srcDir = new Vector3(...port.direction)
    srcRoll = 0
  } else if (isPortKind(owner, 'duct-segment') && owner.shape !== 'round') {
    srcDir = new Vector3(...port.direction)
    srcRoll = owner.roll
  } else if (
    isPortKind(owner, 'duct-fitting') &&
    owner.shape !== 'round' &&
    owner.fittingType !== 'reducer' &&
    owner.fittingType !== 'transition'
  ) {
    const source = getDuctFittingPorts(owner).find(
      (p) => p.id !== port.id && p.id !== 'branch' && p.id !== 'branch2',
    )
    if (source) {
      srcDir = new Vector3(...source.direction)
      for (const mate of linkedScenePorts(owner, source.id, nodes)) {
        const n = nodes[mate.nodeId]
        if (!isPortKind(n, 'duct-segment') || n.shape === 'round') continue
        srcRoll = n.roll
        break
      }
    }
  }
  if (!srcDir) return null
  const cross = new Vector3().crossVectors(srcDir, newDir)
  if (cross.lengthSq() < 1e-8) {
    if (isPortKind(owner, 'duct-segment')) {
      const i = port.id === 'start' ? 0 : owner.path.length - 2
      const direction = new Vector3(...owner.path[i + 1]!).sub(new Vector3(...owner.path[i]!))
      const width = rectSectionAxes(direction, owner.roll).width
      const basis = rectSectionAxes(newDir)
      return Math.atan2(width.dot(basis.height), width.dot(basis.width))
    }
    return srcRoll
  }
  return rollToContinueAcrossElbow(srcDir, srcRoll, srcDir, newDir)
}

export function ductSurfaceClearanceM(profile: DraftProfile, wall = false): number {
  return (
    runSectionHalfSizeM(
      profile.shape === 'round'
        ? profile.diameter
        : wall
          ? Math.max(profile.width, profile.height)
          : profile.height,
    ) + (wall && profile.shape !== 'round' ? DUCT_WALL_STANDOFF_M : 0)
  )
}

/**
 * Profile to inherit when the segment start snaps onto `port` — joining
 * means continuing that thing: a rect trunk end keeps its W×H, a round
 * run / fitting collar keeps its diameter. Equipment and terminal
 * collars are round at the port's advertised size.
 */
export function inheritProfile(
  port: ScenePort,
  nodes: Readonly<Record<string, AnyNode>>,
): DraftProfile | null {
  const owner = nodes[port.nodeId]
  if (!owner) return null
  if (isPortKind(owner, 'duct-segment') || isPortKind(owner, 'duct-fitting')) {
    return {
      shape: port.shape ?? owner.shape,
      diameter: Math.min(
        48 * 0.0254,
        Math.max(2 * 0.0254, isPortKind(owner, 'duct-segment') ? owner.diameter : port.diameter),
      ),
      width: port.width ?? owner.width,
      height: port.height ?? owner.height,
    }
  }
  if (fixedDuctCollar(owner)) {
    const defaults = ductSegmentRenderDefinition.defaults() as DraftProfile
    // Adopt the collar's cross-section so the run leaves a rect / oval
    // plenum as rect / oval (rolled to match in `continuityRollFrom`),
    // falling back to round at the advertised diameter.
    if (port.shape && port.shape !== 'round') {
      return {
        shape: port.shape,
        diameter: Math.min(48 * 0.0254, Math.max(2 * 0.0254, port.diameter)),
        width: port.width ?? defaults.width,
        height: port.height ?? defaults.height,
      }
    }
    return {
      shape: 'round',
      diameter: Math.min(48 * 0.0254, Math.max(2 * 0.0254, port.diameter)),
      width: defaults.width,
      height: defaults.height,
    }
  }
  return null
}

type Options = Partial<DuctSegmentNode> & DraftProfile & { crossingMode?: unknown }

export function planDuctLeg(
  input: RunInput<Options, DuctFittingNode>,
): RunPlan<DuctSegmentNode, DuctFittingNode> {
  const { nodes, start, sample, options: profile, promotion, id } = input
  const startPort = promotion ? null : start.port
  const endPort = sample.port
  const system = profile.system ?? startPort?.system ?? endPort?.system ?? 'supply'
  const joins = junctions<DuctFittingNode>(
    input,
    'duct-segment',
    'duct-fitting',
    TUNING.run.ductSide,
    profile.crossingMode !== 'cross',
    (hit, away, ids) => {
      const owner = nodes[hit.nodeId]
      return isPortKind(owner, 'duct-segment')
        ? planTeeAtRunBody(owner, hit, away, profile, ids)
        : null
    },
    (hit, away, ids) => {
      const owner = nodes[hit.nodeId]
      return isPortKind(owner, 'duct-segment')
        ? planCrossAtRunBody(owner, hit, away, profile, ids)
        : null
    },
  )
  if (!joins) return refusal()
  const at = (port: ScenePort | null, away: RunPoint, role: string) => {
    if (!port) return {}
    const owner = nodes[port.nodeId]
    const live = owner && linkPorts(owner)?.find((p) => p.id === port.id)
    if (!live || !portsCoincide(live, port, 1e-6))
      return { error: 'The connection moved or disappeared. Select the collar again.' }
    const source = inheritProfile(port, nodes)
    const axis = new Vector3(...away)
    const straight = axis.dot(new Vector3(...port.direction).normalize()) >= 0.9999
    const fixed = fixedDuctCollar(owner)
    if (fixed) {
      if (port.system !== system)
        return { error: 'Use the same supply or return system as the collar.' }
      if (linkedScenePorts(owner, port.id, nodes).length)
        return { error: 'This collar is already connected.' }
      if (!straight)
        return {
          error:
            'Draw the first section straight out of the collar, then add a bend from the new duct endpoint.',
        }
    }
    const bend = isPortKind(owner, 'duct-segment')
      ? trimBend(
          joins.splits,
          owner,
          port,
          planElbowAtPort(port, away, source ?? profile, id('duct-fitting', `${role}-elbow`)),
          0.08,
        )
      : null
    const realign = isPortKind(owner, 'duct-fitting')
      ? planElbowRealign(owner, port.id, away)
      : null
    if (!source || ductProfilesMatch(source, profile)) return { fixed, bend, realign }
    if (!bend && !straight)
      return { error: 'Align the connection or draw a 15–90° bend to fit the profile change.' }
    const width = rectSectionAxes(axis, continuityRollFrom(port, axis, nodes) ?? 0).width
    if (isPortKind(owner, 'duct-fitting'))
      width.set(0, 0, 1).applyEuler(new Euler(...owner.rotation))
    const adapter = planDuctAdapter(
      { ...port, position: bend?.collarPoint ?? port.position, direction: away },
      source,
      profile,
      width,
      id('duct-fitting', `${role}-adapter`),
    )
    return { fixed, bend, realign, adapter }
  }
  const a = at(startPort, joins.dir, 'start')
  const b = at(endPort, joins.reverse, 'end')
  if (a.error || b.error) return refusal(a.error ?? b.error)
  const bends = [a.bend, b.bend].filter((bend) => bend != null)
  const spans = joins.spans(
    a.adapter?.collarPoint ??
      a.bend?.collarPoint ??
      joins.first?.branchCollar ??
      a.realign?.collarPoint ??
      start.point,
    b.adapter?.collarPoint ??
      b.bend?.collarPoint ??
      joins.last?.branchCollar ??
      b.realign?.collarPoint ??
      sample.point,
    0.08,
  )
  if (!spans.length || bends.some((bend) => !bend.hasClearance)) return refusal()
  const dir = new Vector3(...joins.dir)
  const roll =
    profile.shape === 'round'
      ? 0
      : (continuityRollFrom(startPort, dir, nodes) ?? continuityRollFrom(endPort, dir, nodes) ?? 0)
  const runs = spans.map(([from, to], i) =>
    DuctSegmentNode.parse({
      ...ductSegmentRenderDefinition.defaults(),
      ...profile,
      system,
      roll,
      id: id('duct-segment', i ? 'outgoing' : 'leg'),
      name: profile.shape === 'rect' ? 'Trunk' : 'Duct run',
      path: [from, to],
      wallAttachment: attachment(input.surface, from, to, ductSurfaceClearanceM(profile, true)),
    }),
  )
  const caps = runCaps(input, runs, 'duct-fitting', createDuctRunEndCap)
  const fittings = [
    ...bends.map((bend) => bend.fitting),
    ...[a.adapter, b.adapter].flatMap((adapter) => (adapter ? [adapter.fitting] : [])),
    ...joins.splits.map((s) => s.fitting),
    ...caps,
  ]
  const changes = [
    ...bends.flatMap((bend) => bend.trim),
    ...[a.realign, b.realign].flatMap((plan) => (plan ? [plan.update] : [])),
  ]
  if (promotion) {
    const { id, name, fittingType, rotation, branchAngle, shape2, width2, height2, diameter2 } =
      promotion
    changes.unshift({
      id,
      data: { name, fittingType, rotation, branchAngle, shape2, width2, height2, diameter2 },
    })
  }
  return finishRun(
    input,
    runs,
    fittings,
    [...fittings, ...joins.splits.map((s) => s.tail), ...runs],
    changes,
    joins.splits,
    'duct-fitting',
    !!a.fixed,
  )
}

function profile(settings: Readonly<Record<string, unknown>>): Options {
  const { shape, diameter, width, height } = ductSegmentRenderDefinition.defaults() as DraftProfile
  return { shape, diameter, width, height, ...settings }
}
export const drawDuct = runRecipe(
  {
    systems: DUCT_PORT_SYSTEMS,
    sizes: [4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20].map((n) => n * 0.0254),
    radius: TUNING.run.ductSide,
    minimum: 0.08,
    clearance: (settings, wall) => ductSurfaceClearanceM(profile(settings), wall),
    freeEnd: (start, end, port, nodes) =>
      port && fixedDuctCollar(nodes[port.nodeId]) ? alongCollar(start, end, port) : end,
  },
  (settings, nodes) => {
    const seed = resolveDuctContinuationSeed(settings, nodes)
    if (!seed) return null
    const { shape, width, height, diameter, autoHangers, hangerStyle } = seed.duct
    return {
      ...seed,
      defaults: {
        shape,
        width,
        height,
        diameter,
        autoHangers: settings.autoHangers ?? autoHangers,
        hangerStyle: settings.hangerStyle ?? hangerStyle,
      },
    }
  },
  ({ port }, nodes) => (port ? (inheritProfile(port, nodes) ?? undefined) : undefined),
  profile,
  planDuctLeg,
)
