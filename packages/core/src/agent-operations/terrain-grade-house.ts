import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { gradeAroundHouseTool } from '../agent-tools/terrain'
import { quantize } from '../lib/terrain-field'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode } from '../schema'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import { groundOf, MAX_PAD_EDGE_TESTS, parseInput, samplingOf } from './terrain'
import { validateTerrainBreakPlacement } from './terrain-break'
import {
  editingField,
  propertyOf,
  requireEdgeTests,
  requireInsideProperty,
  terrainWriteOutcome,
} from './terrain-editing'
import { type GradePad, type GradeRetain, gradeGround } from './terrain-grade'
import { bankRunM, convexHull } from './terrain-grade-geometry'
import type { GradeLowLine } from './terrain-grade-low-line'
import {
  GRADE_DEFAULTS,
  GRADE_WALL_SOURCE,
  type GradeInput,
  gradeWallBreak,
  gradeWallKey,
  lineLengthM,
  type ResolvedPad,
  requirePadsSideBySide,
  resolveGradeEdge,
  resolveGradePad,
} from './terrain-grade-pads'
import type { AgentOperation, SceneNodes } from './types'
import { type SlabSurface, slabSurfaces } from './unguarded-drop-observations'

export const gradeInput = z.strictObject(gradeAroundHouseTool.input)

/**
 * Grade the ground around a house: a pad at the house's height, a batter to the ground that was there or to
 * a lawn, both as functions of the distance to the outline (terrain-grade.ts); one pad per level, a straight
 * band across the lot instead of the ring, and a wall as a real terrain-break. The footprint is read the way
 * describe_terrain_under_house reads it; the write is the tile write every terrain tool shares.
 */
export const gradeAroundHouse: AgentOperation<GradeInput> = (nodes, raw) =>
  gradeHouse(nodes, parseInput(gradeInput, raw))

/** What a caller that seats a house adds to the grading the tool's own input describes. */
export type GradeExtras = {
  /** The pad falls away from the walls by this many metres per metre (terrain-grade `padFallPerM`). */
  padFallPerM?: number
  /** The pad and its batter only cut (terrain-grade `cutOnly`). */
  cutOnly?: boolean
  /** Further pads graded with the house's, each on its own outline (an apron before a wall). */
  morePads?: GradePad[]
  /** A low line round the pad's high side (terrain-grade `lowLine`). */
  lowLine?: GradeLowLine
  /** The high side is held by a face, not battered back (terrain-grade `retain`): the face is a terrain break on the outline's hull. */
  retain?: GradeRetain
  /** Faces an earlier seating of this outline left are taken away, whether or not this one makes a face. */
  replaceWalls?: boolean
}

/** grade_around_house's grading, for the tool and for an operation that seats a house first. */
export function gradeHouse(nodes: SceneNodes, input: GradeInput, extras: GradeExtras = {}) {
  const { site } = groundOf(nodes)
  const property = propertyOf(site)
  const scope = input.scope ?? 'lot'
  if (input.pads !== undefined) {
    if (
      input.levelId !== undefined ||
      input.footprint !== undefined ||
      input.padHeightM !== undefined
    )
      refuse(
        'invalid_input',
        'pads gives each pad its own level, footprint and height; leave the top-level levelId, footprint and padHeightM out.',
      )
    if (input.pads.some((pad) => pad.levelId === undefined && pad.footprint === undefined))
      refuse('invalid_input', 'Each pad needs a levelId or a footprint.')
    const levels = input.pads.flatMap((pad) => (pad.levelId === undefined ? [] : [pad.levelId]))
    if (new Set(levels).size !== levels.length)
      refuse('invalid_input', 'Two pads name the same level.')
  }
  if (input.exactWall && !input.wallM) refuse('invalid_input', 'An exact wall needs wallM above 0.')
  const wanted = input.pads ?? [
    { levelId: input.levelId, footprint: input.footprint, padHeightM: input.padHeightM },
  ]
  if (wanted.length > 1 && (input.edge !== undefined || input.exactWall))
    refuse('invalid_input', 'edge and exactWall take one pad; pads has several.')
  const defaults = {
    padBelowSlabM: input.padBelowSlabM ?? GRADE_DEFAULTS.padBelowSlabM,
    marginM: input.marginM ?? GRADE_DEFAULTS.marginM,
  }
  let surfaces: SlabSurface[] | undefined
  const surfacesOf = () => {
    surfaces ??= slabSurfaces(nodes as Record<string, AnyNode>)
    return surfaces
  }
  const pads = wanted.map((want) => resolveGradePad(nodes, surfacesOf, want, defaults))
  requirePadsSideBySide(pads)
  if (scope !== 'context')
    for (const pad of pads)
      requireInsideProperty({ kind: 'polygon', polygon: pad.outline }, property)
  const run = input.run ?? GRADE_DEFAULTS.run
  const reachM = input.reachM ?? GRADE_DEFAULTS.reachM
  const band = input.edge
    ? resolveGradeEdge(site, property, (pads[0] as ResolvedPad).outline, input.edge)
    : undefined
  const lawn = input.upperLevelM !== undefined
  const lotWide = band !== undefined || (lawn && scope !== 'context')
  const maxMarginM = Math.max(
    ...pads.map((pad) => pad.marginM),
    ...(extras.morePads ?? []).map((pad) => pad.marginM),
  )
  const outlinePoints = [
    ...pads.flatMap((pad) => pad.outline),
    ...(extras.morePads ?? []).flatMap((pad) => pad.outline),
  ]
  const lotBounds = polygonBounds(property)
  const reachPad = scope === 'context' ? reachM + maxMarginM : 0
  const bounds = lotWide
    ? {
        minX: lotBounds.minX - reachPad,
        minZ: lotBounds.minZ - reachPad,
        maxX: lotBounds.maxX + reachPad,
        maxZ: lotBounds.maxZ + reachPad,
      }
    : polygonBounds(outlinePoints)
  const field = editingField(
    site,
    nodes,
    {
      kind: 'polygon',
      polygon: [
        [bounds.minX, bounds.minZ],
        [bounds.maxX, bounds.minZ],
        [bounds.maxX, bounds.maxZ],
        [bounds.minX, bounds.maxZ],
      ],
    },
    lotWide ? 0.5 : maxMarginM + reachM + 0.5,
  )
  requireEdgeTests(outlinePoints.length, field.heights.length, MAX_PAD_EDGE_TESTS)
  const metresOf = (heightM: number) => quantize(field, heightM) * field.step
  let gradePads: GradePad[] = [
    ...pads.map((pad) => ({
      outline: pad.outline,
      heightM: metresOf(pad.heightM),
      marginM: pad.marginM,
      ...(extras.cutOnly ? { cutOnly: true } : {}),
    })),
    ...(extras.morePads ?? []).map((pad) => ({ ...pad, heightM: metresOf(pad.heightM) })),
  ]
  const upperLevelM = lawn ? metresOf(input.upperLevelM as number) : undefined
  let wall: TerrainBreakNode | undefined
  let replaced: string[] = []
  if (input.exactWall || extras.retain || extras.replaceWalls) {
    const key = gradeWallKey(pads[0] as ResolvedPad)
    replaced = queryNodes(nodes, { type: 'terrain-break', parentId: site.id })
      .filter(
        (node) =>
          node.type === 'terrain-break' &&
          node.parentId === site.id &&
          node.metadata?.source === `${GRADE_WALL_SOURCE}:${key}`,
      )
      .map((node) => node.id)
  }
  if (extras.retain) {
    // The face stands on the hull of the outline, `atM` beyond it: a break is a convex ring.
    const [pad, ...more] = gradePads as [GradePad, ...GradePad[]]
    const hull = convexHull(pad.outline)
    gradePads = [{ ...pad, outline: hull }, ...more]
    wall = gradeWallBreak(
      site,
      property,
      { ...pad, outline: hull, marginM: extras.retain.atM },
      gradeWallKey(pads[0] as ResolvedPad),
      undefined,
    )
    validateTerrainBreakPlacement(
      // biome-ignore lint/plugin: This pass needs the original scene record keys, including malformed records.
      Object.fromEntries(Object.entries(nodes).filter(([id]) => !replaced.includes(id))),
      site,
      wall,
      scope,
    )
  } else if (input.exactWall) {
    const pad = gradePads[0] as GradePad
    const key = gradeWallKey(pads[0] as ResolvedPad)
    if (!band) gradePads = [{ ...pad, outline: convexHull(pad.outline) }]
    const region: Vec2[] = [
      [bounds.minX, bounds.minZ],
      [bounds.maxX, bounds.minZ],
      [bounds.maxX, bounds.maxZ],
      [bounds.minX, bounds.maxZ],
    ]
    wall = gradeWallBreak(
      site,
      scope === 'context' ? region : property,
      gradePads[0] as GradePad,
      key,
      band,
    )
    validateTerrainBreakPlacement(
      // biome-ignore lint/plugin: This pass needs the original scene record keys, including malformed records.
      Object.fromEntries(Object.entries(nodes).filter(([id]) => !replaced.includes(id))),
      site,
      wall,
      scope,
    )
  }
  const outcome = gradeGround(
    field,
    {
      pads: gradePads,
      band,
      run,
      reachM,
      riserM: input.terraceRiserM,
      wallM: input.wallM,
      upperLevelM,
      lawnToEdge: lawn && scope !== 'context',
      exactWall: wall !== undefined,
      region: lotWide ? bounds : undefined,
      padFallPerM: extras.padFallPerM,
      retain: extras.retain,
      lowLine: extras.lowLine,
    },
    scope === 'context' ? () => true : (point) => pointInPolygon(point, property),
  )
  const cellM2 = field.spacing * field.spacing
  const treadM = input.terraceRiserM ? run * input.terraceRiserM : undefined
  const bankRun = lawn
    ? Math.max(
        ...gradePads.map((pad) =>
          bankRunM(
            Math.abs((upperLevelM as number) - pad.heightM) - (input.wallM ?? 0),
            run,
            input.terraceRiserM,
          ),
        ),
      )
    : 0
  const padFacts = pads.map((pad, index) => ({
    ...(pad.levelId !== undefined
      ? { levelId: pad.levelId, slabId: pad.slabId, slabTopM: pad.slabTopM }
      : {}),
    footprint: pad.outline,
    padHeightM: (gradePads[index] as GradePad).heightM,
    marginM: pad.marginM,
    padAreaM2: outcome.padAreasM2[index] ?? 0,
  }))
  const single = input.pads === undefined ? padFacts[0] : undefined
  return terrainWriteOutcome(
    site,
    nodes,
    field,
    outcome.heights,
    {
      ...(single ?? { pads: padFacts }),
      run,
      reachM,
      batterSlopeDeg: (Math.atan(1 / run) * 180) / Math.PI,
      padAreaM2: outcome.padAreaM2,
      cutVolumeM3: outcome.cutVolumeM3,
      fillVolumeM3: outcome.fillVolumeM3,
      netM3: outcome.cutVolumeM3 - outcome.fillVolumeM3,
      changedSamples: outcome.changedSamples,
      steepestSampledSlopeDeg: outcome.steepestSlopeDeg,
      daylight: {
        reached: lawn
          ? bankRun <= reachM || scope !== 'context'
          : outcome.farthestChangeM <= reachM - field.spacing,
        farthestChangeM: outcome.farthestChangeM,
        outsideLotM2: outcome.outsideLotSamples * cellM2,
        ...(extras.morePads || extras.cutOnly || extras.padFallPerM !== undefined
          ? { outsideLotMaxM: outcome.outsideLotMaxM }
          : {}),
      },
      ...(upperLevelM !== undefined
        ? { lawn: { levelM: upperLevelM, bankRunM: bankRun, areaM2: outcome.lawnAreaM2 } }
        : {}),
      ...(band
        ? {
            edge: {
              ...(band.role ? { role: band.role } : {}),
              normal: band.normal,
              frontM: band.frontM,
              edgeM: band.edgeM,
              padStripM: {
                fromM: band.frontM - (gradePads[0] as GradePad).marginM,
                toM: band.edgeM + (gradePads[0] as GradePad).marginM,
              },
            },
          }
        : {}),
      ...(input.terraceRiserM && treadM !== undefined
        ? { terraces: { riserM: input.terraceRiserM, treadM, resolutionM: field.spacing } }
        : {}),
      ...(input.wallM
        ? {
            wall: wall
              ? {
                  heightM: input.wallM,
                  exact: true,
                  kind: 'retaining',
                  breakId: wall.id,
                  lengthM: lineLengthM(wall.line),
                }
              : {
                  heightM: input.wallM,
                  exact: false,
                  resolutionM: field.spacing,
                  note: 'A vertical step at the pad edge on the side the ground leaves the pad, written on the 0.5 m lattice: a steep earth face of one cell, not a wall object. exactWall true writes a terrain-break.',
                },
          }
        : {}),
      ...(outcome.lowLine ? { lowLine: outcome.lowLine } : {}),
      ...(extras.retain && wall
        ? { face: { breakId: wall.id, lengthM: lineLengthM(wall.line), outline: wall.line } }
        : {}),
      sampling: samplingOf(field, 'quantized_sample_integral', outcome.changedSamples),
    },
    wall || replaced.length
      ? { ...(wall ? { create: [{ node: wall, parentId: site.id }] } : {}), delete: replaced }
      : undefined,
  )
}
