import { type PipeFittingNode, PipeSegmentNode, TUNING } from '@pascal-app/core'
import type { RunPoint, ScenePort } from '@pascal-app/editor/distribution'
import {
  planPipeBranchTap,
  planPipeCrossAtRunBody,
  planPipeElbowAtPort,
} from '../shared/auto-fitting'
import { createPipeRunEndCap } from '../shared/automatic-run-end-cap'
import { isPortKind } from '../shared/linked-port'
import { DWV_PORT_SYSTEMS } from '../shared/port-systems'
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
import { planPipeCollarConnection } from './collar-connection'
import { resolvePipeContinuationSeed } from './continuation'
import { pipeSegmentRenderDefinition } from './definition.render'
import { applyPipeGrade, pipeGrade } from './slope'

type Options = Partial<PipeSegmentNode> &
  Pick<PipeSegmentNode, 'diameter' | 'system' | 'pipeMaterial'> & {
    grade: number | null
    crossingMode?: unknown
  }

export function planPipeLeg(
  input: RunInput<Options, PipeFittingNode>,
): RunPlan<PipeSegmentNode, PipeFittingNode> {
  const { nodes, start, sample, promotion, options, id } = input
  const { diameter, system, pipeMaterial, grade } = options
  const joins = junctions<PipeFittingNode>(
    input,
    'pipe-segment',
    'pipe-fitting',
    TUNING.run.pipeSide,
    options.crossingMode !== 'cross',
    (hit, away, ids) => {
      const owner = nodes[hit.nodeId]
      return isPortKind(owner, 'pipe-segment')
        ? planPipeBranchTap(owner, hit, away, diameter, ids)
        : null
    },
    (hit, away, ids) => {
      const owner = nodes[hit.nodeId]
      return isPortKind(owner, 'pipe-segment')
        ? planPipeCrossAtRunBody(owner, hit, away, diameter, ids)
        : null
    },
  )
  if (!joins) return refusal()
  const at = (port: ScenePort | null, away: RunPoint, toward: RunPoint, role: string) => {
    if (!port) return {}
    const owner = nodes[port.nodeId]
    if (isPortKind(owner, 'pipe-segment')) {
      const bend = planPipeElbowAtPort(
        port,
        away,
        diameter,
        pipeMaterial,
        id('pipe-fitting', `${role}-elbow`),
      )
      return { bend: trimBend(joins.splits, owner, port, bend, 0.05) }
    }
    return {
      collar: planPipeCollarConnection(
        nodes,
        port,
        toward,
        diameter,
        system,
        pipeMaterial,
        id('pipe-fitting', `${role}-reducer`),
      ),
    }
  }
  let a: ReturnType<typeof at>, b: ReturnType<typeof at>
  try {
    a = at(promotion ? null : start.port, joins.dir, sample.point, 'start')
    b = at(sample.port, joins.reverse, start.point, 'end')
  } catch (error) {
    return refusal(error instanceof Error ? error.message : 'Unable to connect collar.')
  }
  const wrongGrade = (from: RunPoint, to: RunPoint) => {
    const actual = pipeGrade(from, to)
    return grade !== null && actual !== null && Math.abs(actual - grade) > 1e-5
  }
  if (wrongGrade(start.point, sample.point))
    return refusal(
      'The connection elevation conflicts with the chosen grade. Adjust the grade or target elevation.',
    )
  const bends = [a.bend, b.bend].filter((bend) => bend != null)
  const spans = joins.spans(
    a.bend?.collarPoint ?? joins.first?.branchCollar ?? a.collar?.point ?? start.point,
    b.bend?.collarPoint ?? joins.last?.branchCollar ?? b.collar?.point ?? sample.point,
    0.05,
  )
  if (!spans.length || bends.some((bend) => !bend.hasClearance)) return refusal()
  if (spans.some(([from, to]) => wrongGrade(from, to)))
    return refusal(
      'The fitting collars cannot maintain the chosen grade. Adjust the connection or grade.',
    )
  const runs = spans.map(([from, to], i) =>
    PipeSegmentNode.parse({
      ...pipeSegmentRenderDefinition.defaults(),
      ...options,
      id: id('pipe-segment', i ? 'outgoing' : 'leg'),
      name: system === 'vent' ? 'Vent' : 'Drain',
      path: [from, to],
      wallAttachment: attachment(input.surface, from, to, diameter / 2),
    }),
  )
  const caps = runCaps(input, runs, 'pipe-fitting', createPipeRunEndCap)
  const ends = [
    ...(a.collar?.fittings ?? []),
    ...(b.collar?.fittings ?? []),
    ...bends.map((bend) => bend.fitting),
  ]
  const ordered = [...ends, ...joins.splits.flatMap((s) => [s.fitting, s.tail]), ...runs, ...caps]
  const changes = bends.flatMap((bend) => bend.trim)
  if (promotion) {
    const { id, name, fittingType, rotation, diameter2 } = promotion
    changes.unshift({ id, data: { name, fittingType, rotation, diameter2 } })
  }
  return finishRun(
    input,
    runs,
    [...ends, ...joins.splits.map((s) => s.fitting), ...caps],
    ordered,
    changes,
    joins.splits,
    'pipe-fitting',
    !!a.collar,
  )
}

type Settings = Readonly<Record<string, unknown>>
function profile(settings: Settings): Options {
  const { diameter, system, pipeMaterial } =
    pipeSegmentRenderDefinition.defaults() as PipeSegmentNode
  const options = { diameter, system, pipeMaterial, ...settings }
  const grade =
    settings.fall === 'sloped' && options.system === 'waste'
      ? (Number(settings.gradePercent ?? 100 / 48) *
          (settings.flowDirection === 'reverse' ? -1 : 1)) /
        100
      : null
  return { ...options, grade }
}
export const drawPipe = runRecipe(
  {
    systems: DWV_PORT_SYSTEMS,
    sizes: [1.25, 1.5, 2, 3, 4, 6].map((n) => n * 0.0254),
    radius: TUNING.run.pipeSide,
    minimum: 0.05,
    clearance: (settings) => profile(settings).diameter / 2,
    freeEnd(start, end, port, nodes, settings) {
      if (
        port &&
        !isPortKind(nodes[port.nodeId], 'pipe-segment') &&
        port.nodeId !== (settings.continuation as { fittingId?: string } | undefined)?.fittingId
      )
        return alongCollar(start, end, port)
      const { grade } = profile(settings)
      return grade === null ? end : applyPipeGrade(start, end, grade)
    },
  },
  (settings, nodes) => {
    const seed = resolvePipeContinuationSeed(settings, nodes)
    if (!seed) return null
    const { diameter, system, pipeMaterial, autoHangers, hangerStyle } = seed.pipe
    return {
      ...seed,
      defaults: {
        diameter,
        system,
        pipeMaterial,
        autoHangers: settings.autoHangers ?? autoHangers,
        hangerStyle: settings.hangerStyle ?? hangerStyle,
      },
    }
  },
  ({ port, body }, nodes) => {
    const id = port?.nodeId ?? body?.nodeId
    const owner = id ? nodes[id] : undefined
    const run = isPortKind(owner, 'pipe-segment') ? owner : null
    const size = run ?? port
    if (!size) return
    const index = body?.segmentIndex ?? 0
    const grade = port
      ? pipeGrade([0, 0, 0], port.direction)
      : run && pipeGrade(run.path[index]!, run.path[index + 1]!)
    return {
      ...(size.system && { system: size.system }),
      diameter: size.diameter,
      ...(owner && 'pipeMaterial' in owner && { pipeMaterial: owner.pipeMaterial }),
      ...(grade !== null && {
        fall: Math.abs(grade) > 1e-6 ? 'sloped' : 'level',
        gradePercent: Math.abs(grade) * 100,
        flowDirection: grade < 0 ? 'reverse' : 'forward',
      }),
    }
  },
  profile,
  planPipeLeg,
)
