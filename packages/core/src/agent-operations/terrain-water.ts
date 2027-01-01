import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { setSiteWaterTool } from '../agent-tools/terrain-lot-water'
import type { SiteWaterBody } from '../schema'
import { polygonArea, polygonBounds } from '../services/plan-geometry'
import { footprintOf, gridFor, groundOf, interiorSamples, parseInput } from './terrain'
import { propertyOf } from './terrain-editing'
import type { AgentOperation } from './types'

const siteWaterInput = z.strictObject(setSiteWaterTool.input)

export const setSiteWater: AgentOperation<z.infer<typeof siteWaterInput>> = (nodes, raw) => {
  const input = parseInput(siteWaterInput, raw)
  const { site, field: persisted } = groundOf(nodes)
  const lot = propertyOf(site)
  const lotAreaM2 = Math.round(polygonArea(lot) * 100) / 100
  const hasEnvPatch =
    input.surround !== undefined || input.biome !== undefined || input.reliefM !== undefined
  if (input.levelM === undefined && !hasEnvPatch) {
    refuse(
      'invalid_input',
      'Provide levelM (a number, or null to clear water) and/or surround, biome, or reliefM.',
    )
  }

  const nextEnvironment = hasEnvPatch
    ? {
        ...(site.environment ?? {}),
        ...(input.surround !== undefined ? { surround: input.surround } : {}),
        ...(input.biome !== undefined ? { biome: input.biome } : {}),
        ...(input.reliefM !== undefined ? { reliefM: input.reliefM } : {}),
      }
    : site.environment
  const envSummary = nextEnvironment
    ? {
        ...(nextEnvironment.surround !== undefined ? { surround: nextEnvironment.surround } : {}),
        ...(nextEnvironment.biome !== undefined ? { biome: nextEnvironment.biome } : {}),
        ...(nextEnvironment.reliefM !== undefined ? { reliefM: nextEnvironment.reliefM } : {}),
        ...(nextEnvironment.surroundDem ? { hasRealDem: true } : {}),
      }
    : undefined

  if (input.waterId !== undefined) {
    const existingWaters = site.waters ?? []
    if (input.levelM === null) {
      const nextWaters = existingWaters.filter((entry) => entry.id !== input.waterId)
      const patch: Record<string, unknown> = {
        waters: nextWaters.length ? nextWaters : undefined,
      }
      if (hasEnvPatch) patch.environment = nextEnvironment
      return {
        result: {
          siteId: site.id,
          water: site.water ?? null,
          waters: nextWaters,
          ...(envSummary ? { environment: envSummary } : {}),
          floodedAreaM2: 0,
          dryAreaM2: lotAreaM2,
          maxDepthM: 0,
        },
        changes: { update: [{ id: site.id, data: patch }] },
      }
    }
    if (input.levelM === undefined) {
      refuse(
        'invalid_input',
        'Secondary water bodies with waterId require levelM (a finite number, or null to remove).',
      )
    }
    const resolvedExtent =
      input.extent ??
      (input.polygon && input.polygon.length >= 3 ? ('polygon' as const) : ('lot' as const))
    if (resolvedExtent !== 'polygon' && resolvedExtent !== 'lot') {
      refuse(
        'invalid_input',
        'Secondary water bodies (with waterId) must use bounded extent "polygon" (with polygon points) or "lot". Omit waterId for horizon ocean/coast/lake/river water.',
      )
    }
    if (resolvedExtent === 'polygon' && !(input.polygon && input.polygon.length >= 3)) {
      refuse('invalid_input', 'extent "polygon" requires a polygon with at least 3 [x, z] points.')
    }
    const targetPoly =
      resolvedExtent === 'polygon' && input.polygon ? footprintOf(input.polygon) : lot
    const polyAreaM2 = Math.round(polygonArea(targetPoly) * 100) / 100
    let floodedAreaM2 = 0
    let dryAreaM2 = 0
    let maxDepthM = 0
    if (!persisted) {
      if (input.levelM > 0) {
        floodedAreaM2 = polyAreaM2
        maxDepthM = Math.round(input.levelM * 100) / 100
      } else {
        dryAreaM2 = polyAreaM2
      }
    } else {
      const bounds = polygonBounds(targetPoly)
      const span = Math.max(bounds.width, bounds.depth, 1)
      const cellM = Math.max(persisted.spacing, span / 80)
      const grid = gridFor(targetPoly, cellM)
      const samples = interiorSamples(persisted, targetPoly, grid)
      for (const s of samples) {
        const depth = input.levelM - s.yM
        if (depth > 0) {
          floodedAreaM2 += s.areaM2
          if (depth > maxDepthM) maxDepthM = depth
        } else {
          dryAreaM2 += s.areaM2
        }
      }
      floodedAreaM2 = Math.round(floodedAreaM2 * 100) / 100
      dryAreaM2 = Math.round(dryAreaM2 * 100) / 100
      maxDepthM = Math.round(maxDepthM * 100) / 100
    }
    const body: SiteWaterBody = {
      id: input.waterId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      levelM: input.levelM,
      extent: resolvedExtent,
      ...(input.polygon !== undefined
        ? { polygon: input.polygon.map(([x, z]) => [x!, z!] as [number, number]) }
        : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.deepColor !== undefined ? { deepColor: input.deepColor } : {}),
      ...(input.opacity !== undefined ? { opacity: input.opacity } : {}),
    }
    const replaced = existingWaters.some((entry) => entry.id === input.waterId)
    const nextWaters = replaced
      ? existingWaters.map((entry) => (entry.id === input.waterId ? body : entry))
      : [...existingWaters, body]
    if (nextWaters.length > 16) {
      refuse('invalid_input', 'A site supports at most 16 secondary water bodies.')
    }
    const patch: Record<string, unknown> = { waters: nextWaters }
    if (hasEnvPatch) patch.environment = nextEnvironment
    return {
      result: {
        siteId: site.id,
        water: site.water ?? null,
        waters: nextWaters,
        ...(envSummary ? { environment: envSummary } : {}),
        floodedAreaM2,
        dryAreaM2,
        maxDepthM,
      },
      changes: { update: [{ id: site.id, data: patch }] },
    }
  }

  if (input.levelM === undefined) {
    return {
      result: {
        siteId: site.id,
        water: site.water ?? null,
        ...(site.waters?.length ? { waters: site.waters } : {}),
        ...(envSummary ? { environment: envSummary } : {}),
        floodedAreaM2: 0,
        dryAreaM2: lotAreaM2,
        maxDepthM: 0,
      },
      changes: {
        update: [{ id: site.id, data: { environment: nextEnvironment } }],
      },
    }
  }

  if (input.levelM === null) {
    const patch: Record<string, unknown> = { water: undefined }
    if (hasEnvPatch) patch.environment = nextEnvironment
    return {
      result: {
        siteId: site.id,
        water: null,
        ...(site.waters?.length ? { waters: site.waters } : {}),
        ...(envSummary ? { environment: envSummary } : {}),
        floodedAreaM2: 0,
        dryAreaM2: lotAreaM2,
        maxDepthM: 0,
      },
      changes: {
        update: [{ id: site.id, data: patch }],
      },
    }
  }
  const resolvedExtent =
    input.extent ??
    (input.polygon && input.polygon.length >= 3 ? ('polygon' as const) : ('coast' as const))
  if (resolvedExtent === 'polygon' && !(input.polygon && input.polygon.length >= 3)) {
    refuse('invalid_input', 'extent "polygon" requires a polygon with at least 3 [x, z] points.')
  }
  let floodedAreaM2 = 0
  let dryAreaM2 = 0
  let maxDepthM = 0
  let wetX = 0
  let wetZ = 0
  let wetW = 0
  let dryX = 0
  let dryZ = 0
  let dryW = 0
  if (!persisted) {
    if (input.levelM > 0) {
      floodedAreaM2 = lotAreaM2
      maxDepthM = Math.round(input.levelM * 100) / 100
    } else {
      dryAreaM2 = lotAreaM2
    }
  } else {
    const bounds = polygonBounds(lot)
    const span = Math.max(bounds.width, bounds.depth, 1)
    const cellM = Math.max(persisted.spacing, span / 80)
    const grid = gridFor(lot, cellM)
    const samples = interiorSamples(persisted, lot, grid)
    for (const s of samples) {
      const depth = input.levelM - s.yM
      if (depth > 0) {
        floodedAreaM2 += s.areaM2
        wetX += s.x * s.areaM2
        wetZ += s.z * s.areaM2
        wetW += s.areaM2
        if (depth > maxDepthM) maxDepthM = depth
      } else {
        dryAreaM2 += s.areaM2
        dryX += s.x * s.areaM2
        dryZ += s.z * s.areaM2
        dryW += s.areaM2
      }
    }
    floodedAreaM2 = Math.round(floodedAreaM2 * 100) / 100
    dryAreaM2 = Math.round(dryAreaM2 * 100) / 100
    maxDepthM = Math.round(maxDepthM * 100) / 100
  }
  // Auto-detect compass bearing toward water for directional geographies when not explicitly given.
  let inferredAzimuthDeg: number | undefined
  const isDirectional =
    resolvedExtent === 'coast' ||
    resolvedExtent === 'peninsula' ||
    resolvedExtent === 'bay' ||
    resolvedExtent === 'lake' ||
    resolvedExtent === 'river'
  if (
    isDirectional &&
    input.shoreDirection === undefined &&
    input.azimuthDeg === undefined &&
    wetW > 0 &&
    dryW > 0
  ) {
    const dx = wetX / wetW - dryX / dryW
    const dz = wetZ / wetW - dryZ / dryW
    if (Math.hypot(dx, dz) > 0.5) {
      const deg = (Math.atan2(dx, -dz) * 180) / Math.PI
      inferredAzimuthDeg = Math.round((((deg % 360) + 360) % 360) * 10) / 10
    }
  }
  const water = {
    levelM: input.levelM,
    extent: resolvedExtent,
    ...(input.shoreDirection !== undefined ? { shoreDirection: input.shoreDirection } : {}),
    ...(input.azimuthDeg !== undefined
      ? { azimuthDeg: input.azimuthDeg }
      : inferredAzimuthDeg !== undefined
        ? { azimuthDeg: inferredAzimuthDeg }
        : {}),
    ...(input.shoreOffsetM !== undefined ? { shoreOffsetM: input.shoreOffsetM } : {}),
    ...(input.reachM !== undefined ? { reachM: input.reachM } : {}),
    ...(input.widthM !== undefined ? { widthM: input.widthM } : {}),
    ...(input.shoreStyle !== undefined ? { shoreStyle: input.shoreStyle } : {}),
    ...(input.polygon !== undefined
      ? { polygon: input.polygon.map(([x, z]) => [x!, z!] as [number, number]) }
      : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.deepColor !== undefined ? { deepColor: input.deepColor } : {}),
    ...(input.opacity !== undefined ? { opacity: input.opacity } : {}),
  }
  const patch: Record<string, unknown> = { water }
  if (hasEnvPatch) patch.environment = nextEnvironment
  return {
    result: {
      siteId: site.id,
      water,
      ...(site.waters?.length ? { waters: site.waters } : {}),
      ...(envSummary ? { environment: envSummary } : {}),
      floodedAreaM2,
      dryAreaM2,
      maxDepthM,
    },
    changes: {
      update: [{ id: site.id, data: patch }],
    },
  }
}
