import { readLighting } from './lamp-readings'
import { lightingConcerns, switchedLights } from './lighting-facts'
import { HABITABLE_ROOM_USES } from './room-pbr-checks'
import type { SceneNodes } from './types'
import { registerSceneCheck } from './verify-scene'

/** The findings of this module, for the hosts that sort findings by code. */
export const LIGHTING_CHECK_CODES = [
  'hall_no_active_light',
  'room_narrow_beams',
  'street_lights_off',
] as const

export type LightingCheckIssue = {
  type: (typeof LIGHTING_CHECK_CODES)[number]
  severity: 'info' | 'warning'
  message: string
  nodeIds: string[]
  details: Record<string, unknown>
}

/** A smaller hall or landing takes its light from the rooms beside it (m²). */
const HALL_MIN_M2 = 12
const NAMES_SHOWN = 6
const NODES_SHOWN = 40

const listed = (names: readonly string[]) =>
  `${names.slice(0, NAMES_SHOWN).join(', ')}${names.length > NAMES_SHOWN ? `, and ${names.length - NAMES_SHOWN} more` : ''}`

/**
 * What the lighting reads as from the stored scene: halls no rule asked a lamp of, rooms lit by
 * narrow beams alone, and street lights left off.
 */
export function lightingIssues(nodes: SceneNodes): LightingCheckIssue[] {
  const { rooms } = readLighting(nodes)
  const issues: LightingCheckIssue[] = []
  // The rooms people stay in are the material checks' own finding.
  const halls = rooms.filter(
    ({ room, lamps, areaM2 }) =>
      !lamps.length &&
      areaM2 >= HALL_MIN_M2 &&
      !HABITABLE_ROOM_USES.has(room.use) &&
      !room.pieces.length,
  )
  if (halls.length)
    issues.push({
      type: 'hall_no_active_light',
      severity: 'warning',
      message: `${halls.length === 1 ? 'A hall or open space has' : `${halls.length} halls or open spaces have`} no lamp and ${halls.length === 1 ? 'goes' : 'go'} dark at night: ${listed(halls.map(({ room }) => `${room.name} (${room.levelName})`))}. Hang or mount lamps there.`,
      nodeIds: halls.map(({ room }) => room.id).slice(0, NODES_SHOWN),
      details: { rooms: halls.length },
    })
  const narrow = rooms.filter((lit) => lightingConcerns(lit).includes('narrow_beams'))
  if (narrow.length)
    issues.push({
      type: 'room_narrow_beams',
      severity: 'info',
      message: `${narrow.length === 1 ? 'A room is' : `${narrow.length} rooms are`} lit by narrow beams alone, with walls and ceiling mostly out of their reach: ${listed(narrow.map(({ room }) => `${room.name} (${room.levelName})`))}. lighting_facts gives each lamp's beam; add a light with a wide beam.`,
      nodeIds: narrow.map(({ room }) => room.id).slice(0, NODES_SHOWN),
      details: { rooms: narrow.length },
    })
  const { on, off } = switchedLights(nodes)
  if (off.length)
    issues.push({
      type: 'street_lights_off',
      severity: 'info',
      message: `${off.length} of ${on + off.length} switched lights (street lights, wall packs) are off. Turn them on (lightOn: true) unless the scene is meant without them.`,
      nodeIds: off.slice(0, NODES_SHOWN),
      details: { off: off.length, on },
    })
  return issues
}

registerSceneCheck({ name: 'lighting', order: 77, run: (nodes) => lightingIssues(nodes) })
