import { refuse } from '../agent-tools/refusal'
import { ceilingRegionsOwner, ceilingScriptInputs, findRoomCeiling } from '../lib/ceiling-surface'
import { type FloorScriptInputs, floorScriptRecord } from '../lib/floor-script'
import { scriptedSize } from '../lib/geometry-script-node'
import { canDeriveRoomCeiling } from '../lib/structure-reconcile'
import { isNode } from '../runtime/node-queries'
import { CeilingNode, type CompiledGeometryScript, ZoneFloorScript, ZoneNode } from '../schema'
import type { AgentOperation } from './types'

export type SetRoomCeilingScriptInput =
  | {
      zoneId: string
      /** The module compiled for `inputs` (`ceilingScriptInputs` of the room, read before compiling). */
      compiled: CompiledGeometryScript
      inputs: FloorScriptInputs
    }
  | { zoneId: string; remove: true }

export type SetCeilingSurfaceScriptInput =
  | {
      ceilingId: string
      /** The module compiled for `inputs` (`ceilingScriptInputs` of the ceiling, read before compiling). */
      compiled: CompiledGeometryScript
      inputs: FloorScriptInputs
    }
  | { ceilingId: string; remove: true }

const round = (value: number) => Math.round(value * 1000) / 1000

const ZONE_OWNER_KIND = ZoneNode.shape.type.unwrap().value

/**
 * `setRoomCeilingScript`: a room's ceiling finish built by a three.js module, or the module taken
 * off. The module reads `params.polygon` and `params.holes` in level plan x/z and lays its relief
 * from `y = 0` (the ceiling underside) downward into `-Y`. When the room has no `CeilingNode` yet
 * (and `hasCeiling !== false`), one is created automatically so the ceiling finish renders.
 */
export const setRoomCeilingScript: AgentOperation<SetRoomCeilingScriptInput> = (nodes, input) => {
  const zone = nodes[input.zoneId]
  if (!isNode(zone, ZoneNode))
    refuse('target_not_found', `${input.zoneId} is not a room in the scene: nothing was changed.`, {
      target: input.zoneId,
    })
  const name = zone.name?.trim() || zone.id

  if ('remove' in input) {
    if (!zone.ceiling?.script) return { result: { ok: true, zoneId: zone.id, removed: false } }
    const { script: _, ...ceiling } = zone.ceiling
    return {
      result: { ok: true, zoneId: zone.id, removed: true },
      changes: {
        update: [
          {
            id: zone.id,
            data: { ceiling: Object.keys(ceiling).length ? ceiling : undefined },
          },
        ],
      },
    }
  }

  const { compiled } = input
  if (compiled.language !== 'three')
    refuse(
      'three_only',
      `A room's ceiling script is a three.js module: it is given the ceiling's outline, which a Blender build is not. Nothing was changed on ${name}.`,
      { target: zone.id },
    )
  if (!ceilingScriptInputs(nodes, zone.id))
    refuse(
      'no_ceiling',
      `${name} has no ceiling to build on (its ceiling is off or its outline has fewer than three corners): nothing was changed.`,
      { target: zone.id },
    )
  const { min, max } = compiled.manifest.bounds
  if (![...min, ...max].every(Number.isFinite))
    refuse(
      'unmeasurable_object',
      `${name}'s ceiling script built geometry that cannot be measured: a mesh in it has a position, rotation or scale that is not a number. Nothing was changed.`,
      { target: zone.id },
    )

  const script = ZoneFloorScript.parse(
    floorScriptRecord(compiled, input.inputs, zone.ceiling?.script),
  )
  const ceiling: NonNullable<ZoneNode['ceiling']> = { ...zone.ceiling, script }

  const existingCeiling = findRoomCeiling(nodes, zone)
  if (!existingCeiling && !canDeriveRoomCeiling(nodes, zone))
    refuse(
      'no_ceiling',
      `${name} has no ceiling to build on (no enclosed ceiling surface can be derived from its walls): nothing was changed.`,
      { target: zone.id },
    )

  const baseResult = {
    ok: true,
    zoneId: zone.id,
    ...(existingCeiling ? { ceilingId: existingCeiling.id } : {}),
    size: scriptedSize(compiled.manifest).map(round),
    slots: compiled.manifest.slots.map((slot) => slot.id),
    triangles: compiled.manifest.triangles,
    note: `The script owns ${name}'s ceiling colours: painting that ceiling is refused until the script is removed. It runs again whenever the ceiling's outline or holes change.`,
  }

  return {
    result: baseResult,
    changes: {
      update: [{ id: zone.id, data: { ceiling } }],
    },
    ...(existingCeiling
      ? {}
      : {
          afterReconcile: (derived) => {
            const derivedZone = derived[zone.id]
            const created = isNode(derivedZone, ZoneNode)
              ? findRoomCeiling(derived, derivedZone)
              : undefined
            return {
              result: {
                ...baseResult,
                ...(created ? { ceilingId: created.id, ceilingCreated: true } : {}),
              },
            }
          },
        }),
  }
}

/**
 * `setCeilingSurfaceScript`: a ceiling's underside finish built by a three.js module, or taken
 * off. An automatic room ceiling delegates to its room (`zone.ceiling.script`) so the script
 * survives structure reconciles; a manual ceiling stores `ceiling.surfaceScript` directly.
 */
export const setCeilingSurfaceScript: AgentOperation<SetCeilingSurfaceScriptInput> = (
  nodes,
  input,
  context,
) => {
  const ceiling = nodes[input.ceilingId]
  if (!isNode(ceiling, CeilingNode))
    refuse(
      'target_not_found',
      `${input.ceilingId} is not a ceiling in the scene: nothing was changed.`,
      { target: input.ceilingId },
    )
  const owner = ceilingRegionsOwner(ceiling)
  if (owner.kind === ZONE_OWNER_KIND && isNode(nodes[owner.id], ZoneNode)) {
    return setRoomCeilingScript(
      nodes,
      'remove' in input
        ? { zoneId: owner.id, remove: true }
        : { zoneId: owner.id, compiled: input.compiled, inputs: input.inputs },
      context,
    )
  }

  const name = ceiling.name?.trim() || ceiling.id
  if ('remove' in input) {
    if (!ceiling.surfaceScript)
      return { result: { ok: true, ceilingId: ceiling.id, removed: false } }
    return {
      result: { ok: true, ceilingId: ceiling.id, removed: true },
      changes: { update: [{ id: ceiling.id, data: { surfaceScript: undefined } }] },
    }
  }

  const { compiled } = input
  if (compiled.language !== 'three')
    refuse(
      'three_only',
      `A ceiling's surface script is a three.js module: it is given the ceiling's outline, which a Blender build is not. Nothing was changed on ${name}.`,
      { target: ceiling.id },
    )
  if (!ceilingScriptInputs(nodes, ceiling.id))
    refuse(
      'no_ceiling',
      `${name} has no ceiling surface to build on (its outline has fewer than three corners): nothing was changed.`,
      { target: ceiling.id },
    )
  const { min, max } = compiled.manifest.bounds
  if (![...min, ...max].every(Number.isFinite))
    refuse(
      'unmeasurable_object',
      `${name}'s ceiling script built geometry that cannot be measured: a mesh in it has a position, rotation or scale that is not a number. Nothing was changed.`,
      { target: ceiling.id },
    )

  const surfaceScript = ZoneFloorScript.parse(
    floorScriptRecord(compiled, input.inputs, ceiling.surfaceScript),
  )
  return {
    result: {
      ok: true,
      ceilingId: ceiling.id,
      size: scriptedSize(compiled.manifest).map(round),
      slots: compiled.manifest.slots.map((slot) => slot.id),
      triangles: compiled.manifest.triangles,
      note: `The script owns ${name}'s surface colours: painting that ceiling is refused until the script is removed. It runs again whenever the ceiling's outline or holes change.`,
    },
    changes: { update: [{ id: ceiling.id, data: { surfaceScript } }] },
  }
}
